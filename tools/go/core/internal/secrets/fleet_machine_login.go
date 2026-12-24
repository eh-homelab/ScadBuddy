package secrets

// A person's say over a fleet machine's Claude login (#11537, #11538). They choose a login, and the
// machine's fleetd moves the machine's config dirs to it on its next poll, by the rotation's own path;
// and they lock the machine, and then no rotation moves it, or, locked to a set of logins (#11548),
// only to another of the set. The choice is a number on the machine's
// row, as a rescan is (fleet/rescan.go): fleetd reads it with its rescan poll, asks POST /leases for
// the login by name (`chosen`), and records what came of it. The lock is core's own check in
// POST /leases, so it holds whatever version of fleetd asks.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// LoginAnySetting is the setting that lets every caller of the class "person" choose the login of any
// fleet machine, and lock it (#11537). No row, or any value but true, is off: then only the person
// whose token registered a machine does.
const LoginAnySetting = "fleet_login_any_machine"

// lockToMax is the most logins a machine is locked to, as the table's CHECK has it.
const lockToMax = 100

// choiceDirsMax is the most config dirs fleetd reports of one choice.
const choiceDirsMax = 100

// machineChoice is a person's choice for a machine, as its page reads it.
type machineChoice struct {
	Seq          int64           `json:"seq"`
	DoneSeq      int64           `json:"done_seq"`
	Pending      bool            `json:"pending"`
	CredentialID *string         `json:"credential_id"`
	ChosenAt     *string         `json:"chosen_at"`
	RanAt        *string         `json:"ran_at"`
	Results      json.RawMessage `json:"results"`
}

// machineHold is one config dir's login: a lease or a shared use that has not ended.
type machineHold struct {
	ConfigDir    string `json:"config_dir"`
	CredentialID string `json:"credential_id"`
	Shared       bool   `json:"shared"`
}

// machineLogin is what the Fleet page shows of one machine's login. Allowed is whether the caller may
// change it. LockTo are the logins a locked machine still rotates among: none, and it does not rotate.
type machineLogin struct {
	MachineID string         `json:"machine_id"`
	Hostname  string         `json:"hostname"`
	Allowed   bool           `json:"allowed"`
	Locked    bool           `json:"locked"`
	LockTo    []string       `json:"lock_to"`
	LockedAt  *string        `json:"locked_at"`
	Choice    *machineChoice `json:"choice"`
	Holds     []machineHold  `json:"holds"`
}

// poolLogin is a fleet login as the page offers it: never its secret. Its email and subscription say
// whose account it is (#11585), as Settings shows them to the same callers (GET /api/v1/ai/credentials/entries).
type poolLogin struct {
	credentialName
	Email            *string `json:"email"`
	SubscriptionType *string `json:"subscription_type"`
	// State is ready, cooling_down (its account reached a usage limit, until RecoversAt), disabled,
	// or sealed (its secret does not open under the current KEK).
	State      string  `json:"state"`
	RecoversAt *string `json:"recovers_at"`
	// OnlyMachine is the machine a captured login is bound to (#9063): no other uses it.
	OnlyMachine *string `json:"only_machine_id"`
}

// MachineLoginPublic are a person's routes (class person) of the machines' logins: the read, and the
// choice and the lock.
func MachineLoginPublic(pool *pgxpool.Pool, keys *seal.Keys) []auth.Public {
	s := &Store{Pool: pool, Keys: keys}
	person := func(method, path string, bodyMax int64, handle func(*http.Request) (any, error)) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: crud.Serve(handle, bodyMax),
			Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}
	}
	return []auth.Public{
		person("GET", "/api/v1/fleet/machine-logins", 0, s.machineLogins),
		person("PUT", "/api/v1/fleet/machines/{machine_id}/login", 1<<10, s.setMachineLogin),
	}
}

// asPerson is the request's caller when it is of the class "person", in every SCADBUDDY_AUTH_MODE.
func asPerson(r *http.Request) (auth.Caller, error) {
	c := auth.CallerOf(r.Context())
	if reason := auth.WouldRefuse("person", c, r.Header.Get(auth.RequestHeader) == "1", true, r.Method,
		auth.PersonAlsoOf(r.Context())); reason != "" {
		_, bearer := r.Header["Authorization"]
		return c, auth.Refusal("person", reason, bearer)
	}
	return c, nil
}

func unknownMachine() error {
	return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
}

