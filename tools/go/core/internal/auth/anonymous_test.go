package auth

import (
	"context"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The entry "anonymous" (#9453) gives an anonymous caller a principal on a route that sets
// PersonAlso only. On any other route, a "person" route among them (the settings that hold
// the allowance are written through one), the caller stays anonymous and passes nothing, so
// it cannot widen the allowance itself.
func TestTheAnonymousEntryGivesAPrincipalOnPersonAlsoRoutesOnly(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	for _, q := range []string{
		`INSERT INTO settings (name, value) VALUES ('person_routes_also_allow', '["anonymous"]'::jsonb)`,
		`INSERT INTO settings (name, value) VALUES ('person_routes_anonymous_as', '"user:break-glass#break-glass"'::jsonb)`,
	} {
		if _, err := pool.Exec(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	r := &Resolver{Pool: pool}
	anonymous := Caller{Kind: KindAnonymous}

	c, also := r.personCaller(ctx, Route{Class: "person", PersonAlso: true}, anonymous, true)
	if c.Principal != "user:break-glass#break-glass" || WouldRefuse("person", c, true, true, "POST", also) != "" {
		t.Fatalf("on a fleet route: %+v %v", c, also)
	}
	if r.AnonymousAs(ctx) != "user:break-glass#break-glass" {
		t.Fatal("AnonymousAs")
	}
	// Without the request header, another site's page stays anonymous.
	if c, _ := r.personCaller(ctx, Route{Class: "person", PersonAlso: true}, anonymous, false); c.Principal != "" {
		t.Fatalf("no header: %+v", c)
	}
	for _, route := range []Route{{Class: "person"}, {Class: "api"}, {Class: "internal.outputs"}, {Class: "crud.agent"}} {
		c, also := r.personCaller(ctx, route, anonymous, true)
		if c.Principal != "" || also != nil {
			t.Errorf("%+v: %+v %v", route, c, also)
		}
		if reason := WouldRefuse(route.Class, c, true, true, "PUT", also); reason == "" {
			t.Errorf("%+v: an anonymous caller passed", route)
		}
		ctx := WithPersonAlso(WithCaller(ctx, c), also)
		if PassesPerson(ctx) || FleetReader(c) != "" {
			t.Errorf("%+v: an anonymous caller passed the person class", route)
		}
	}
	// A service never takes the principal, even on a fleet route.
	service := Caller{Kind: KindService, Service: &Service{Caller: "agent", Scopes: []string{"api"}}}
	if c, _ := r.personCaller(ctx, Route{Class: "person", PersonAlso: true}, service, true); c.Principal != "" {
		t.Fatalf("service: %+v", c)
	}
}
