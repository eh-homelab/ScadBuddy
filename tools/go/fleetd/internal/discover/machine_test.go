package discover

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestOutboundAddress(t *testing.T) {
	// A loopback address is no use to another machine, and neither is a server that is none.
	for _, server := range []string{"127.0.0.1:443", "", "no port"} {
		if got := OutboundAddress(context.Background(), server); got != "" {
			t.Errorf("%q: %q", server, got)
		}
	}
	// No packet goes out, so any address does; a machine with no route has none to give.
	if got := OutboundAddress(context.Background(), "192.0.2.1:443"); got != "" {
		if a, err := netip.ParseAddr(got); err != nil || a.IsLoopback() || a.IsUnspecified() {
			t.Errorf("not an address of this machine: %q", got)
		}
	}
}

// A resolver that does not answer holds up nothing that was cancelled.
func TestOutboundAddressEndsItsLookupWithTheContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ended := make(chan error, 1)
	was := net.DefaultResolver
	t.Cleanup(func() { net.DefaultResolver = was })
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(lookup context.Context, _, _ string) (net.Conn, error) {
		cancel()
		<-lookup.Done() // at the latest at the resolver's own timeout
		select {
		case ended <- lookup.Err():
		default:
		}
		return nil, lookup.Err()
	}}
	if got := OutboundAddress(ctx, "core.example:443"); got != "" {
		t.Errorf("an address with no answer: %q", got)
	}
	select {
	case err := <-ended:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("the lookup ended with %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no lookup was made")
	}
}
