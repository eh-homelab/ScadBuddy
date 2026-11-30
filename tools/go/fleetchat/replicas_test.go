package fleetchat

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// replicas is n NewHandler servers over one store and one bus, as the fleet's pods
// share core's tables and its change stream (#8714).
type replicas struct {
	ctx     context.Context
	servers []*httptest.Server
	subs    []*subscriptions
}

func newReplicas(t *testing.T, n int) *replicas {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	store, bus := newFakeStore(), newFakeBus()
	r := &replicas{ctx: ctx}
	for range n {
		h, subs := newHandler(ctx, NewService(store, bus, DefaultConfig()), "fleetchat-test", "0")
		select {
		case <-bus.subscribed:
		case <-time.After(5 * time.Second):
			t.Fatal("a replica never subscribed to the bus")
		}
		ts := httptest.NewServer(h)
		t.Cleanup(ts.Close)
		r.servers = append(r.servers, ts)
		r.subs = append(r.subs, subs)
	}
	return r
}

// roundRobin sends each request to the next replica in turn, as a load balancer with
// no affinity does.
type roundRobin struct {
	mu    sync.Mutex
	next  int
	hosts []string
	seen  map[string]int
}

func (r *replicas) roundRobin() *roundRobin {
	rr := &roundRobin{seen: map[string]int{}}
	for _, ts := range r.servers {
		u, _ := url.Parse(ts.URL)
		rr.hosts = append(rr.hosts, u.Host)
	}
	return rr
}

func (rr *roundRobin) RoundTrip(req *http.Request) (*http.Response, error) {
	rr.mu.Lock()
	host := rr.hosts[rr.next%len(rr.hosts)]
	rr.next++
	rr.seen[host]++
	rr.mu.Unlock()
	req = req.Clone(req.Context())
	req.URL.Host = host
	req.Host = host
	return http.DefaultTransport.RoundTrip(req)
}

func (rr *roundRobin) replicasHit() int {
	rr.mu.Lock()
	defer rr.mu.Unlock()
	return len(rr.seen)
}

func (r *replicas) connect(t *testing.T, rt http.RoundTripper, protocol string, updated chan<- string) *mcp.ClientSession {
	t.Helper()
	var opts *mcp.ClientOptions
	if updated != nil {
		opts = &mcp.ClientOptions{ResourceUpdatedHandler: func(_ context.Context, req *mcp.ResourceUpdatedNotificationRequest) {
			updated <- req.Params.URI
		}}
	}
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "0"}, opts)
	cs, err := client.Connect(r.ctx, &mcp.StreamableClientTransport{
		Endpoint:   r.servers[0].URL,
		HTTPClient: &http.Client{Transport: rt},
	}, &mcp.ClientSessionOptions{ProtocolVersion: protocol})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs
}

func callText(t *testing.T, ctx context.Context, cs *mcp.ClientSession, name string, args map[string]any) string {
	t.Helper()
	res, err := cs.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	if res.IsError {
		t.Fatalf("%s(%v) failed: %s", name, args, resultText(res))
	}
	return resultText(res)
}

// TestHandlerAnyReplica: one client's calls spread over three replicas with no
// affinity, and each one works; no replica answers "session not found".
func TestHandlerAnyReplica(t *testing.T) {
	for _, pv := range protocols {
		t.Run(pv, func(t *testing.T) {
			r := newReplicas(t, 3)
			rr := r.roundRobin()
			cs := r.connect(t, rr, pv, nil)
			callText(t, r.ctx, cs, "fleet_join", map[string]any{"session_id": sidA, "channel": "ops"})
			callText(t, r.ctx, cs, "fleet_join", map[string]any{"session_id": sidB, "channel": "ops"})
			callText(t, r.ctx, cs, "fleet_send", map[string]any{"session_id": sidA, "channel": "ops", "text": "hello ops"})
			if in := callText(t, r.ctx, cs, "fleet_inbox", map[string]any{"session_id": sidB}); !strings.Contains(in, "hello ops") {
				t.Fatalf("inbox through another replica: %q", in)
			}
			if got := rr.replicasHit(); got != 3 {
				t.Fatalf("the calls reached %d replicas; want 3", got)
			}
		})
	}
}

// TestHandlerKeepsNoSession: the handler sets no Mcp-Session-Id, a request that
// carries an old one is served, and GET is 405 (no stream to hold on one replica).
func TestHandlerKeepsNoSession(t *testing.T) {
	r := newReplicas(t, 1)
	post := func(session string) *http.Response {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, r.servers[0].URL,
			strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if session != "" {
			req.Header.Set("Mcp-Session-Id", session)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		return resp
	}
	for _, session := range []string{"", "a-session-another-pod-made"} {
		resp := post(session)
		if resp.StatusCode != http.StatusOK {
			t.Errorf("initialize with session %q: HTTP %d", session, resp.StatusCode)
		}
		if got := resp.Header.Get("Mcp-Session-Id"); got != "" {
			t.Errorf("the handler set Mcp-Session-Id %q", got)
		}
	}
	req, _ := http.NewRequest(http.MethodGet, r.servers[0].URL, nil)
	req.Header.Set("Accept", "text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET: HTTP %d; want 405", resp.StatusCode)
	}
}

// TestHandlerListenAcrossReplicas: a 2026-07-28 client's subscriptions/listen stream
// is held by one replica; a send through another replica still notifies it, because
// every replica follows the bus.
func TestHandlerListenAcrossReplicas(t *testing.T) {
	r := newReplicas(t, 3)
	updated := make(chan string, 16)
	watcher := r.connect(t, http.DefaultTransport, listenProtocol, updated) // always replica 0
	uri := inboxURI(sidB)
	if err := watcher.Subscribe(r.ctx, &mcp.SubscribeParams{URI: uri}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return r.subs[0].has(uri) })

	// The sender talks to replica 2 only.
	host, _ := url.Parse(r.servers[2].URL)
	sender := r.connect(t, &roundRobin{hosts: []string{host.Host}, seen: map[string]int{}}, listenProtocol, nil)
	callText(t, r.ctx, sender, "fleet_agents", map[string]any{"session_id": sidB}) // B exists
	callText(t, r.ctx, sender, "fleet_send", map[string]any{"session_id": sidA, "agent": "1b2c3d4e", "text": "hi"})
	select {
	case got := <-updated:
		if got != uri {
			t.Fatalf("update for %s; want %s", got, uri)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no update reached the listen stream on another replica")
	}
}

// TestHandlerRefusesLegacySubscribe: under a legacy protocol a resources/subscribe
// would end with its own POST and never notify, so it is refused, not kept.
func TestHandlerRefusesLegacySubscribe(t *testing.T) {
	r := newReplicas(t, 1)
	cs := r.connect(t, http.DefaultTransport, "2025-11-25", nil)
	err := cs.Subscribe(r.ctx, &mcp.SubscribeParams{URI: inboxURI(sidA)})
	if err == nil || !strings.Contains(err.Error(), "stateless") {
		t.Fatalf("legacy Subscribe: %v; want the stateless refusal", err)
	}
	if got := r.subs[0].uris(); len(got) != 0 {
		t.Fatalf("a refused subscription was kept: %v", got)
	}
}