// setMachineLogin is PUT /api/v1/fleet/machines/{machine_id}/login {credential_id?, locked?,
// lock_to?}, at least one of them: a login to move the machine to, whether rotation leaves it alone,
// and the logins a locked machine still rotates among. With no lock_to the machine keeps the set it
// had, and an unlock ends it. The person whose token registered the machine may; every person may
// while LoginAnySetting is on.
//
// A login is refused, and the lock with it, when the machine could not use it now: 409 login-disabled,
// login-cooling-down, credential-sealed, or machine-bound (a login captured on another machine). One
// that another machine holds is taken: both share it then (pickChosen). A choice replaces one that
// still waits. lock_to may name a login that is disabled or at its limit, for later, but none that is
// bound to another machine; and a login chosen for the machine that is not in its set is 409
// login-outside-lock. It audits fleet.choose-login, fleet.lock-machine and fleet.unlock-machine, and answers
// the machine as machineLogins does.
func (s *Store) setMachineLogin(r *http.Request) (any, error) {
	c, err := asPerson(r)
	if err != nil {
		return nil, err
	}
	machine := r.PathValue("machine_id")
	if !fleet.MachinePattern.MatchString(machine) {
		return nil, unknownMachine()
	}
	b, err := crud.ReadBody(r, "credential_id", "locked", "lock_to")
	if err != nil {
		return nil, err
	}
	chosen := b.OptText("credential_id", 1, credentialIDMax, nil)
	locked := b.OptBool("locked")
	var lockTo []string
	if b.Present("lock_to") {
		lockTo = b.Strings("lock_to", false, 0, lockToMax, 1, credentialIDMax)
		slices.Sort(lockTo)
		lockTo = slices.Compact(lockTo)
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	if chosen == nil && locked == nil && lockTo == nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"}, Msg: "give credential_id, locked or lock_to"})
	}
	ctx := r.Context()
	var out *machineLogin
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var (
			hostname string
			mine     bool
		)
		err := tx.QueryRow(ctx, `SELECT m.hostname, EXISTS (SELECT 1 FROM personal_access_tokens k
				WHERE k.id = m.token_id AND k.principal = $2)
			FROM fleet_machines m WHERE m.id = $1 FOR UPDATE`, machine, c.Principal).Scan(&hostname, &mine)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownMachine()
		}
		if err != nil {
			return err
		}
		if !mine {
			anyone, err := fleet.SettingOn(ctx, tx, LoginAnySetting)
			if err != nil {
				return err
			}
			if !anyone {
				return httpx.WithReason(http.StatusForbidden,
					"your token did not register that machine: only its person chooses its login or locks it, unless the setting "+
						LoginAnySetting+" is on", "login-not-allowed")
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO fleet_machine_logins (machine_id) VALUES ($1)
			ON CONFLICT (machine_id) DO NOTHING`, machine); err != nil {
			return err
		}
		audit := func(action, detail string) error {
			_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
				principal_label, outcome, detail, started_at, finished_at)
				VALUES ('credential', $1, 'http', 'person', $2, $3, 'ok', $4, now(), now())`,
				action, c.Principal, auth.PersonLabel(c), detail)
			return err
		}
		if chosen != nil {
			label, err := s.choosable(ctx, tx, *chosen, machine)
			if err != nil {
				return err
			}
			var seq int64
			if err := tx.QueryRow(ctx, `UPDATE fleet_machine_logins SET credential_id = $2,
				choice_seq = choice_seq + 1, chosen_at = now(), chosen_by = $3, updated_at = now()
				WHERE machine_id = $1 RETURNING choice_seq`, machine, *chosen, c.Principal).Scan(&seq); err != nil {
				return err
			}
			if err := audit("fleet.choose-login", fmt.Sprintf("%s chosen for machine %s (%s), choice %d",
				label, short(machine), hostname, seq)); err != nil {
				return err
			}
		}
		if err := setLock(ctx, tx, machine, hostname, c.Principal, locked, lockTo, audit); err != nil {
			return err
		}
		list, err := machineLoginsOf(ctx, tx, c.Principal, &machine)
		if err != nil {
			return err
		}
		out = &list[0]
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// setLock locks or unlocks machine, and sets the logins it still rotates among: locked and lockTo are
// nil when the request leaves them. It answers 409 login-outside-lock when the choice that waits for
// the machine's fleetd is of a login outside the set.
func setLock(ctx context.Context, tx pgx.Tx, machine, hostname, principal string, locked *bool, lockTo []string,
	audit func(action, detail string) error) error {
	var (
		was, is  bool
		had, set []string
		waiting  *string
	)
	if err := tx.QueryRow(ctx, `SELECT locked, lock_to, CASE WHEN choice_seq > choice_done_seq THEN credential_id END
		FROM fleet_machine_logins WHERE machine_id = $1`, machine).Scan(&was, &had, &waiting); err != nil {
		return err
	}
	is, set = was, had
	if locked != nil {
		is = *locked
	}
	if lockTo != nil {
		set = lockTo
	}
	if !is {
		if len(lockTo) > 0 {
			return httpx.Invalid(httpx.Issue{Loc: []string{"body", "lock_to"}, Msg: "only a locked machine is locked to logins"})
		}
		set = []string{}
	}
	if waiting != nil && len(set) > 0 && !slices.Contains(set, *waiting) {
		return httpx.WithReason(http.StatusConflict,
			"the login chosen for that machine is not one of the logins it is locked to", "login-outside-lock")
	}
	if is == was && slices.Equal(set, had) {
		return nil
	}
	if len(lockTo) > 0 {
		var known, bound int
		if err := tx.QueryRow(ctx, `SELECT count(*), count(*) FILTER (WHERE NOT `+mineOnly("$2")+`)
			FROM ai_credentials c WHERE `+fleetLogin+` AND c.id = ANY($1)`, lockTo, machine).Scan(&known, &bound); err != nil {
			return err
		}
		if known < len(lockTo) {
			return unknownLogin()
		}
		if bound > 0 {
			return httpx.WithReason(http.StatusConflict,
				"one of those logins was captured on another machine, and only that machine uses it", "machine-bound")
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE fleet_machine_logins SET locked = $2, lock_to = $3, locked_at = now(),
		locked_by = $4, updated_at = now() WHERE machine_id = $1`, machine, is, set, principal); err != nil {
		return err
	}
	action, detail := "fleet.lock-machine", "locked: no rotation moves it"
	switch {
	case !is:
		action, detail = "fleet.unlock-machine", "unlocked: rotation moves it again"
	case len(set) > 0:
		detail = "locked to the logins " + strings.Join(set, ", ") + ": it rotates only among them"
	}
	return audit(action, fmt.Sprintf("machine %s (%s) %s", short(machine), hostname, detail))
}

// choosable is the label of the fleet login id when machine could use it now, else why it could not.
func (s *Store) choosable(ctx context.Context, tx pgx.Tx, id, machine string) (string, error) {
	current, err := lockedLogin(ctx, tx, id)
	if err != nil {
		return "", err
	}
	var bound bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_login_machines
		WHERE credential_id = $1 AND machine_id <> $2)`, id, machine).Scan(&bound); err != nil {
		return "", err
	}
	if bound {
		return "", httpx.WithReason(http.StatusConflict,
			"that login was captured on another machine, and only that machine uses it", "machine-bound")
	}
	if current.Status == "disabled" {
		return "", httpx.WithReason(http.StatusConflict, "that login is disabled", "login-disabled")
	}
	if current.KEKID != s.Keys.Current.ID || current.SealVersion == seal.V1 {
		return "", httpx.WithReason(http.StatusConflict, "that login's secret does not open under the current key", credentialSealed)
	}
	unusable, at, err := withheld(ctx, tx, id)
	if err != nil {
		return "", err
	}
	if unusable {
		detail := "that login's account reached its usage limit"
		if when := iso(at); when != nil {
			detail += ", which ends at " + *when
		}
		return "", httpx.WithReason(http.StatusConflict, detail, "login-cooling-down")
	}
	return current.label(), nil
}

// machineLogins is GET /api/v1/fleet/machine-logins: every machine's login, lock and last choice, and
// the pool's fleet logins, by priority. It names a login by its name, email and last 4 characters.
func (s *Store) machineLogins(r *http.Request) (any, error) {
	c, err := asPerson(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	machines, err := machineLoginsOf(ctx, s.Pool, c.Principal, nil)
	if err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT c.id, c.name, c.kind, c.last4, c.email, c.subscription_type,
			CASE WHEN c.status = 'disabled' THEN 'disabled'
				WHEN c.kek_id <> $1 OR get_byte(c.secret_sealed, 0) = $2 THEN 'sealed'
				WHEN (c.status = 'cooling_down' AND c.cooldown_until > now()) OR `+accountCooling+` THEN 'cooling_down'
				ELSE 'ready' END,
			CASE WHEN c.status <> 'disabled' THEN `+recoversAt+` END, b.machine_id
		FROM ai_credentials c LEFT JOIN fleet_login_machines b ON b.credential_id = c.id
		WHERE c.kind = 'claude_login' AND c.scope IN ('fleet', 'both') ORDER BY c.priority, c.id`,
		s.Keys.Current.ID, seal.V1)
	if err != nil {
		return nil, err
	}
	logins, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (poolLogin, error) {
		var (
			o  poolLogin
			at *time.Time
		)
		err := row.Scan(&o.ID, &o.Name, &o.Kind, &o.Last4, &o.Email, &o.SubscriptionType, &o.State, &at, &o.OnlyMachine)
		o.RecoversAt = iso(at)
		return o, err
	})
	if err != nil {
		return nil, err
	}
	if logins == nil {
		logins = []poolLogin{}
	}
	return map[string]any{"machines": machines, "logins": logins}, nil
}

type rowsQuerier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

// machineLoginsOf is each machine's login as principal sees it, by hostname, or only machine's.
func machineLoginsOf(ctx context.Context, q rowsQuerier, principal string, machine *string) ([]machineLogin, error) {
	anyone, err := fleet.SettingOn(ctx, q, LoginAnySetting)
	if err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, `SELECT m.id, m.hostname,
			$1 OR EXISTS (SELECT 1 FROM personal_access_tokens k WHERE k.id = m.token_id AND k.principal = $2),
			COALESCE(l.locked, false), COALESCE(l.lock_to, '{}'), l.locked_at, COALESCE(l.choice_seq, 0), COALESCE(l.choice_done_seq, 0),
			l.credential_id, l.chosen_at, l.ran_at, COALESCE(l.results, '[]'::jsonb)
		FROM fleet_machines m LEFT JOIN fleet_machine_logins l ON l.machine_id = m.id
		WHERE $3::text IS NULL OR m.id = $3 ORDER BY m.hostname, m.id`, anyone, principal, machine)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (machineLogin, error) {
		var (
			o                   machineLogin
			ch                  machineChoice
			locked, chosen, ran *time.Time
			results             []byte
		)
		err := row.Scan(&o.MachineID, &o.Hostname, &o.Allowed, &o.Locked, &o.LockTo, &locked, &ch.Seq, &ch.DoneSeq,
			&ch.CredentialID, &chosen, &ran, &results)
		o.LockedAt, o.Holds = iso(locked), []machineHold{}
		if ch.Seq > 0 {
			ch.Pending, ch.ChosenAt, ch.RanAt, ch.Results = ch.Seq > ch.DoneSeq, iso(chosen), iso(ran), results
			o.Choice = &ch
		}
		return o, err
	})
	if err != nil {
		return nil, err
	}
	if list == nil {
		list = []machineLogin{}
	}
	at := map[string]int{}
	for i := range list {
		at[list[i].MachineID] = i
	}
	held, err := q.Query(ctx, `SELECT leased_to, lease_dir, id, false FROM ai_credentials
			WHERE `+fleetLogin+` AND lease_expires_at > now() AND leased_to IS NOT NULL AND lease_dir IS NOT NULL
				AND ($1::text IS NULL OR leased_to = $1)
		UNION ALL SELECT u.machine_id, u.config_dir, u.credential_id, true FROM fleet_login_uses u
			JOIN ai_credentials c ON c.id = u.credential_id
			WHERE `+useLive+` AND ($1::text IS NULL OR u.machine_id = $1)
		ORDER BY 1, 2, 3`, machine)
	if err != nil {
		return nil, err
	}
	var (
		id string
		h  machineHold
	)
	_, err = pgx.ForEachRow(held, []any{&id, &h.ConfigDir, &h.CredentialID, &h.Shared}, func() error {
		if i, ok := at[id]; ok {
			list[i].Holds = append(list[i].Holds, h)
		}
		return nil
	})
	return list, err
}

// personsSay is what a person set for a machine: its lock, the logins it still rotates among (nil for
// none, and when it is not locked), and the login they chose that its fleetd has not moved it to yet, or
// nil. The caller holds the machine's row (fleet.OwnMachine).
func personsSay(ctx context.Context, tx pgx.Tx, machine string) (locked bool, only []string, chosen *string, err error) {
	err = tx.QueryRow(ctx, `SELECT locked, NULLIF(lock_to, '{}'), CASE WHEN choice_seq > choice_done_seq THEN credential_id END
		FROM fleet_machine_logins WHERE machine_id = $1`, machine).Scan(&locked, &only, &chosen)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil, nil
	}
	return locked, only, chosen, err
}

// pickChosen is the login a person chose for machine, locked, and how its dir holds it: a lease when
// no one uses it, else a shared use. A lease that another dir has of it becomes a shared use first:
// core takes no shared write-back to a leased row (leased-elsewhere), so of a lessee and a sharer the
// first to refresh would sign the other out. As shared uses each one's refresh reaches the other
// through the row. The lessee's fleetd is answered lease-stale at its next call on the lease, and
// adopts the use it was left. A login that no machine could use now is 409 login-unusable.
func pickChosen(ctx context.Context, tx pgx.Tx, r *http.Request, kek *seal.KEK, id, machine string) (*row, string, error) {
	got, err := pick(ctx, tx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials c
		WHERE `+usable+` AND c.id = $3 AND `+mineOnly("$4")+` FOR UPDATE`, kek.ID, seal.V1, id, machine)
	if err != nil {
		return nil, "", err
	}
	if got == nil {
		return nil, "", httpx.WithReason(http.StatusConflict,
			"the login a person chose is gone, disabled, at its usage limit, or bound to another machine", "login-unusable")
	}
	// A second statement, for a fresh snapshot once the row is locked (adopt says why).
	var (
		used       bool
		lessee     *string
		dir        *string
		leaseEnded bool
	)
	if err := tx.QueryRow(ctx, `SELECT `+usedNow+`, leased_to, lease_dir, `+leaseFree+` FROM ai_credentials c
		WHERE c.id = $1`, id).Scan(&used, &lessee, &dir, &leaseEnded); err != nil {
		return nil, "", err
	}
	if leaseEnded && !used {
		return got, "lease", nil
	}
	if !leaseEnded && lessee != nil && dir != nil {
		if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL,
			lease_dir = NULL, lease_expires_at = NULL, lease_epoch = lease_epoch + 1 WHERE id = $1`, id); err != nil {
			return nil, "", err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id)
			VALUES ($1, $2, $3) ON CONFLICT (machine_id, config_dir, credential_id)
			DO UPDATE SET last_seen = now()`, *lessee, *dir, id); err != nil {
			return nil, "", err
		}
		if err := fleetAudit(ctx, tx, r, "fleet.share", "ok", fmt.Sprintf(
			"%s: the lease of machine %s became a shared use, since a person chose the login for machine %s",
			got.label(), short(*lessee), short(machine))); err != nil {
			return nil, "", err
		}
	}
	return got, "shared", nil
}

