package auth

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"regexp"
	"slices"

	"github.com/jackc/pgx/v5"
)

// PersonAlsoSetting is the stored setting that names the callers, besides a person signed in
// themselves (Caller.SignedIn: a login, break_glass or front-door caller), that pass every
// "person" route (#9412) and every handler's own person check (PersonCaller): a list of
// AlsoDelegated and AlsoWriteToken (auth/routes.py PERSON_ALSO). No row, an empty list or a
// value that is not a list is the default: a person signed in themselves only. No entry lets a
// service, an anonymous caller or a read, fleet or transcripts token through.
const PersonAlsoSetting = "person_routes_also_allow"

// AllowAnonymousSetting is the stored setting that says what an anonymous caller (no
// credential, such as a browser with no session) may do (#9412): a list of AnonymousAll or
// areas (Areas). An anonymous caller passes a "person" or fleet.transcripts route, and a
// handler's own person check, while the list holds AnonymousAll or the route's Area. No row, an
// empty list or a value that is not a list lets it through nothing. auth/routes.py
// ALLOW_ANONYMOUS names the same.
const AllowAnonymousSetting = "allow_anonymous"

// PersonAnonymousAsSetting is the stored setting that names the principal an anonymous caller
// acts as where AllowAnonymousSetting lets it through (#9453): a JSON string. No row, an empty
// string or a value that is not a principal is AnonymousPrincipal. No client writes it:
// Python's settings route (api/settings.py _person_routes_by_a_person) stores the principal of
// the person signed in themselves who turns AllowAnonymousSetting on. Core serves no write of
// either.
const PersonAnonymousAsSetting = "person_routes_anonymous_as"

// AnonymousPrincipal is the principal an anonymous caller acts as while
// PersonAnonymousAsSetting names none (auth/routes.py ANONYMOUS_PRINCIPAL).
const AnonymousPrincipal = "user:anonymous"

// The entries PersonAlsoSetting may hold.
const (
	// AlsoDelegated is a delegated session: a browser the assistant drives for its person.
	AlsoDelegated = "delegated"
	// AlsoWriteToken is a person's access token of scope "write".
	AlsoWriteToken = "write_token"
)

// AnonymousAll is the entry of AllowAnonymousSetting that lets an anonymous caller through
// every area, an area added later among them.
const AnonymousAll = "all"

// The areas of the person routes (Route.Area, auth/routes.py PersonArea). Each "person" and
// fleet.transcripts route names one; Gate.Wrap refuses to serve one that names none.
const (
	// AreaFleet is the fleet: sessions, transcripts, files, chat, logins, machines, rescans,
	// archive, transcript grants and the Fleet page's forward.
	AreaFleet = "fleet"
	// AreaTmux is a person's tmux commands on a fleet machine: spawn, send and their read.
	AreaTmux = "tmux"
	// AreaSettings is a settings write that only a person makes.
	AreaSettings = "settings"
	// AreaAccounts is the login configuration, sessions, access tokens and service
	// credentials.
	AreaAccounts = "accounts"
	// AreaMoney is payments, the bank link, an order's bank deposits and the like.
	AreaMoney = "money"
	// AreaFlows is a flow's approvals and grants.
	AreaFlows = "flows"
)

// Areas are the areas AllowAnonymousSetting may name besides AnonymousAll.
var Areas = []string{AreaFleet, AreaTmux, AreaSettings, AreaAccounts, AreaMoney, AreaFlows}

// AnonymousAllowed says whether an anonymous caller passes a route of area while
// AllowAnonymousSetting holds allow: it holds AnonymousAll or area. A route with no area (an
// "api" or flow.host route, which any login passes) takes AnonymousAll only.
func AnonymousAllowed(allow []string, area string) bool {
	return slices.Contains(allow, AnonymousAll) || (area != "" && slices.Contains(allow, area))
}

// AnyLoginClass says whether class is a route any login passes ("api", flow.host): an
// anonymous caller passes it while AllowAnonymousSetting holds AnonymousAll.
func AnyLoginClass(class string) bool { return class == "api" || class == "flow.host" }

// PersonEntry is c's entry in PersonAlsoSetting, or "" for a caller no entry names. A
// caller with no principal has none: the route must act for a real person.
func PersonEntry(c Caller) string {
	switch {
	case c.Principal == "":
		return ""
	case c.Kind == KindPerson && c.SessionKind == "delegated":
		return AlsoDelegated
	case c.Kind == KindToken && c.TokenScope == "write":
		return AlsoWriteToken
	}
	return ""
}

