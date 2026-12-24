// Command fleet is ScadBuddy's agent fleet chat server: fleetchat's MCP server over
// sbfleet's Store and Bus, served at /mcp, with the session registry's view at /api/sessions
// (#7991), the rotations at /api/rotations, a person's continue at /api/continue (#8693), a
// person's read of the channels at /api/channels and /api/messages (#9465),
// and /healthz (spec
// 2026-11-25-agent-fleet-messaging-design §6.5, §6.6), and, with a webhook secret, the
// GitHub App's webhook receiver at /github/webhook (#8014).
//
// With a `fleet-rotator` proof it is another process instead: the GitHub secret worker (#8194,
// ghrotate), which serves /healthz alone and holds the App's key. The two never share a process,
// since anything on the LAN may call the chat server. Its settings are in README.md.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghrotate"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghsecrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghwebhook"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
	"go.opentelemetry.io/otel/metric"
)

const (
	serverName = "scadbuddy-fleet"
	// On SIGTERM the server drains for shutdownGrace, then ends the requests still open
	// (an MCP subscriptions/listen stream never ends by itself) and stops by shutdownTimeout.
	shutdownGrace   = 5 * time.Second
	shutdownTimeout = 10 * time.Second
)

type config struct {
	Listen         string
	CoreURL        string
	TokenFile      string
	BootstrapFile  string
	CredentialFile string
	MaxText        int
	PageSize       int
	MaxPageSize    int
	// The secret worker's proof: with one of these the process is that worker (worker).
	RotatorTokenFile      string
	RotatorCredentialFile string
	// The "ScadBuddy Fleet" GitHub App (#8012, #8014): the key is the secret worker's, the
	// webhook secret the chat server's.
	GitHubAppID             int64
	GitHubInstallationID    int64
	GitHubAppKeyFile        string
	GitHubWebhookSecretFile string
	GitHubAPIURL            string
}

// worker is whether the process is the GitHub secret worker, not the chat server.
func (c config) worker() bool { return c.RotatorTokenFile != "" || c.RotatorCredentialFile != "" }

func main() {
	os.Exit(realMain(os.Args[1:], os.Getenv, os.Stderr))
}

func realMain(args []string, getenv func(string) string, stderr io.Writer) int {
	cfg, err := parseConfigTo(args, getenv, stderr)
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if err != nil {
		fmt.Fprintf(stderr, "fleet: %v\n", err)
		return 2
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	tel, err := telemetry.Start(telemetry.Options{ServiceName: serverName})
	if err != nil {
		// A bad OTEL_* variable turns telemetry off, as a collector outage does, and never
		// stops the server.
		slog.Error("telemetry is off", "reason", err.Error())
		tel = &telemetry.Telemetry{}
	}
	// The JSON on stderr stays, for kubectl logs; with logs on, each record also goes over
	// OTLP, and a record logged inside a request carries its trace_id and span_id. The log
	// package's lines (net/http's) go to stderr only.
	tel.SetDefaultLogger(slog.NewJSONHandler(os.Stderr, nil), serverName, nil)
	defer func() {
		flush, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		tel.Shutdown(flush)
	}()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, cfg, tel); err != nil {
		slog.Error("fleet stopped", "err", err.Error())
		return 1
	}
	return 0
}

// setting is one flag and its environment fallback.
type setting struct {
	flag, env, usage string
	parse            func(string) error
	def              string
}

func parseConfig(args []string, getenv func(string) string) (config, error) {
	return parseConfigTo(args, getenv, io.Discard)
}

