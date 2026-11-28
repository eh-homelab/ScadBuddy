package secrets

// The fleet's side of the pool (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.1,
// §6.2, #7984): a machine leases a claude_login row, writes the refreshed login back while it
// holds the lease, releases it, and reports what its sessions learned of it. internal/fleet's
// rotator routes call these in their own transaction, after they checked that the caller owns
// the machine. Nothing here is the agent's caller: the agent's reveal never opens a claude_login
// (agentsOwn), and these never open another kind.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

// fleetLogin is the rows the rotator leases: a claude_login of scope fleet or both. (A
// claude_login is fleet only today, ai_credentials_login_scope_check; both is named so a wider
// scope later still reaches the rotator.)
const fleetLogin = "kind = 'claude_login' AND scope IN ('fleet', 'both')"

// LeaseLive is how long a machine holds its leases with no PUT /machines/{id}: fleetd sends one
// every 5 minutes (its --refresh), so three missed refreshes free its logins for another machine.
const LeaseLive = "15 minutes"

// Login is a fleet login as a machine sees it: never its secret.
type Login struct {
	ID               string  `json:"id"`
	Priority         int     `json:"priority"`
	Name             *string `json:"name"`
	Kind             string  `json:"kind"`
	Last4            string  `json:"last4"`
	Scope            string  `json:"scope"`
	AccountUUID      *string `json:"account_uuid"`
	OrganizationUUID *string `json:"organization_uuid"`
	SubscriptionType *string `json:"subscription_type"`
	RateLimitTier    *string `json:"rate_limit_tier"`
	Email            *string `json:"email"`
	Status           string  `json:"status"`
	CooldownUntil    *string `json:"cooldown_until"`
	LastError        *string `json:"last_error"`
	Epoch            int     `json:"epoch"`
	LeasedTo         *string `json:"leased_to"`
	LeasedAt         *string `json:"leased_at"`
	LeaseEpoch       int64   `json:"lease_epoch"`
}

func (r *row) login() Login {
	return Login{
		ID: r.ID, Priority: r.Priority, Name: r.Name, Kind: r.Kind, Last4: r.Last4, Scope: r.Scope,
		AccountUUID: r.AccountUUID, OrganizationUUID: r.OrganizationUUID,
		SubscriptionType: r.SubscriptionType, RateLimitTier: r.RateLimitTier, Email: r.Email,
		Status: r.Status, CooldownUntil: iso(r.CooldownUntil), LastError: r.LastError, Epoch: r.Epoch,
		LeasedTo: r.LeasedTo, LeasedAt: iso(r.LeasedAt), LeaseEpoch: r.LeaseEpoch,
	}
}

// fleetRow is one fleet login, with its sealed bytes, locked FOR UPDATE; nil when there is none.
func fleetRow(ctx context.Context, tx pgx.Tx, id string) (*row, error) {
	found, err := tx.Query(ctx, "SELECT "+columns+", secret_sealed, dek_sealed FROM ai_credentials WHERE id = $1 AND "+
		fleetLogin+" FOR UPDATE", id)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return &list[0], nil
}

// unknownLogin is the 404 of a credential id that names no fleet login.
func unknownLogin() error {
	return httpx.WithReason(http.StatusNotFound, "no fleet login has that id", "unknown-credential")
}

// staleLease is the 409 of a lease the machine no longer holds, or holds at another epoch.
func staleLease() error {
	return httpx.WithReason(http.StatusConflict,
		"this machine does not hold that lease at that epoch: lease a login again", "stale-lease")
}

// NotLeased is the 409 of a report on a login the machine does not hold.
func NotLeased() error {
	return httpx.WithReason(http.StatusConflict, "this machine does not hold a lease on that login", "not-leased")
}

// usable is the condition a login row c must meet to be leased by machine $1: not disabled, not
// cooling down, its account not cooling down (a usage limit is the account's, §6.1), and leased
// to no machine, or to another machine that has not been seen for LeaseLive. A row this machine
// already holds is not leased again: each config dir holds a login of its own.
const usable = fleetLogin + ` AND status <> 'disabled'
	AND NOT EXISTS (SELECT 1 FROM ai_credentials o WHERE o.kind = 'claude_login'
		AND (o.id = c.id OR o.account_uuid = c.account_uuid)
		AND o.status = 'cooling_down' AND o.cooldown_until > now())
	AND ` + free

// free is the lease part of usable alone.
const free = `(c.leased_to IS NULL OR (c.leased_to <> $1 AND NOT EXISTS (SELECT 1 FROM fleet_machines m
		WHERE m.id = c.leased_to AND m.last_seen > now() - '` + LeaseLive + `'::interval)))`