// passesPerson says whether c passes the "person" class when PersonAlsoSetting holds also. An
// anonymous caller passes with a principal, which only the gate gives it, where
// AllowAnonymousSetting lets it through (Resolver.personCaller, PersonCaller).
func passesPerson(c Caller, also []string) bool {
	if c.SignedIn() || (c.Kind == KindAnonymous && c.Principal != "") {
		return true
	}
	entry := PersonEntry(c)
	return entry != "" && slices.Contains(also, entry)
}

// PersonLabel is the caller as a person route's audit row names it (principal_label): the
// principal for a person signed in themselves, else the kind of caller the settings let
// through, so the row tells which one acted.
func PersonLabel(c Caller) string {
	if c.Kind == KindAnonymous && c.Principal != "" {
		return "anonymous caller (acting as " + c.Principal + ")"
	}
	switch PersonEntry(c) {
	case AlsoDelegated:
		return "delegated session of " + c.Principal
	case AlsoWriteToken:
		return "write token " + c.TokenID + " of " + c.Principal
	}
	return c.Principal
}

type queryRower interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// readList reads the stored setting name, a list of strings, now, never from a cache. An
// entry known does not take is dropped; no row or a value that is not a list is nil.
func readList(ctx context.Context, q queryRower, name string, known func(string) bool) ([]string, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	if json.Unmarshal(raw, &names) != nil {
		return nil, nil
	}
	return slices.DeleteFunc(names, func(n string) bool { return !known(n) }), nil
}

// ReadPersonAlso reads PersonAlsoSetting now, never from a cache. An entry it does not know
// is dropped.
func ReadPersonAlso(ctx context.Context, q queryRower) ([]string, error) {
	return readList(ctx, q, PersonAlsoSetting, func(n string) bool {
		return n == AlsoDelegated || n == AlsoWriteToken
	})
}

// allowAnonymousOf is AllowAnonymousSetting's stored value as a list: an entry it does not know
// is dropped; no row or a value that is not a list is nil.
func allowAnonymousOf(raw []byte) []string {
	var names []string
	if raw == nil || json.Unmarshal(raw, &names) != nil {
		return nil
	}
	return slices.DeleteFunc(names, func(n string) bool { return n != AnonymousAll && !slices.Contains(Areas, n) })
}

// anonymousAsOf is PersonAnonymousAsSetting's stored value: the principal, or
// AnonymousPrincipal for no row, a value that is not a string, or one that is not a principal
// (principalPattern).
func anonymousAsOf(raw []byte) string {
	var principal string
	if raw == nil || json.Unmarshal(raw, &principal) != nil || !principalPattern.MatchString(principal) {
		return AnonymousPrincipal
	}
	return principal
}

// principalPattern is core/authorship.py _PRINCIPAL: printable ASCII with no space, at most
// 300 characters.
var principalPattern = regexp.MustCompile(`^[\x21-\x7e]{1,300}$`)

// FleetReader is the person whose fleet sessions the caller reads (the fleet.transcripts
// class): a person signed in themselves, their transcripts token, or an anonymous caller the
// gate gave a principal (AllowAnonymousSetting). "" for anyone else; a service reads by its
// grants instead.
func FleetReader(c Caller) string {
	if c.Principal == "" {
		return ""
	}
	switch {
	case c.SignedIn(),
		c.Kind == KindToken && c.TokenScope == TranscriptsScope,
		c.Kind == KindAnonymous:
		return c.Principal
	}
	return ""
}

type personAlsoKey struct{}

type allowAnonymousKey struct{}

// WithPersonAlso is ctx carrying PersonAlsoSetting's entries, as Gate puts them for a "person"
// route.
func WithPersonAlso(ctx context.Context, also []string) context.Context {
	return context.WithValue(ctx, personAlsoKey{}, also)
}

// PersonAlsoOf is what Gate read of PersonAlsoSetting for this request; nil (the default)
// where no gate ran, the route is not a "person" route, or the caller is one no entry names.
func PersonAlsoOf(ctx context.Context) []string {
	also, _ := ctx.Value(personAlsoKey{}).([]string)
	return also
}

// WithAllowAnonymous is ctx carrying AllowAnonymousSetting's entries, as Gate puts them for an
// anonymous caller it gave a principal.
func WithAllowAnonymous(ctx context.Context, allow []string) context.Context {
	return context.WithValue(ctx, allowAnonymousKey{}, allow)
}

// AllowAnonymousOf is what Gate read of AllowAnonymousSetting for this request; nil (the
// default) where it read nothing.
func AllowAnonymousOf(ctx context.Context) []string {
	allow, _ := ctx.Value(allowAnonymousKey{}).([]string)
	return allow
}

