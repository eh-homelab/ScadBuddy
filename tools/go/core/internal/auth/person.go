package auth

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"

	"github.com/jackc/pgx/v5"
)

// PersonAlsoSetting is the stored setting that names the callers, besides a person signed in
// themselves (a login or break_glass session), that pass a "person" route whose Route sets
// PersonAlso (#9412): a list of AlsoDelegated and AlsoWriteToken (auth/routes.py PERSON_ALSO).
// No row, an empty list or a value that is not a list is the default: a person signed in
// themselves only. No entry lets an anonymous caller, a service or a read, fleet or transcripts
// token through.
const PersonAlsoSetting = "person_routes_also_allow"

// The entries PersonAlsoSetting may hold.
const (
	// AlsoDelegated is a delegated session: a browser the assistant drives for its person.
	AlsoDelegated = "delegated"
	// AlsoWriteToken is a person's access token of scope "write".
	AlsoWriteToken = "write_token"
)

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

// SignedIn says whether c is a person signed in themselves: a login or break_glass session.
// It is the "person" class's own caller; passesPerson adds the setting's entries to it.
func (c Caller) SignedIn() bool {
	return c.Kind == KindPerson && (c.SessionKind == "login" || c.SessionKind == "break_glass")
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
// through, so the row tells which one acted.
func PersonLabel(c Caller) string {
	switch PersonEntry(c) {
	case AlsoDelegated:
		return "delegated session of " + c.Principal
	case AlsoWriteToken:
		return "write token " + c.TokenID + " of " + c.Principal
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
	return slices.DeleteFunc(names, func(n string) bool { return n != AlsoDelegated && n != AlsoWriteToken }), nil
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

// personAlso reads the setting for the caller of a "person" route that sets PersonAlso, when
// an entry names that caller; otherwise it reads nothing. A failed read is the default, and
// logged.
func (r *Resolver) personAlso(ctx context.Context, route Route, c Caller) []string {
	if route.Class != "person" || !route.PersonAlso || PersonEntry(c) == "" || r.Pool == nil {
		return nil
	}
	also, err := ReadPersonAlso(ctx, r.Pool)
	if err != nil {
		slog.WarnContext(ctx, "the setting "+PersonAlsoSetting+" was not read; a person route takes a person signed in themselves only",
			"err_type", errType(err))
		return nil
	}
	return also
}

func errType(err error) string {
	var pgErr interface{ SQLState() string }
	if errors.As(err, &pgErr) {
		return "sqlstate " + pgErr.SQLState()
	}
	return "error"
}
