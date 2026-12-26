package discover

import (
	"net/netip"
	"testing"
)

func TestOutboundAddress(t *testing.T) {
	// A loopback address is no use to another machine, and neither is a server that is none.
	for _, server := range []string{"127.0.0.1:443", "", "no port"} {
		if got := OutboundAddress(server); got != "" {
			t.Errorf("%q: %q", server, got)
		}
	}
	// No packet goes out, so any address does; a machine with no route has none to give.
	if got := OutboundAddress("192.0.2.1:443"); got != "" {
		if a, err := netip.ParseAddr(got); err != nil || a.IsLoopback() || a.IsUnspecified() {
			t.Errorf("not an address of this machine: %q", got)
		}
	}
}