// parseConfigTo reads the flags, then FLEETCHAT_* for each flag not given, then the
// defaults. A bad value is an error, wherever it came from. --help is flag.ErrHelp,
// with the usage written to out.
func parseConfigTo(args []string, getenv func(string) string, out io.Writer) (config, error) {
	var c config
	str := func(p *string) func(string) error {
		return func(v string) error { *p = v; return nil }
	}
	num := func(p *int) func(string) error {
		return func(v string) error {
			n, err := strconv.Atoi(strings.TrimSpace(v))
			if err != nil {
				return errors.New("not a whole number")
			}
			*p = n
			return nil
		}
	}
	id := func(p *int64) func(string) error {
		return func(v string) error {
			if strings.TrimSpace(v) == "" {
				*p = 0
				return nil
			}
			n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			if err != nil || n <= 0 {
				return errors.New("not a GitHub id (a whole number more than 0)")
			}
			*p = n
			return nil
		}
	}
	settings := []setting{
		{"listen", "FLEETCHAT_LISTEN", "the address to serve /mcp and /healthz on", str(&c.Listen), ":8080"},
		{"core-url", "FLEETCHAT_CORE_URL", "core's URL, such as http://scadbuddy-core:8080 (required)", str(&c.CoreURL), ""},
		{"service-token-file", "FLEETCHAT_SERVICE_TOKEN_FILE", "a projected ServiceAccount token (audience scadbuddy) to exchange for the fleet credential", str(&c.TokenFile), ""},
		{"service-bootstrap-file", "FLEETCHAT_SERVICE_BOOTSTRAP_FILE", "a bootstrap secret to exchange for the fleet credential", str(&c.BootstrapFile), ""},
		{"credential-file", "FLEETCHAT_CREDENTIAL_FILE", "a fixed fleet credential, read at every request and never renewed (tests, local runs)", str(&c.CredentialFile), ""},
		{"rotator-token-file", "FLEETCHAT_ROTATOR_TOKEN_FILE", "run the GitHub secret worker, not the chat server: a projected ServiceAccount token (audience scadbuddy) to exchange for the fleet-rotator credential", str(&c.RotatorTokenFile), ""},
		{"rotator-credential-file", "FLEETCHAT_ROTATOR_CREDENTIAL_FILE", "run the GitHub secret worker with a fixed fleet-rotator credential, never renewed (tests, local runs)", str(&c.RotatorCredentialFile), ""},
		{"max-text", "FLEETCHAT_MAX_TEXT", "the largest message text, in bytes", num(&c.MaxText), "5242880"},
		{"page-size", "FLEETCHAT_PAGE_SIZE", "the inbox page when a call gives no limit", num(&c.PageSize), "50"},
		{"max-page-size", "FLEETCHAT_MAX_PAGE_SIZE", "the largest inbox page", num(&c.MaxPageSize), "200"},
		{"github-app-id", "FLEETCHAT_GITHUB_APP_ID", "the GitHub App's id (with -github-app-key-file)", id(&c.GitHubAppID), ""},
		{"github-installation-id", "FLEETCHAT_GITHUB_INSTALLATION_ID", "the GitHub App's installation id (with -github-app-key-file)", id(&c.GitHubInstallationID), ""},
		{"github-app-key-file", "FLEETCHAT_GITHUB_APP_KEY_FILE", "the GitHub App's private key (PEM), read at start (the secret worker only)", str(&c.GitHubAppKeyFile), ""},
		{"github-webhook-secret-file", "FLEETCHAT_GITHUB_WEBHOOK_SECRET_FILE", "the GitHub App's webhook secret, read at start; unset leaves /github/webhook unserved", str(&c.GitHubWebhookSecretFile), ""},
		{"github-api-url", "FLEETCHAT_GITHUB_API_URL", "GitHub's REST API (the secret worker; another one is for tests)", str(&c.GitHubAPIURL), ghsecrets.DefaultBaseURL},
	}
	fs := flag.NewFlagSet("fleet", flag.ContinueOnError)
	fs.SetOutput(out)
	version := fs.Bool("version", false, "print the version and exit")
	for _, s := range settings {
		fs.Func(s.flag, fmt.Sprintf("%s (env %s, default %q)", s.usage, s.env, s.def), s.parse)
	}
	if err := fs.Parse(args); err != nil {
		return c, err
	}
	if *version {
		fmt.Fprintln(out, buildVersion())
		return c, flag.ErrHelp
	}
	if fs.NArg() > 0 {
		return c, fmt.Errorf("fleet takes no arguments, got %q", fs.Args())
	}
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	for _, s := range settings {
		if given[s.flag] {
			continue
		}
		if v := getenv(s.env); v != "" {
			if err := s.parse(v); err != nil {
				return c, fmt.Errorf("%s: %w", s.env, err)
			}
		} else if err := s.parse(s.def); err != nil {
			return c, err
		}
	}
	return c, c.check()
}

