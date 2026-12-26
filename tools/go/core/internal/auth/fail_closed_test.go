package auth

import (
	"bytes"
	"context"
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// failQueries is a query tracer that cancels each query with the argument arg.
type failQueries struct{ arg string }

func (f *failQueries) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if f.arg != "" && slices.Contains(d.Args, any(f.arg)) {
		ctx, cancel := context.WithCancel(ctx)
		cancel()
		return ctx
	}
	return ctx
}

func (*failQueries) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// A setting that widens who passes a person route and cannot be read widens nothing: a
// person's write token and an anonymous caller are refused as with no row, and the log names
// the setting and the kind of error.
func TestAPersonSettingThatIsNotReadLetsNoOneThrough(t *testing.T) {
	fail := &failQueries{}
	pool := testdb.NewWith(t, func(c *pgxpool.Config) { c.ConnConfig.Tracer = fail })
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES
		('person_routes_also_allow', '["anonymous", "write_token"]'::jsonb),
		('person_routes_anonymous_as', '"user:break-glass#break-glass"'::jsonb)`); err != nil {
		t.Fatal(err)
	}
	r := &Resolver{Pool: pool}
	route := Route{Class: "person", PersonAlso: true}
	anonymous := Caller{Kind: KindAnonymous}
	token := Caller{Kind: KindToken, TokenScope: "write", TokenID: "t1", Principal: "user:x#ana"}
	passes := func(c Caller) bool {
		c, also := r.personCaller(ctx, route, c, true)
		return WouldRefuse("person", c, true, true, "POST", also) == ""
	}
	if !passes(anonymous) || !passes(token) {
		t.Fatal("the settings let neither through, so a refusal below would prove nothing")
	}
	var logs bytes.Buffer
	defer captureLogs(&logs)()
	for _, c := range []struct {
		unread string
		token  bool
	}{{PersonAlsoSetting, false}, {PersonAnonymousAsSetting, true}} {
		logs.Reset()
		fail.arg = c.unread
		if passes(anonymous) || r.AnonymousAs(ctx) != "" {
			t.Errorf("%s not read: an anonymous caller passes", c.unread)
		}
		if got := passes(token); got != c.token {
			t.Errorf("%s not read: a write token passes %v, want %v", c.unread, got, c.token)
		}
		if !strings.Contains(logs.String(), c.unread) {
			t.Errorf("the log does not name %s: %s", c.unread, logs.String())
		}
	}
	// The database's own error is logged as its code, not its text.
	fail.arg = ""
	if _, err := pool.Exec(ctx, `ALTER TABLE settings RENAME COLUMN value TO secret_column`); err != nil {
		t.Fatal(err)
	}
	logs.Reset()
	if passes(anonymous) || passes(token) {
		t.Error("a settings table that cannot be read lets a caller through")
	}
	if got := logs.String(); !strings.Contains(got, "sqlstate 42703") || strings.Contains(got, "column") {
		t.Errorf("log %s; want the code alone", got)
	}
}

// Token names a live access token's person, and no one for anything else: a lookup that fails
// too.
func TestTokenIsNoOneWhenTheLookupFails(t *testing.T) {
	pool := testdb.New(t)
	v := loadVectors(t)
	seed(t, pool, v)
	r := &Resolver{Pool: pool}
	live := ""
	for _, c := range v.Callers {
		a := header(c.Headers).Get("Authorization")
		if got := r.Caller(context.Background(), header(c.Headers)); got.Kind == KindToken {
			live = a
			if token := r.Token(context.Background(), a); token == nil || token.TokenID != got.TokenID {
				t.Errorf("%s: token %+v, want %+v", c.Name, token, got)
			}
		} else if token := r.Token(context.Background(), a); token != nil {
			t.Errorf("%s: token %+v for a caller that is %s", c.Name, token, got.Kind)
		}
	}
	if live == "" {
		t.Fatal("the vectors hold no live access token")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if token := r.Token(ctx, live); token != nil {
		t.Errorf("a failed lookup is %+v", token)
	}
}

// A person's session has no scope: a scope is a credential's grant, so a check of one never
// passes for a session or for no one.
func TestHasScope(t *testing.T) {
	for _, c := range []struct {
		name   string
		caller Caller
		want   []string
	}{
		{"a service", Caller{Kind: KindService, Service: &Service{Caller: "agent", Scopes: []string{"api", "read"}}}, []string{"api", "read"}},
		{"a write token", Caller{Kind: KindToken, TokenScope: "write", Principal: "user:x#ana"}, []string{"write"}},
		{"a person", Caller{Kind: KindPerson, SessionKind: "login", Principal: "user:x#ana"}, nil},
		{"an anonymous caller", Caller{Kind: KindAnonymous}, nil},
	} {
		ctx := WithCaller(context.Background(), c.caller)
		for _, scope := range []string{"api", "read", "write", "fleet", ""} {
			if got := HasScope(ctx, scope); got != slices.Contains(c.want, scope) {
				t.Errorf("%s has scope %q: %v", c.name, scope, got)
			}
		}
	}
	if HasScope(context.Background(), "read") {
		t.Error("a request that no gate saw has a scope")
	}
}

// A quoted cookie reads as Python's http.cookies reads it, so both servers see one session.
func TestAQuotedCookieIsUnquoted(t *testing.T) {
	for _, c := range [][2]string{
		{`"plain"`, "plain"},
		{`"a\"b\\c"`, `a"b\c`},
		{`"\101\054"`, "A,"},
		{`"\501"`, "501"},
		{`"end\"`, `end\`},
		{"\"a\\\nb\"", "a\\\nb"},
		{`"`, `"`},
		{`unquoted\"`, `unquoted\"`},
	} {
		if got := parseCookies("x=1; " + SessionCookie + "=" + c[0])[SessionCookie]; got != c[1] {
			t.Errorf("%q reads %q, want %q", c[0], got, c[1])
		}
	}
	h := http.Header{"Cookie": {SessionCookie + `="too-short"`}}
	if c := (&Resolver{}).Caller(context.Background(), h); c.Kind != KindAnonymous {
		t.Errorf("a cookie that is no session token is %+v", c)
	}
}