// choiceRan records what fleetd did with a person's choice: {seq, results: [{config_dir, result}]}.
// It is idempotent: a seq already recorded, or one that a later choice replaced, changes nothing. A
// seq past the machine's last choice is 409 unknown-choice. It answers {seq, done_seq, pending}.
func (s *Store) choiceRan(r *http.Request, p crud.Params) (any, error) {
	machine, err := p.Match("machine_id", fleet.MachinePattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "seq", "results")
	if err != nil {
		return nil, err
	}
	seq := b.IntRange("seq", 1, 1<<62)
	type dirResult struct {
		ConfigDir string `json:"config_dir"`
		Result    string `json:"result"`
	}
	results := []dirResult{}
	for _, n := range b.Objects("results", true, choiceDirsMax, "config_dir", "result") {
		results = append(results, dirResult{ConfigDir: n.Match("config_dir", 1, 4096, absolutePath),
			Result: n.Choice("result", "moved", "already", "not-in-pool", "unusable", "no-rotate", "failed")})
		n.Done()
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(results)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	out := struct {
		Seq     int64 `json:"seq"`
		DoneSeq int64 `json:"done_seq"`
		Pending bool  `json:"pending"`
	}{}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_machine_logins SET choice_done_seq = $2, results = $3::jsonb,
			ran_at = now(), updated_at = now()
			WHERE machine_id = $1 AND choice_seq = $2 AND choice_done_seq < $2`, machine, seq, string(encoded)); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `SELECT choice_seq, choice_done_seq FROM fleet_machine_logins WHERE machine_id = $1`,
			machine).Scan(&out.Seq, &out.DoneSeq)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if seq > out.Seq {
			return httpx.WithReason(http.StatusConflict,
				fmt.Sprintf("no person made choice %d for this machine: its last is %d", seq, out.Seq), "unknown-choice")
		}
		out.Pending = out.Seq > out.DoneSeq
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