// Leased is a lease's answer: the row after the lease, and its login, the claudeAiOauth object.
type Leased struct {
	Login  Login
	Secret json.RawMessage
}

// LeaseResult is a lease, or when no login is usable the soonest time one recovers (nil when
// none will by itself: each is disabled or leased elsewhere). Took names the login that did not
// open, when Sealed is set: the lease was not taken.
type LeaseResult struct {
	Lease      *Leased
	RecoversAt *time.Time
	Sealed     error
	Took       *Login
	// Previous is the machine that held the login, when this lease took over a lease whose
	// machine had not been seen for LeaseLive.
	Previous *string
}

// LeaseLogin leases the first usable fleet login by priority to machine, and opens it. A row
// another transaction holds is skipped, so two machines never get one login. It bumps the
// row's lease_epoch, so the machine that held it before can no longer write it back.
func (s *Store) LeaseLogin(ctx context.Context, tx pgx.Tx, machine string) (*LeaseResult, error) {
	found, err := tx.Query(ctx, "SELECT "+columns+", secret_sealed, dek_sealed FROM ai_credentials c WHERE "+usable+
		" ORDER BY priority, id LIMIT 1 FOR UPDATE OF c SKIP LOCKED", machine)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		var at *time.Time
		err := tx.QueryRow(ctx, `SELECT min(r) FROM (SELECT (SELECT max(o.cooldown_until) FROM ai_credentials o
				WHERE o.kind = 'claude_login' AND (o.id = c.id OR o.account_uuid = c.account_uuid)
				AND o.status = 'cooling_down') AS r
			FROM ai_credentials c WHERE `+fleetLogin+` AND status <> 'disabled' AND `+free+`) x
			WHERE r > now()`, machine).Scan(&at)
		return &LeaseResult{RecoversAt: at}, err
	}
	r := &list[0]
	var secret string
	if kek := s.Keys.Opener(r.KEKID); kek == nil {
		err = errors.New("the login is sealed under a key-encryption key this process does not hold")
	} else if r.SealVersion == seal.V1 {
		err = errors.New(legacyFormatMessage)
	} else {
		secret, err = seal.OpenSecret(kek, seal.Envelope{
			SecretSealed: r.SecretSealed, DEKSealed: r.DEKSealed, KEKID: r.KEKID,
		}, credentialAAD(r.ID, r.Kind, r.BaseURL))
	}
	if err == nil && !json.Valid([]byte(secret)) {
		err = errors.New("the stored login is not a JSON object")
	}
	if err != nil {
		l := r.login()
		return &LeaseResult{Sealed: err, Took: &l}, nil
	}
	previous := r.LeasedTo
	after, err := tx.Query(ctx, `UPDATE ai_credentials SET leased_to = $2, leased_at = now(),
		lease_epoch = lease_epoch + 1 WHERE id = $1 RETURNING `+columns+`, NULL::bytea, NULL::bytea`, r.ID, machine)
	if err != nil {
		return nil, err
	}
	leased, err := pgx.CollectExactlyOneRow(after, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	return &LeaseResult{Lease: &Leased{Login: leased.login(), Secret: json.RawMessage(secret)}, Previous: previous}, nil
}