func (c config) check() error {
	if c.CoreURL == "" {
		return errors.New("the core URL is required (-core-url or FLEETCHAT_CORE_URL)")
	}
	if u, err := url.Parse(c.CoreURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("the core URL must be an http or https URL with a host")
	}
	proofs := 0
	for _, f := range []string{c.TokenFile, c.BootstrapFile, c.CredentialFile} {
		if f != "" {
			proofs++
		}
	}
	if c.worker() {
		return c.checkWorker(proofs)
	}
	if proofs != 1 {
		return errors.New("give exactly one of -service-token-file, -service-bootstrap-file and -credential-file (or FLEETCHAT_SERVICE_TOKEN_FILE, FLEETCHAT_SERVICE_BOOTSTRAP_FILE, FLEETCHAT_CREDENTIAL_FILE)")
	}
	if c.GitHubAppKeyFile != "" || c.GitHubAppID != 0 || c.GitHubInstallationID != 0 {
		return errors.New("the GitHub App's key, id and installation id are the secret worker's: give them with -rotator-token-file, never to the chat server")
	}
	if c.MaxText <= 0 || c.PageSize <= 0 || c.MaxPageSize <= 0 {
		return errors.New("max text, page size and max page size must be more than 0")
	}
	if c.PageSize > c.MaxPageSize {
		return fmt.Errorf("the page size (%d) is more than the max page size (%d)", c.PageSize, c.MaxPageSize)
	}
	return nil
}

// checkWorker is check for the GitHub secret worker: its own proof and the App, and nothing of the
// chat server's (proofs counts those).
func (c config) checkWorker(proofs int) error {
	if c.RotatorTokenFile != "" && c.RotatorCredentialFile != "" {
		return errors.New("give one of -rotator-token-file and -rotator-credential-file")
	}
	if proofs > 0 || c.GitHubWebhookSecretFile != "" {
		return errors.New("the secret worker takes no chat server credential and no webhook secret: run the chat server as another process")
	}
	if c.GitHubAppKeyFile == "" || c.GitHubAppID == 0 || c.GitHubInstallationID == 0 {
		return errors.New("the secret worker needs the GitHub App's key file, id and installation id")
	}
	if u, err := url.Parse(c.GitHubAPIURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New("the GitHub API URL must be an http or https URL with a host")
	}
	return nil
}

// buildVersion is the module's version from the build info, or "dev".
func buildVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok && info.Main.Version != "" && info.Main.Version != "(devel)" {
		return info.Main.Version
	}
	return "dev"
}

// credential is the process's credential (`fleet`, or the secret worker's `fleet-rotator`) and,
// for an exchanged one, the function told of a credential core refused. A proof is exchanged at
// core (sbfleet.Exchange); a fixed credential file is read at every call.
func credential(c config, wrap func(http.RoundTripper) http.RoundTripper) (func() (string, error), []sbfleet.Option) {
	var e *sbfleet.Exchange
	switch {
	case c.RotatorTokenFile != "":
		e = sbfleet.NewExchange(c.CoreURL, c.RotatorTokenFile, sbfleet.ProofKubernetes).As(sbfleet.RotatorCaller)
	case c.RotatorCredentialFile != "":
		return credentialFile(c.RotatorCredentialFile), []sbfleet.Option{sbfleet.WrapTransport(wrap)}
	case c.TokenFile != "":
		e = sbfleet.NewExchange(c.CoreURL, c.TokenFile, sbfleet.ProofKubernetes)
	case c.BootstrapFile != "":
		e = sbfleet.NewExchange(c.CoreURL, c.BootstrapFile, sbfleet.ProofBootstrap)
	default:
		return credentialFile(c.CredentialFile), []sbfleet.Option{sbfleet.WrapTransport(wrap)}
	}
	e.WrapTransport(wrap)
	return e.Token, []sbfleet.Option{sbfleet.OnUnauthorized(e.Invalidate), sbfleet.WrapTransport(wrap)}
}

