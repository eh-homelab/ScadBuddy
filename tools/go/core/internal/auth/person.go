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
// themselves (Caller.SignedIn: a login, break_glass or front-door caller), that pass a
// "person" route whose Route sets PersonAlso (#9412): a list of AlsoDelegated, AlsoWriteToken
// and AlsoAnonymous (auth/routes.py PERSON_ALSO). No row, an empty list or a value that is not
// a list is the default: a person signed in themselves only. No entry lets a service or a read,
// fleet or transcripts token through.
const PersonAlsoSetting = "person_routes_also_allow"

// PersonAnonymousAsSetting is the stored setting that names the principal an anonymous caller
// acts as while PersonAlsoSetting names AlsoAnonymous (#9453): a JSON string. No row, an empty
// string or a value that is not a principal lets no anonymous caller through. No client writes
// it: Python's settings route (api/settings.py _person_routes_by_a_person) stores the principal
// of the person signed in themselves who turns AlsoAnonymous on, and refuses both settings to
// every other caller. Core serves no write of either.
const PersonAnonymousAsSetting = "person_routes_anonymous_as"

// The entries PersonAlsoSetting may hold.
const (
	// AlsoDelegated is a delegated session: a browser the assistant drives for its person.
	AlsoDelegated = "delegated"
	// AlsoWriteToken is a person's access token of scope "write".
	AlsoWriteToken = "write_token"
	// AlsoAnonymous is a caller with no credential, such as a browser with no session. It acts
	// as the principal PersonAnonymousAsSetting names, which the gate puts on it
	// (Resolver.AnonymousAs).
	AlsoAnonymous = "anonymous"
)

// PersonEntry is c's entry in PersonAlsoSetting, or "" for a caller no entry names. A
// caller with no principal has none: the route must act for a real person.
func PersonEntry(c Caller) string {
	switch {
	case c.Principal == "":
		return ""
	case c.Kind == KindAnonymous:
		// Only the gate gives an anonymous caller a principal: PersonAnonymousAsSetting's.
		return AlsoAnonymous
	case c.Kind == KindPerson && c.SessionKind == "delegated":
		return AlsoDelegated
	case c.Kind == KindToken && c.TokenScope == "write":
		return AlsoWriteToken
	}
	return ""
}

// passesPerson says whether c passes the "person" class when the setting holds also.
func passesPerson(c Caller, also []string) bool {
	if c.SignedIn() {
		return true
	}
	entry := PersonEntry(c)
	return entry != "" && slices.Contains(also, entry)
}

// PersonLabel is the caller as a person route's audit row names it (principal_label): the
// principal for a person signed in themselves, else the kind of caller the setting let
// through, so the row tells which one acted. An action a person approved for another (Via) names both.
func PersonLabel(c Caller) string {
	if via := c.Via; via != "" {
		c.Via = ""
		return via + ", approved by " + PersonLabel(c)
	}
	switch PersonEntry(c) {
	case AlsoDelegated:
		return "delegated session of " + c.Principal
	case AlsoWriteToken:
		return "write token " + c.TokenID + " of " + c.Principal
	case AlsoAnonymous:
		return "anonymous caller acting as " + c.Principal
	}
	return c.Principal
}

// ReadPersonAlso reads PersonAlsoSetting now, never from a cache. An entry it does not know
// is dropped.
func ReadPersonAlso(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) ([]string, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, PersonAlsoSetting).Scan(&raw)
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
	return slices.DeleteFunc(names, func(n string) bool {
		return n != AlsoDelegated && n != AlsoWriteToken && n != AlsoAnonymous
	}), nil
}

// ReadAnonymousAs reads PersonAnonymousAsSetting now, never from a cache: the principal, or ""
// for no row, a value that is not a string, or one that is not a principal (principalPattern).
func ReadAnonymousAs(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}) (string, error) {
	var raw []byte
	err := q.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, PersonAnonymousAsSetting).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var principal string
	if json.Unmarshal(raw, &principal) != nil || !principalPattern.MatchString(principal) {
		return "", nil
	}
	return principal, nil
}

// principalPattern is core/authorship.py _PRINCIPAL: printable ASCII with no space, at most
// 300 characters.
var principalPattern = regexp.MustCompile(`^[\x21-\x7e]{1,300}$`)