// PersonCaller is the caller on ctx as a handler's own person check of area sees it: an
// anonymous caller keeps the principal the gate gave it only while what the gate read of
// AllowAnonymousSetting lets it through area. Every handler that checks the "person" class
// itself, in every SCADBUDDY_AUTH_MODE, checks this caller (PassesPerson, or WouldRefuse for
// the refusal's reason).
func PersonCaller(ctx context.Context, area string) Caller {
	c := CallerOf(ctx)
	if c.Kind == KindAnonymous && !AnonymousAllowed(AllowAnonymousOf(ctx), area) {
		c.Principal = ""
	}
	return c
}

// PassesPerson says whether the caller of a handler of area passes the "person" class
// (PersonCaller), with the settings Gate read, and acts for a principal.
func PassesPerson(ctx context.Context, area string) bool {
	c := PersonCaller(ctx, area)
	return c.Principal != "" && passesPerson(c, PersonAlsoOf(ctx))
}

// personCaller is the caller of a route as the gate puts it on the request, with what it read
// of PersonAlsoSetting and AllowAnonymousSetting. An anonymous caller of a "person" or
// fleet.transcripts route, or, when refusing is enforce's or observe's to do (refusing), of an
// "api" or flow.host route (AnyLoginClass), gets PersonAnonymousAsSetting's principal
// (AnonymousPrincipal when it names none) while AllowAnonymousSetting lets it through the
// route's Area (AnonymousAll only for a route with none), and only on a request that carries
// X-ScadBuddy-Request: 1 (header) or on a scriptless GET, so that another site's page cannot act
// as that principal. On a "person" route PersonAlsoSetting is read for a caller an entry names.
// Any other caller, and every caller of a route of another class, reads nothing and is
// unchanged. A failed read is the default, and logged.
func (r *Resolver) personCaller(ctx context.Context, route Route, c Caller, header, refusing bool) (Caller, []string, []string) {
	anyLogin := refusing && AnyLoginClass(route.Class) && c.Kind == KindAnonymous
	if r.Pool == nil || (!NeedsArea(route.Class) && !anyLogin) {
		return c, nil, nil
	}
	if c.Kind == KindAnonymous {
		if !header && !route.Scriptless {
			return c, nil, nil
		}
		allow, principal := r.anonymousAs(ctx, route.Area)
		if principal == "" {
			return c, nil, nil
		}
		c.Principal = principal
		return c, nil, allow
	}
	if route.Class != "person" || PersonEntry(c) == "" {
		return c, nil, nil
	}
	also, err := ReadPersonAlso(ctx, r.Pool)
	if err != nil {
		slog.WarnContext(ctx, "the setting "+PersonAlsoSetting+" was not read; a person route takes a person signed in themselves only",
			"err_type", errType(err))
		return c, nil, nil
	}
	return c, also, nil
}

// AnonymousAs is the principal an anonymous caller acts as on a route of area:
// PersonAnonymousAsSetting's (AnonymousPrincipal when it names none) while
// AllowAnonymousSetting lets it through area, else "". Both are read now. A failed read is "",
// and logged.
func (r *Resolver) AnonymousAs(ctx context.Context, area string) string {
	_, principal := r.anonymousAs(ctx, area)
	return principal
}

// anonymousAs is AnonymousAs with what it read of AllowAnonymousSetting. Both settings come
// in one read of their two rows by primary key.
func (r *Resolver) anonymousAs(ctx context.Context, area string) ([]string, string) {
	if r.Pool == nil {
		return nil, ""
	}
	rows := map[string][]byte{}
	result, err := r.Pool.Query(ctx, `SELECT name, value FROM settings WHERE name = ANY($1)`,
		[]string{AllowAnonymousSetting, PersonAnonymousAsSetting})
	if err == nil {
		for result.Next() {
			var (
				name  string
				value []byte
			)
			if err = result.Scan(&name, &value); err != nil {
				break
			}
			rows[name] = value
		}
		result.Close()
		if err == nil {
			err = result.Err()
		}
	}
	if err != nil {
		slog.WarnContext(ctx, "the setting "+AllowAnonymousSetting+" was not read; an anonymous caller passes no person route",
			"err_type", errType(err))
		return nil, ""
	}
	allow := allowAnonymousOf(rows[AllowAnonymousSetting])
	if !AnonymousAllowed(allow, area) {
		return nil, ""
	}
	return allow, anonymousAsOf(rows[PersonAnonymousAsSetting])
}

func errType(err error) string {
	var pgErr interface{ SQLState() string }
	if errors.As(err, &pgErr) {
		return "sqlstate " + pgErr.SQLState()
	}
	return "error"
}