// credentialFile reads the file at every call: the credential may be rotated.
func credentialFile(path string) func() (string, error) {
	return func() (string, error) {
		data, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		token := strings.TrimSpace(string(data))
		if token == "" {
			return "", fmt.Errorf("the credential file %s is empty", path)
		}
		return token, nil
	}
}

// secretFile reads a secret file at start. An error names the path only, never the content.
func secretFile(what, path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read the %s file: %w", what, err)
	}
	data = []byte(strings.TrimSpace(string(data)))
	if len(data) == 0 {
		return nil, fmt.Errorf("the %s file %s is empty", what, path)
	}
	return data, nil
}

// githubWebhook is the receiver at /github/webhook, or nil when no webhook secret file is set.
// installation is told of what the App lost or gained.
func githubWebhook(c config, meter metric.MeterProvider, installation func(context.Context, ghwebhook.Installation) error) (http.Handler, error) {
	if c.GitHubWebhookSecretFile == "" {
		return nil, nil
	}
	secret, err := secretFile("GitHub webhook secret", c.GitHubWebhookSecretFile)
	if err != nil {
		return nil, err
	}
	return ghwebhook.New(secret, ghwebhook.Options{Meter: meter, Installation: installation})
}

// githubWriter is the GitHub secret writer over the App's key.
func githubWriter(c config, wrap func(http.RoundTripper) http.RoundTripper) (*ghsecrets.Writer, error) {
	data, err := secretFile("GitHub App key", c.GitHubAppKeyFile)
	if err != nil {
		return nil, err
	}
	key, err := ghsecrets.ParsePrivateKey(data)
	if err != nil {
		return nil, err
	}
	return ghsecrets.New(ghsecrets.Config{AppID: c.GitHubAppID, InstallationID: c.GitHubInstallationID, PrivateKey: key,
		BaseURL: c.GitHubAPIURL, WrapTransport: wrap})
}

// newMux serves /mcp, /api/sessions, /api/rotations, /api/continue, /api/channels,
// /api/messages and /healthz, and /github/webhook when webhook is not nil. The /api routes have /mcp's auth, which is none
// (README, "Binary"), so they show only what is safe on the LAN: no secret, token or email.
// /api/continue takes a target and an optional seen_since, never text; core writes the text.
func newMux(ctx context.Context, svc *fleetchat.Service, webhook http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/mcp", fleetchat.NewHandler(ctx, svc, serverName, buildVersion()))
	mux.Handle("/api/sessions", fleetchat.NewSessionsHandler(svc))
	mux.Handle("/api/rotations", fleetchat.NewRotationsHandler(svc))
	mux.Handle("/api/continue", fleetchat.NewContinueHandler(svc))
	mux.Handle("/api/channels", fleetchat.NewChannelsHandler(svc))
	mux.Handle("/api/messages", fleetchat.NewChannelMessagesHandler(svc))
	if webhook != nil {
		mux.Handle("/github/webhook", webhook)
	}
	mux.HandleFunc("GET /healthz", healthz)
	return mux
}