// FleetReader is the person whose fleet sessions the caller reads (the fleet.transcripts
// class): a person signed in themselves, their transcripts token, or an anonymous caller the
// gate gave PersonAnonymousAsSetting's principal. "" for anyone else; a service reads by its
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

// WithPersonAlso is ctx carrying the setting's entries, as Gate puts them for a "person" route.
func WithPersonAlso(ctx context.Context, also []string) context.Context {
	return context.WithValue(ctx, personAlsoKey{}, also)
}

// PersonAlsoOf is what Gate read of PersonAlsoSetting for this request; nil (the default)
// where no gate ran, the route does not set PersonAlso, or the caller is one no entry names.
func PersonAlsoOf(ctx context.Context) []string {
	also, _ := ctx.Value(personAlsoKey{}).([]string)
	return also
}

// PassesPerson says whether the caller on ctx passes the "person" class, with the setting Gate
// read, and acts for a principal. A handler that checks the class in every mode calls it.
func PassesPerson(ctx context.Context) bool {
	c := CallerOf(ctx)
	return c.Principal != "" && passesPerson(c, PersonAlsoOf(ctx))
}

// personCaller is the caller of a route that sets PersonAlso as the gate puts it on the
// request, with what it read of PersonAlsoSetting. An anonymous caller gets
// PersonAnonymousAsSetting's principal while PersonAlsoSetting names AlsoAnonymous
// (AnonymousAs), and only on a request that carries X-ScadBuddy-Request: 1 (header) or on a
// scriptless GET, so that another site's page cannot act as that principal. On a "person"
// route the setting is read for a caller an entry names. Any other caller, and every caller of
// a route that does not set PersonAlso, reads nothing and is unchanged. A failed read is the
// default, and logged.
func (r *Resolver) personCaller(ctx context.Context, route Route, c Caller, header bool) (Caller, []string) {
	if !route.PersonAlso || r.Pool == nil {
		return c, nil
	}
	if c.Kind == KindAnonymous {
		if !header && !route.Scriptless {
			return c, nil
		}
		also, principal := r.anonymousAs(ctx)
		if principal == "" {
			return c, nil
		}
		c.Principal = principal
		return c, also
	}
	if route.Class != "person" || PersonEntry(c) == "" {
		return c, nil
	}
	also, err := ReadPersonAlso(ctx, r.Pool)
	if err != nil {
		slog.WarnContext(ctx, "the setting "+PersonAlsoSetting+" was not read; a person route takes a person signed in themselves only",
			"err_type", errType(err))
		return c, nil
	}
	return c, also
}

// AnonymousAs is the principal an anonymous caller acts as on the fleet's routes:
// PersonAnonymousAsSetting's while PersonAlsoSetting names AlsoAnonymous, else "". Both are
// read now. A failed read is "", and logged.
func (r *Resolver) AnonymousAs(ctx context.Context) string {
	_, principal := r.anonymousAs(ctx)
	return principal
}

// anonymousAs is AnonymousAs with what it read of PersonAlsoSetting.
func (r *Resolver) anonymousAs(ctx context.Context) ([]string, string) {
	if r.Pool == nil {
		return nil, ""
	}
	also, err := ReadPersonAlso(ctx, r.Pool)
	if err != nil {
		slog.WarnContext(ctx, "the setting "+PersonAlsoSetting+" was not read; an anonymous caller passes no fleet route",
			"err_type", errType(err))
		return nil, ""
	}
	if !slices.Contains(also, AlsoAnonymous) {
		return nil, ""
	}
	principal, err := ReadAnonymousAs(ctx, r.Pool)
	if err != nil {
		slog.WarnContext(ctx, "the setting "+PersonAnonymousAsSetting+" was not read; an anonymous caller passes no fleet route",
			"err_type", errType(err))
		return nil, ""
	}
	if principal == "" {
		return nil, ""
	}
	return also, principal
}

func errType(err error) string {
	var pgErr interface{ SQLState() string }
	if errors.As(err, &pgErr) {
		return "sqlstate " + pgErr.SQLState()
	}
	return "error"
}