// WriteBack seals login (a claudeAiOauth object) over the fleet login id, while machine holds
// its lease at epoch: a 409 stale-lease otherwise. The login must be of the row's account. Its
// health and epoch stay: the login is the same token family, refreshed.
func (s *Store) WriteBack(ctx context.Context, tx pgx.Tx, id, machine string, epoch int64, login string) (*Login, error) {
	r, err := fleetRow(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if r == nil {
		return nil, unknownLogin()
	}
	if r.LeasedTo == nil || *r.LeasedTo != machine || r.LeaseEpoch != epoch {
		return nil, staleLease()
	}
	a, tail, err := loginAccount(login)
	if err != nil {
		return nil, err
	}
	if r.AccountUUID != nil && a.AccountUUID != nil && *r.AccountUUID != *a.AccountUUID {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"the login is of another account than the leased row: lease its own row", "account-changed")
	}
	if a.AccountUUID == nil {
		a.AccountUUID = r.AccountUUID
	}
	envelope := seal.SealSecret(s.Keys.Current, login, credentialAAD(r.ID, r.Kind, r.BaseURL))
	after, err := tx.Query(ctx, `UPDATE ai_credentials SET secret_sealed = $2, dek_sealed = $3, kek_id = $4,
		last4 = $5, account_uuid = $6, organization_uuid = $7, subscription_type = $8, rate_limit_tier = $9,
		updated_at = now() WHERE id = $1 RETURNING `+columns+`, NULL::bytea, NULL::bytea`,
		r.ID, envelope.SecretSealed, envelope.DEKSealed, envelope.KEKID, tail, a.AccountUUID,
		a.OrganizationUUID, a.SubscriptionType, a.RateLimitTier)
	if err != nil {
		return nil, err
	}
	written, err := pgx.CollectExactlyOneRow(after, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	l := written.login()
	return &l, nil
}

// Release ends machine's lease on the fleet login id (at epoch, when given), bumping
// lease_epoch. It is idempotent: false, and nothing written, when machine holds no such lease.
func Release(ctx context.Context, tx pgx.Tx, id, machine string, epoch *int64) (*Login, error) {
	after, err := tx.Query(ctx, `UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL,
		lease_epoch = lease_epoch + 1 WHERE id = $1 AND leased_to = $2 AND ($3::bigint IS NULL OR lease_epoch = $3)
		AND `+fleetLogin+` RETURNING `+columns+`, NULL::bytea, NULL::bytea`, id, machine, epoch)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(after, pgx.RowToStructByPos[row])
	if err != nil || len(list) == 0 {
		return nil, err
	}
	l := list[0].login()
	return &l, nil
}

// HeldBy is the fleet login id when machine holds its lease, nil otherwise. It locks nothing.
func HeldBy(ctx context.Context, tx pgx.Tx, id, machine string) (*Login, error) {
	found, err := tx.Query(ctx, "SELECT "+columns+", NULL::bytea, NULL::bytea FROM ai_credentials WHERE id = $1 AND leased_to = $2 AND "+
		fleetLogin, id, machine)
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil || len(list) == 0 {
		return nil, err
	}
	l := list[0].login()
	return &l, nil
}

// The kinds of a machine's report (§6.4), as claudecreds names them, and a recovery.
const (
	EventRateLimit = "rate_limit"
	EventPermanent = "permanent"
	EventTransient = "transient"
	EventRecovered = "recovered"
)

// Change is one row's health change.
type Change struct {
	ID            string  `json:"id"`
	Before        string  `json:"before"`
	After         string  `json:"after"`
	CooldownUntil *string `json:"cooldown_until"`
}

// LoginEvent records what a machine's session learned of a fleet login, with the agent's
// health-write rules (record): a rate limit is a cooldown until resets (the default cooldown
// when nil), held between one second and a day from now as the agent holds it
// (credentialErrors.ts cooldownUntil), the later cooldown winning; it cools every claude_login
// row of the login's account (§6.1). A permanent failure disables the login, a transient one
// records its error, and a recovery ends an expired cooldown. The rows are locked in id order.
// until is the cooldown taken, for a rate limit.
func LoginEvent(ctx context.Context, tx pgx.Tx, id, kind, reason string, resets *string) ([]Change, *time.Time, error) {
	var until *time.Time
	scope := "id = @id"
	sql := ""
	switch kind {
	case EventRateLimit:
		if err := tx.QueryRow(ctx, `SELECT LEAST(GREATEST(COALESCE($1::timestamptz, now() + interval '60 seconds'),
			now() + interval '1 second'), now() + interval '24 hours')`, resets).Scan(&until); err != nil {
			return nil, nil, err
		}
		scope = `kind = 'claude_login' AND (id = @id OR account_uuid =
			(SELECT account_uuid FROM ai_credentials WHERE id = @id AND kind = 'claude_login'))`
		sql = record["cooling_down"]
	case EventPermanent:
		sql = record["disabled"]
	case EventTransient:
		sql = record["transient"]
	case EventRecovered:
		sql = record["used"]
	default:
		return nil, nil, fmt.Errorf("no event kind %q", kind)
	}
	var reasonArg *string
	if kind != EventRecovered {
		reasonArg = &reason
	}
	rows, err := tx.Query(ctx, `WITH b AS (SELECT id, status AS raw, CASE WHEN status = 'cooling_down'
			AND cooldown_until <= now() THEN 'active' ELSE status END AS status FROM ai_credentials
			WHERE `+scope+` ORDER BY id FOR UPDATE) `+sql+`
		FROM b WHERE c.id = b.id RETURNING c.id, b.status, c.status, c.cooldown_until`,
		pgx.NamedArgs{"id": id, "reason": reasonArg, "until": until, "replacing": nil})
	if err != nil {
		return nil, nil, err
	}
	changes := []Change{}
	for rows.Next() {
		var c Change
		var at *time.Time
		if err := rows.Scan(&c.ID, &c.Before, &c.After, &at); err != nil {
			rows.Close()
			return nil, nil, err
		}
		c.CooldownUntil = iso(at)
		changes = append(changes, c)
	}
	return changes, until, rows.Err()
}
