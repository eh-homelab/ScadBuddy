package desktop

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Protocol is how a desktop is reached.
type Protocol string

// The protocols.
const (
	RDP Protocol = "rdp"
	VNC Protocol = "vnc"
)

// Reason is why a desktop did not open, or ended. The page has a text for each.
type Reason string

// The reasons. The ones from helper/deskview.c have the same words there.
const (
	ReasonUnknownHost   Reason = "unknown-host"
	ReasonAddress       Reason = "address-not-allowed"
	ReasonRefused       Reason = "connection-refused"
	ReasonUnreachable   Reason = "unreachable"
	ReasonNoAnswer      Reason = "no-answer"
	ReasonBusy          Reason = "too-many-desktops"
	ReasonFailed        Reason = "failed"
	ReasonClosed        Reason = "closed"
	ReasonIdle          Reason = "idle"
	ReasonTooLong       Reason = "too-long"
	ReasonRestarting    Reason = "restarting"
	ReasonLoginNeeded   Reason = "login-needed"
	ReasonLoginFailed   Reason = "login-failed"
	ReasonExpired       Reason = "password-expired"
	ReasonAccount       Reason = "account-refused"
	ReasonCertificate   Reason = "certificate-changed"
	ReasonSecurity      Reason = "security-unsupported"
	ReasonProtocol      Reason = "protocol-failed"
	ReasonRemoteClosed  Reason = "remote-closed"
	ReasonRemoteTimeout Reason = "remote-timeout"
	ReasonSignedOff     Reason = "signed-off"
	ReasonTakenOver     Reason = "taken-over"
)

// fromHelper are the reasons a helper may give.
var fromHelper = map[Reason]bool{
	ReasonLoginNeeded: true, ReasonLoginFailed: true, ReasonExpired: true, ReasonAccount: true,
	ReasonCertificate: true, ReasonSecurity: true, ReasonProtocol: true, ReasonRemoteClosed: true,
	ReasonRemoteTimeout: true, ReasonSignedOff: true, ReasonTakenOver: true,
}

// Refusal is a desktop that did not open. Certificate is the one the machine has now, with
// ReasonCertificate.
type Refusal struct {
	Reason      Reason
	Certificate string
}

func (r *Refusal) Error() string { return "the desktop did not open: " + string(r.Reason) }

func refuse(reason Reason) error { return &Refusal{Reason: reason} }

// Policy says which addresses a desktop may be at.
type Policy struct {
	// Denied are the networks that hold no desktop: the cluster's pods and Services.
	Denied []netip.Prefix
	// Loopback lets a desktop be on this machine: for a test.
	Loopback bool
}

// Allows says whether a desktop may be at a: a unicast address that is not this machine, not
// link-local (a cloud's metadata service is there) and not Denied.
func (p Policy) Allows(a netip.Addr) bool {
	a = a.Unmap()
	if a.IsLoopback() {
		return p.Loopback
	}
	if !a.IsValid() || a.Zone() != "" || a.IsUnspecified() || a.IsMulticast() || a.IsLinkLocalUnicast() ||
		a == netip.AddrFrom4([4]byte{255, 255, 255, 255}) || a.Is4() && a.As4()[0] == 0 {
		return false
	}
	// An IPv6 address that carries an IPv4 one (NAT64, 6to4) would reach it unchecked.
	for _, carrier := range carriers {
		if carrier.Contains(a) {
			return false
		}
	}
	for _, d := range p.Denied {
		if d.Contains(a) {
			return false
		}
	}
	return true
}

var carriers = []netip.Prefix{netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("::/96")}

// ParsePolicy reads a comma list of the networks to deny.
func ParsePolicy(list string) (Policy, error) {
	var p Policy
	for item := range strings.SplitSeq(list, ",") {
		if item = strings.TrimSpace(item); item == "" {
			continue
		}
		prefix, err := netip.ParsePrefix(item)
		if err != nil {
			return Policy{}, fmt.Errorf("%q is no network: %w", item, err)
		}
		p.Denied = append(p.Denied, prefix.Masked())
	}
	return p, nil
}

// Resolver looks a name up: net.DefaultResolver.
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// dialEach bounds the connect to one of a name's addresses.
const dialEach = 5 * time.Second

// dial connects to host's first address that answers and that p allows. Every address is checked
// after the lookup and dialled as it is, so a name that changes its answer reaches nothing else.
func dial(ctx context.Context, res Resolver, p Policy, host string, port int) (*net.TCPConn, error) {
	var addrs []netip.Addr
	if a, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{a}
	} else {
		var err error
		if addrs, err = res.LookupNetIP(ctx, "ip", host); err != nil || len(addrs) == 0 {
			return nil, refuse(ReasonUnknownHost)
		}
	}
	reason := ReasonAddress
	for _, a := range addrs {
		if !p.Allows(a) {
			continue
		}
		d := net.Dialer{Timeout: dialEach}
		conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(a.Unmap().String(), strconv.Itoa(port)))
		if err == nil {
			return conn.(*net.TCPConn), nil
		}
		switch {
		case errors.Is(err, syscall.ECONNREFUSED):
			reason = ReasonRefused
		case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
			reason = ReasonUnreachable
		default:
			reason = ReasonNoAnswer
		}
	}
	return nil, refuse(reason)
}