func run(ctx context.Context, c config, tel *telemetry.Telemetry) error {
	core, err := url.Parse(c.CoreURL)
	if err != nil {
		return err
	}
	token, opts := credential(c, func(base http.RoundTripper) http.RoundTripper {
		return tel.Transport(base, core.Hostname())
	})
	if c.worker() {
		return runWorker(ctx, c, tel, token, opts)
	}
	svc := fleetchat.NewService(sbfleet.NewStore(c.CoreURL, token, opts...), sbfleet.NewBus(c.CoreURL, token, opts...), fleetchat.Config{
		MaxText: c.MaxText, PageSize: c.PageSize, MaxPageSize: c.MaxPageSize,
	})
	registry := sbfleet.NewRegistry(c.CoreURL, token, opts...)
	svc.WithRegistry(sbfleet.ChatRegistry(registry)).WithRotations(sbfleet.ChatRotations(registry)).
		WithContinue(sbfleet.ChatContinue(registry)).WithSummaries(sbfleet.ChatSummaries(registry)).
		WithChatReader(sbfleet.ChatReader(registry))
	webhook, err := githubWebhook(c, tel.Meter(), func(ctx context.Context, i ghwebhook.Installation) error {
		return registry.Installation(ctx, i.Owner, i.Repos, i.Lost)
	})
	if err != nil {
		return err
	}
	slog.Info("github app", "webhook", webhook != nil)
	listener, err := net.Listen("tcp", c.Listen)
	if err != nil {
		return err
	}
	slog.Info("fleet listens", "address", listener.Addr().String(), "version", buildVersion())
	handler := untrustedTrace(tel.Server(newMux(ctx, svc, webhook), "/healthz"), "/github/webhook")
	return serve(ctx, listener, handler, shutdownGrace, shutdownTimeout)
}

// runWorker runs the GitHub secret worker (ghrotate) until ctx ends. It serves /healthz and
// nothing else, so nothing outside the process can ask it for a credential.
func runWorker(ctx context.Context, c config, tel *telemetry.Telemetry, token func() (string, error), opts []sbfleet.Option) error {
	api, err := url.Parse(c.GitHubAPIURL)
	if err != nil {
		return err
	}
	// A CLIENT span for each request to GitHub; the writer strips the trace context the
	// span's transport adds, so GitHub gets no traceparent.
	writer, err := githubWriter(c, func(base http.RoundTripper) http.RoundTripper {
		return tel.Transport(base, api.Hostname())
	})
	if err != nil {
		return err
	}
	id := rand.Text()
	worker, err := ghrotate.New(sbfleet.NewTargets(c.CoreURL, token, id, opts...), writer, ghrotate.Options{Meter: tel.Meter()})
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", c.Listen)
	if err != nil {
		return err
	}
	slog.Info("github secret worker runs", "address", listener.Addr().String(), "version", buildVersion(),
		"worker", id, "app_id", c.GitHubAppID, "installation_id", c.GitHubInstallationID)
	done := make(chan struct{})
	go func() { defer close(done); worker.Run(ctx) }()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", healthz)
	err = serve(ctx, listener, mux, shutdownGrace, shutdownTimeout)
	if ctx.Err() != nil {
		<-done
	}
	return err
}

func healthz(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok\n") }

// traceHeaders are the trace context and baggage headers a request can carry.
var traceHeaders = []string{"Traceparent", "Tracestate", "Baggage"}

// untrustedTrace drops the trace headers of a request to one of paths before next reads
// them, so its server span starts a new trace. A GitHub delivery comes from outside:
// its traceparent must not join or steer one of ours.
func untrustedTrace(next http.Handler, paths ...string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, p := range paths {
			if r.URL.Path == p {
				for _, k := range traceHeaders {
					r.Header.Del(k)
				}
				break
			}
		}
		next.ServeHTTP(w, r)
	})
}

// serve serves handler on listener until ctx ends. Then it stops taking requests and lets
// the open ones finish for grace (a tool call in flight completes), ends the contexts of
// those still open (the MCP subscriptions/listen streams), and stops by timeout, closing
// what is left.
func serve(ctx context.Context, listener net.Listener, handler http.Handler, grace, timeout time.Duration) error {
	requests, endRequests := context.WithCancel(context.Background())
	defer endRequests()
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return requests },
	}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	stop, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	drain, cancelDrain := context.WithTimeout(stop, grace)
	err := server.Shutdown(drain)
	cancelDrain()
	if err == nil {
		return nil
	}
	endRequests()
	if err := server.Shutdown(stop); err != nil {
		_ = server.Close()
		return err
	}
	return nil
}
