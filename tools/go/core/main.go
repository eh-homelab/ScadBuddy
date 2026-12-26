// Command scadbuddy-core is ScadBuddy's API in Go (#7667). It answers the areas it has and
// gives every other request, unchanged, to the Python API.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel/metric"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/interceptor"
	"go.temporal.io/sdk/worker"
	"go.temporal.io/sdk/workflow"

	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry/pgxtrace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/access"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/agentreads"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/agentstart"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/approvals"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/audit"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobs"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/camerafootage"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/cameralive"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/camerarelay"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/changes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/customers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/edits"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/entityhistory"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/escalations"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/events"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fetchgrants"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/filamentpresets"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/find"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/forget"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/front"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/gate"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/history"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/activities"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoicefiles"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceproposal"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/labelprint"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/librarysearch"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/mcprelay"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/notify"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/observability"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/ordercosts"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/packages"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/pending"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/pendingtasks"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/platedocs"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/plugins"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/pricebook"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printbatch"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printerrefill"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printgroups"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/printrecordings"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/publish"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/questions"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/rackusage"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/realtime"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/receiving"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/scan"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/secrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/sessions"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/settingscatalogue"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/spooloffers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/stores"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/sweeps"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/tagreads"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/tasks"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/temporalx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/transcripts"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/turns"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/usecost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/workspace"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// poolMax is this process's share of the database's connections (backend
	// tests/test_pg_pools.py counts the rest).
	poolMax         = 4
	shutdownTimeout = 20 * time.Second
	// serviceName is the resource's service.name (OTEL_SERVICE_NAME overrides it).
	serviceName = "scadbuddy-core"
)

var (
	// dialWait is how long a forward waits for the Python API to listen: at a pod's start,
	// core is up some 25 s before Python is.
	dialWait = 30 * time.Second
	// untraced are the paths the API never traces either (core/tracing.py EXCLUDED_URLS).
	untraced = []string{"/healthz", "/metrics", "/telemetry/v1/traces"}
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "areas" {
		// The names SCADBUDDY_CORE_AREAS accepts, one per line, for a check of a pinned image
		// (#10434): nothing else goes to stdout.
		for _, name := range areaNames() {
			fmt.Println(name)
		}
		return
	}
	if len(os.Args) > 1 {
		fmt.Println("scadbuddy-core takes no arguments; its settings are in tools/go/core/README.md")
		return
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	tel, err := telemetry.Start(telemetry.Options{ServiceName: serviceName, DropParentlessClients: true})
	if err != nil {
		// Core is the API pod's front: a bad OTEL_* variable turns telemetry off, as a
		// collector outage does, and never takes the API down.
		slog.Error("telemetry is off", "reason", err.Error())
		tel = &telemetry.Telemetry{}
	}
	// The JSON on stderr stays, for kubectl logs; with logs on, each record also goes over
	// OTLP, and a record logged inside a request carries its trace_id and span_id. The log
	// package's lines (net/http's and the forward's) go to stderr only.
	tel.SetDefaultLogger(slog.NewJSONHandler(os.Stderr, nil), serviceName, nil)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.LookupEnv, tel); err != nil {
		slog.Error("scadbuddy-core stopped", "error", err.Error())
		flush, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		tel.Shutdown(flush)
		cancel()
		os.Exit(1)
	}
}

// run serves until ctx ends, over the process's environment, os.LookupEnv's shape: the
// blobs area tells a variable set to "" from one not set, as Python's settings do. tel is
// the process's telemetry, nil for none; serve flushes it.
func run(ctx context.Context, lookupEnv func(string) (string, bool), tel *telemetry.Telemetry) error {
	env := func(name string) string {
		v, _ := lookupEnv(name)
		return v
	}
	// Set but empty stops the start, as in Python; newRouter reads empty as unset.
	if _, set := lookupEnv("SCADBUDDY_AUTH_MODE"); set {
		if _, err := auth.ParseMode(env("SCADBUDDY_AUTH_MODE"), true); err != nil {
			return fmt.Errorf("SCADBUDDY_AUTH_MODE: %w", err)
		}
	}
	// A value Python refuses at its start stops core's too, not each request later.
	if err := assistantcost.CheckEnv(lookupEnv); err != nil {
		return err
	}
	if err := devices.CheckEnv(lookupEnv); err != nil {
		return err
	}
	retention, err := devices.RetentionFromEnv(lookupEnv)
	if err != nil {
		return err
	}
	// The price book's settings with no row (#9301): a bad value refuses the start, as
	// Python's Settings refuses it.
	spoolCostMethod := env("SCADBUDDY_PRICE_BOOK_SPOOL_COST")
	if err := costing.ValidateMethod(spoolCostMethod); err != nil {
		return fmt.Errorf("SCADBUDDY_PRICE_BOOK_SPOOL_COST: %w", err)
	}
	priceBookAutoUpdate, err := pricebook.ParseAutoUpdate(env("SCADBUDDY_PRICE_BOOK_AUTO_UPDATE"))
	if err != nil {
		return fmt.Errorf("SCADBUDDY_PRICE_BOOK_AUTO_UPDATE: %w", err)
	}
	trusted, err := front.ParseNetworks(env("SCADBUDDY_CORE_TRUSTED_PROXIES"))
	if err != nil {
		return fmt.Errorf("SCADBUDDY_CORE_TRUSTED_PROXIES: %w", err)
	}
	upstream, err := newUpstream(env("SCADBUDDY_CORE_UPSTREAM"), trusted, tel)
	if err != nil {
		return err
	}
	// The inventory's writes are activities on Temporal (#6949 K1): the area inventory runs
	// the worker, so it needs Temporal's address; inventory:read alone asks Temporal about a
	// stale operation when the address is given. The filament presets' writes and an unknown
	// tray's resolve run on Temporal too (#7204, #8489), and so does the making of a plate
	// document that is not kept (#6275), but their areas do not need the
	// address: without it the reads serve and each write answers 503 writes_not_configured
	// (plan ruling P22).
	areas := env("SCADBUDDY_CORE_AREAS")
	libraryAreas := namesArea(areas, filamentpresets.Area) || namesArea(areas, unknowntrays.Area) ||
		namesArea(areas, platedocs.Area)
	// The device calls' retention (#8251) is a Temporal activity: with the area devices and
	// Temporal's address, core runs the devices worker and keeps its Schedule.
	devicesArea := namesArea(areas, devices.Area)
	// The clearing of expired tmux sends' texts (#9527) is a Temporal activity too: with the
	// area fleet-logins and Temporal's address, core runs the fleet worker (as it does with the
	// area fleet or fleet-files) and keeps its Schedule.
	fleetLoginsArea := namesArea(areas, secrets.FleetLoginsArea)
	// A person's continue (#9633) is a Temporal workflow per target on the fleet worker.
	fleetArea := namesArea(areas, "fleet")
	// The retention of fleet uploads (#9617) is a Temporal activity on the fleet worker: with
	// the area fleet-files and Temporal's address, core keeps its Schedule.
	fleetFilesArea := namesArea(areas, fleet.FilesArea)
	// An invoice's proposal (#8774) runs the intake worker's text read through the library
	// run's workflow: without Temporal's address it answers 503 proposal_not_configured.
	invoiceProposalsArea := namesArea(areas, invoiceproposal.Area)
	// An invoice file's upload (#9283) records the file with the inventory's activity
	// inventory.InvoiceSetFile: without Temporal's address its routes are not served, and the
	// page uploads through the API's multipart route.
	invoiceFileUploadsArea := namesArea(areas, invoicefiles.UploadsArea)
	// The print recordings' playlists (#7329) sign their segments through a standalone
	// activity on the recorders' camera queue, sealed under SCADBUDDY_CAMERA_PRESIGN_KEY:
	// without Temporal's address or that key they answer 503.
	printRecordingsArea := namesArea(areas, printrecordings.Area)
	// The label printers' conditions (#9037) are polled from CUPS by a Temporal workflow on
	// core's label-printing queue: with the area label-printing and Temporal's address, core
	// runs that worker and starts the watch.
	labelPrintingArea := namesArea(areas, labelprint.Area)
	// The auto-refill switch (#9452) starts Python's LanCommand workflow on the bambuddy
	// queue: without Temporal's address it answers 503 writes_not_configured.
	printerRefillArea := namesArea(areas, printerrefill.Area)
	var presignKey []byte
	if secret := env("SCADBUDDY_CAMERA_PRESIGN_KEY"); secret != "" {
		key, err := printrecordings.PresignKey(secret)
		if err != nil {
			return fmt.Errorf("SCADBUDDY_CAMERA_PRESIGN_KEY: %w", err)
		}
		presignKey = key
	}
	var temporal *temporalx.Config
	if namesArea(areas, "inventory") ||
		(namesArea(areas, "inventory:read") || libraryAreas || devicesArea || fleetLoginsArea || fleetArea || fleetFilesArea ||
			invoiceProposalsArea || invoiceFileUploadsArea || printRecordingsArea || labelPrintingArea || printerRefillArea) &&
			env("SCADBUDDY_TEMPORAL_ADDRESS") != "" {
		c, err := temporalx.FromEnv(env)
		if err != nil {
			return err
		}
		temporal = &c
	}
	dsn := env("SCADBUDDY_DATABASE_URL")
	if dsn == "" {
		return errors.New("SCADBUDDY_DATABASE_URL is required")
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		// pgx's parse errors can quote the DSN: say which variable, not what it holds.
		return errors.New("SCADBUDDY_DATABASE_URL is not a Postgres URL")
	}
	configurePool(config)
	if tel.Tracer() != nil || tel.Meter() != nil {
		config.ConnConfig.Tracer = pgxtrace.New(tel.Tracer(), tel.Meter())
	}
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := pgxtrace.ObservePool(tel.Meter(), pool, serviceName); err != nil {
		return err
	}
	// The AMS units' humidity and temperature gauges (#9261), read at each collection.
	if err := printrecordings.ObserveAMS(tel.Meter(), pool); err != nil {
		return err
	}
	// Each machine's recorded shells that run now (#11495).
	if err := fleet.ObserveShells(tel.Meter(), pool); err != nil {
		return err
	}
	if err := fleet.ObserveSnippets(tel.Meter(), pool); err != nil {
		return err
	}
	// Each machine's ended sessions by what core holds of them (#9617).
	if err := fleet.ObserveUploads(tel.Meter(), pool); err != nil {
		return err
	}

	keys, err := seal.LoadKeys(env)
	if err != nil {
		return err
	}
	callers := callerPackages
	var temporalClient client.Client
	if temporal != nil {
		if temporalClient, err = temporalx.Client(*temporal, tel.Tracer(), tel.Meter()); err != nil {
			return err
		}
		defer temporalClient.Close()
		callers = maps.Clone(callerPackages)
		callers[inventory.Caller] = inventory.AreasWith(temporalx.Checker{Client: temporalClient, Kinds: activities.Names()})
	}
	libraryRuns := libraryAreas && temporal != nil
	var options []routerOption
	var libraryStarter libraryrun.Starter
	if libraryRuns {
		libraryStarter = libraryrun.TemporalStarter{
			Client: temporalClient, Queue: temporal.FilamentPresetsQueue, LibraryQueue: temporal.LibraryQueue,
		}
		options = append(options, withLibraryRuns(libraryStarter))
	}
	// What the event rules match (#11553). Without Temporal nothing new is matched, and the
	// routes serve what was.
	rules := []eventrules.Rule{spooloffers.Rule()}
	var spoolOffers *eventrules.Offers
	if namesArea(areas, unknowntrays.Area) && temporal != nil {
		if spoolOffers, err = eventrules.NewOffers(pool, tel.Meter(), rules...); err != nil {
			return err
		}
		options = append(options, withSpoolOffers(spoolOffers))
	}
	invoiceTexts := invoiceProposalsArea && temporal != nil
	if invoiceTexts {
		// The same workflow on core's worker, its one activity on the intake worker's queue.
		options = append(options, withInvoiceTexts(libraryrun.TemporalStarter{
			Client: temporalClient, Queue: temporal.FilamentPresetsQueue, LibraryQueue: temporal.CustomerFilesQueue,
		}))
	}
	if invoiceFileUploadsArea && temporal != nil {
		options = append(options, withInvoiceFileWrites(invoicefiles.TemporalWrites{
			Client: temporalClient, Queue: temporal.InventoryQueue,
		}))
	}
	// A print's timelapse (#7331) runs core's workflow PrintTimelapse on the library-run
	// worker, its attach step on the API's library queue.
	// A printer's camera still (#9925) is core's activity camera_still_keep on the same worker.
	timelapses := printRecordingsArea && temporal != nil && presignKey != nil
	var cameraSigner *printrecordings.CameraSigner
	if timelapses {
		cameraSigner = &printrecordings.CameraSigner{
			Client: temporalClient, Queue: temporal.CameraQueue, Key: presignKey,
			WorkflowQueue: temporal.FilamentPresetsQueue, LibraryQueue: temporal.LibraryQueue,
		}
		options = append(options, withFootage(cameraSigner))
	}
	if printerRefillArea && temporal != nil {
		options = append(options, withLanCommands(printerrefill.TemporalLanCommands{Client: temporalClient, Queue: temporal.BambuddyQueue}))
	}
	if fleetArea && temporal != nil {
		options = append(options, withFleetContinues(fleet.TemporalContinues{Client: temporalClient, Queue: temporal.FleetQueue}))
	}
	// The event stream's one LISTEN connection, which both listeners' streams share.
	hub := bus.NewHub(pool, tel.Meter())
	stream := &streams{hub: hub, env: env}
	options = append(options, withStreams(stream))
	// One process's live terminals (#11247), which the main port's and the CRUD port's routers
	// serve, and its relay to core's other pods.
	terminals, relay, relayListen, err := liveTerminals(pool, keys, env, fleetLoginsArea)
	if err != nil {
		return err
	}
	options = append(options, withTerminals(terminals))
	go func() {
		// A stream never ends by itself: end them all first, so the servers can drain. The
		// servers' drain does not wait for a live terminal's WebSocket: each ends now with
		// restarting, and the flush below waits for their ends' records.
		<-ctx.Done()
		terminals.Stop()
		hub.Close()
	}()
	if cameraSigner != nil {
		// A task that opens with a camera block asks for the printer's still (#9925).
		go printrecordings.WatchTaskStills(ctx, hub, pool, cameraSigner)
	}
	fleetRoutes, err := fleetProxy(env(fleetProxyVariable), tel)
	if err != nil {
		return err
	}
	// The CRUD port serves no page, so only the main router forwards the Fleet page's routes.
	router, err := newRouter(pool, upstream, keys, areas, env("SCADBUDDY_AUTH_MODE"), callers, tel.Meter(), lookupEnv, tel,
		append(slices.Clip(options), withFleetProxy(fleetRoutes))...)
	if err != nil {
		return err
	}
	// Listen whether or not a stream is served: each CRUD answer's cursor is the last event
	// the hub heard (crud.Router.Cursor), and a hub that never listens hears none.
	hub.Start(5 * time.Second)
	address := or(env("SCADBUDDY_CORE_LISTEN"), ":8080")
	servers := map[string]http.Handler{address: tel.Server(router, untraced...)}
	// The CRUD port, which pods that may reach nothing else are admitted to (crud/listener.py).
	if crudAddress := env("SCADBUDDY_CORE_CRUD_LISTEN"); crudAddress != "" {
		if crudAddress == address {
			return errors.New("SCADBUDDY_CORE_CRUD_LISTEN is the main address; the CRUD port needs its own")
		}
		// What Go does not answer goes to Python's own CRUD listener, never to the full API, so
		// Python's path filter still stands behind Go's.
		crudUpstream, err := newUpstream(env("SCADBUDDY_CORE_CRUD_UPSTREAM"), trusted, tel)
		if err != nil {
			return fmt.Errorf("SCADBUDDY_CORE_CRUD_UPSTREAM: %w", err)
		}
		crudRouter, err := newRouter(pool, crudUpstream, keys, areas, env("SCADBUDDY_AUTH_MODE"), callers, tel.Meter(), lookupEnv, tel, options...)
		if err != nil {
			return err
		}
		servers[crudAddress] = tel.Server(front.CRUDOnly(crudRouter), untraced...)
	}
	var tlsFor map[string]secured
	if relay != nil {
		if _, taken := servers[relayListen]; taken {
			return errors.New(relayListenVariable + " is the main or the CRUD address; the relay needs its own")
		}
		// The relay listener serves only the relay's own routes, never a router's, over mutual TLS.
		servers[relayListen] = tel.Server(relay.Handler(), untraced...)
		tlsFor = map[string]secured{relayListen: {config: relay.ServerTLS(), errorLog: relay.ErrorLog()}}
	}
	// The history subscriber (#6949): every replica runs it, and one at a time applies.
	go history.Run(ctx, pool, history.Options{})
	// The print conditions pass (#9261): every replica runs it, and a row one holds the
	// others skip.
	go printrecordings.RunConditions(ctx, pool, printrecordings.ConditionsOptions{})
	// The delete of the label printers' stale conditions (#11374): without the area
	// label-printing or Temporal too, when no poll deletes them.
	go labelprint.RunDropStale(ctx, pool, labelprint.Every)
	if libraryStarter != nil {
		// The price book subscriber (#9301): it runs the import through the library run's
		// workflow, so it needs Temporal and that worker. Every replica that runs the
		// library run's worker runs it, and one at a time applies.
		go pricebook.Run(ctx, pool, libraryStarter, pricebook.Options{AutoUpdate: priceBookAutoUpdate})
	}
	if spoolOffers != nil {
		// The event rules' subscriber (#11553): it signals the rules' workflows, which the
		// event-rules worker below runs. Every replica runs both, and one at a time applies.
		go eventrules.Run(ctx, pool, eventrules.Temporal{Client: temporalClient, Queue: temporal.EventRulesQueue},
			rules, eventrules.Options{})
	}
	health := func(ctx context.Context) error {
		_, err := temporalClient.CheckHealth(ctx, &client.CheckHealthRequest{})
		return err
	}
	stopWorkers := []func(context.Context){}
	if namesArea(areas, "inventory") {
		acts := activities.New(pool, or(env("SCADBUDDY_ORDERS_CURRENCY"), "USD"))
		acts.DefaultCostPerKg = env("SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG")
		acts.SpoolCostMethod = spoolCostMethod
		if err := costing.ValidateDefaultCost(acts.DefaultCostPerKg); err != nil {
			return fmt.Errorf("SCADBUDDY_FILAMENT_DEFAULT_COST_PER_KG: %w", err)
		}
		record := activities.Record(pool, tel.Meter())
		// The kinds' cached tracking and life_basis come from the code's catalog, which a
		// deploy can change (#8731). Refresh them beside the HTTP servers: a failure is
		// logged, and core serves on.
		go refreshKinds(ctx, func(ctx context.Context) (int, error) {
			return store.RefreshDerived(ctx, pool, acts.Kinds.Cat)
		})
		stopWorkers = append(stopWorkers, startWorker(ctx, "inventory", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.InventoryQueue, worker.Options{
				Interceptors: []interceptor.WorkerInterceptor{record},
			})
			activities.Register(w, acts)
			return w
		}))
	}
	if libraryRuns || invoiceTexts || timelapses {
		// The workflow of each preset write, each unknown tray's resolve (plan ruling P21, #8489 U2)
		// and each invoice's text read (#8774). Its one activity runs on the Python library queue,
		// which the API process serves, except the text read's, which runs on the intake worker's
		// customer-files queue. A batch print's Queue all (#9479) runs here too: the API starts it,
		// and its activities run on the same library queue. So does a print's timelapse (#7331).
		blobEnv := lookupEnv
		if blobEnv == nil {
			blobEnv = os.LookupEnv
		}
		stopWorkers = append(stopWorkers, startWorker(ctx, "library-run", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.FilamentPresetsQueue, worker.Options{})
			w.RegisterWorkflowWithOptions(libraryrun.Workflow, workflow.RegisterOptions{Name: libraryrun.WorkflowName})
			printbatch.Register(w)
			if timelapses {
				blobs := blobstore.New(pool, keys, blobEnv, tel)
				printrecordings.RegisterTimelapse(w, &printrecordings.TimelapseActivities{
					Pool: pool, Blobs: blobs, Client: temporalClient,
					CameraQueue: temporal.CameraQueue, Key: presignKey,
				})
				printrecordings.RegisterStill(w, &printrecordings.StillActivities{
					Pool: pool, Blobs: blobs, Client: temporalClient,
					CameraQueue: temporal.CameraQueue, Key: presignKey,
				})
			}
			return w
		}))
	}
	if spoolOffers != nil {
		slog.Info("the event rules run", "rules", len(rules), "queue", temporal.EventRulesQueue)
		stopWorkers = append(stopWorkers, startWorker(ctx, "event-rules", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.EventRulesQueue, worker.Options{})
			eventrules.Register(w, spoolOffers)
			return w
		}))
	}
	if devicesArea && temporal != nil {
		sweep := &devices.CallRetention{Pool: pool, Keep: retention}
		slog.Info("the device calls' retention runs", "retention", retention.String(), "queue", temporal.DevicesQueue)
		stopWorkers = append(stopWorkers, startWorker(ctx, "devices", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.DevicesQueue, worker.Options{})
			devices.RegisterRetention(w, sweep)
			return w
		}))
		// The Schedule's keeper ends with ctx; the drain waits for it, so it never calls
		// Temporal after the deferred temporalClient.Close.
		scheduled := make(chan struct{})
		go func() {
			defer close(scheduled)
			devices.KeepRetentionSchedule(ctx, temporalClient, temporal.DevicesQueue, 30*time.Second)
		}()
		stopWorkers = append(stopWorkers, func(drain context.Context) {
			select {
			case <-scheduled:
			case <-drain.Done():
			}
		})
	} else if devicesArea {
		slog.Warn("SCADBUDDY_TEMPORAL_ADDRESS is unset: the device calls' retention does not run, " +
			"so their uploads stay held")
	}
	if labelPrintingArea && temporal != nil {
		watched := labelprint.New(pool, tel)
		slog.Info("the label printers' conditions are polled", "every", labelprint.Every.String(),
			"queue", temporal.LabelPrintingQueue)
		stopWorkers = append(stopWorkers, startWorker(ctx, "label-printing", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.LabelPrintingQueue, worker.Options{})
			labelprint.RegisterWatch(w, watched)
			return w
		}))
		// As the devices Schedule's keeper: the drain waits for it.
		started := make(chan struct{})
		go func() {
			defer close(started)
			labelprint.KeepWatch(ctx, temporalClient, temporal.LabelPrintingQueue, 30*time.Second)
		}()
		stopWorkers = append(stopWorkers, func(drain context.Context) {
			select {
			case <-started:
			case <-drain.Done():
			}
		})
	} else if labelPrintingArea {
		slog.Warn("SCADBUDDY_TEMPORAL_ADDRESS is unset: the label printers' conditions are not polled, " +
			"so Needs you lists none")
	}
	// The fleet worker registers every workflow of the queue whichever fleet area is named,
	// so a workflow task never lands on a replica that lacks its type.
	if (fleetLoginsArea || fleetArea || fleetFilesArea) && temporal != nil {
		expiry := &fleet.TextExpiry{Pool: pool}
		continues := &fleet.Continues{Pool: pool}
		retention := &fleet.Retention{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel), Meter: tel.Meter()}
		searchIndex := &fleet.SearchIndex{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel)}
		stopWorkers = append(stopWorkers, startWorker(ctx, "fleet", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.FleetQueue, worker.Options{})
			fleet.RegisterTextExpiry(w, expiry)
			fleet.RegisterContinue(w, continues)
			fleet.RegisterRetention(w, retention)
			fleet.RegisterSearchIndex(w, searchIndex)
			return w
		}))
	}
	if fleetFilesArea && temporal != nil {
		slog.Info("the fleet uploads' retention runs on a Schedule",
			"every", fleet.RetentionEvery.String(), "queue", temporal.FleetQueue)
		// As the devices Schedule's keeper: the drain waits for it.
		scheduled := make(chan struct{})
		go func() {
			defer close(scheduled)
			var schedules sync.WaitGroup
			schedules.Go(func() {
				fleet.KeepRetentionSchedule(ctx, temporalClient, temporal.FleetQueue, 30*time.Second)
			})
			schedules.Go(func() {
				fleet.KeepSearchIndexSchedule(ctx, temporalClient, temporal.FleetQueue, 30*time.Second)
			})
			schedules.Wait()
		}()
		stopWorkers = append(stopWorkers, func(drain context.Context) {
			select {
			case <-scheduled:
			case <-drain.Done():
			}
		})
	} else if fleetFilesArea {
		slog.Warn("SCADBUDDY_TEMPORAL_ADDRESS is unset: the fleet uploads' retention does not run, " +
			"so the fleet's transcripts and session files are never deleted, and no transcript is indexed for search")
	}
	// The camera footage's retention (#7333): core decides what goes, and the recorders, which
	// alone hold the camera bucket's keys, delete it through sealed activities on their camera
	// queue. With the area print-recordings, Temporal's address and the presign secret, core runs
	// the camera-footage worker and keeps its two Schedules.
	if printRecordingsArea && temporal != nil && presignKey != nil {
		footageKey, err := camerafootage.FootageKey(env("SCADBUDDY_CAMERA_PRESIGN_KEY"))
		if err != nil {
			return fmt.Errorf("SCADBUDDY_CAMERA_PRESIGN_KEY: %w", err)
		}
		sweep := &camerafootage.Sweep{Pool: pool, Meter: tel.Meter(), Recorder: &camerafootage.CameraRecorder{
			Client: temporalClient, Queue: temporal.CameraQueue, Key: footageKey,
		}}
		slog.Info("the camera footage's retention runs on Schedules", "queue", temporal.CameraFootageQueue)
		stopWorkers = append(stopWorkers, startWorker(ctx, "camera-footage", health, func() worker.Worker {
			w := worker.New(temporalClient, temporal.CameraFootageQueue, worker.Options{})
			camerafootage.Register(w, sweep)
			return w
		}))
		// As the devices Schedule's keeper: the drain waits for it.
		scheduled := make(chan struct{})
		go func() {
			defer close(scheduled)
			camerafootage.KeepSchedules(ctx, temporalClient, temporal.CameraFootageQueue, 30*time.Second)
		}()
		stopWorkers = append(stopWorkers, func(drain context.Context) {
			select {
			case <-scheduled:
			case <-drain.Done():
			}
		})
	} else if printRecordingsArea {
		slog.Warn("no Temporal address or SCADBUDDY_CAMERA_PRESIGN_KEY: the camera footage's retention " +
			"does not run, so no footage is deleted")
	}
	if fleetLoginsArea && temporal != nil {
		slog.Info("the expired tmux sends' texts are cleared on a Schedule",
			"every", fleet.TextExpiryEvery.String(), "queue", temporal.FleetQueue)
		// As the devices Schedule's keeper: the drain waits for it.
		scheduled := make(chan struct{})
		go func() {
			defer close(scheduled)
			fleet.KeepTextExpirySchedule(ctx, temporalClient, temporal.FleetQueue, 30*time.Second)
		}()
		stopWorkers = append(stopWorkers, func(drain context.Context) {
			select {
			case <-scheduled:
			case <-drain.Done():
			}
		})
	} else if fleetLoginsArea {
		slog.Warn("SCADBUDDY_TEMPORAL_ADDRESS is unset: an expired tmux send's text is cleared only " +
			"at a spawn or send, a list, a fleetd rescan poll or a Fleet page read")
	}
	if fleetArea && temporal == nil {
		slog.Warn("SCADBUDDY_TEMPORAL_ADDRESS is unset: a person's continue answers 503")
	}
	return serve(ctx, servers, tlsFor, func(drain context.Context) {
		// serve also ends when a server fails while ctx is live: stop the terminals here too.
		terminals.Stop()
		if err := terminals.Wait(drain); err != nil {
			slog.Warn("a live terminal's end was not recorded before the shutdown's deadline", "error", err.Error())
		}
		for _, stop := range stopWorkers {
			stop(drain)
		}
		tel.Shutdown(drain)
	})
}

// configurePool sets what every connection of core's pool runs with. JIT is off: core's
// queries are short reads and writes, and Postgres compiles a query by its estimated cost,
// not its size. The library search's estimate is far above jit_above_cost, so each search
// spent most of its time compiling (#11571), and a compile does not stop for a cancelled
// request: it held one of the poolMax connections until it was done.
func configurePool(config *pgxpool.Config) {
	config.MaxConns = poolMax
	config.MaxConnIdleTime = time.Minute
	config.ConnConfig.ConnectTimeout = 5 * time.Second
	config.ConnConfig.RuntimeParams["application_name"] = "scadbuddy-core"
	config.ConnConfig.RuntimeParams["jit"] = "off"
}

// namesArea says whether the comma-separated areas name area.
func namesArea(areas, area string) bool {
	for name := range strings.SplitSeq(areas, ",") {
		if strings.TrimSpace(name) == area {
			return true
		}
	}
	return false
}

// refreshTries is how many times refreshKinds runs the refresh before it gives up.
const refreshTries = 5

// refreshRetry is how long refreshKinds waits after the first failed try. Each next wait
// is twice the one before.
var refreshRetry = time.Second

// refreshKinds runs refresh, the start-time refresh of the kinds' cached tracking and
// life_basis (#8731), and tries again after a failure, at most refreshTries times (#8743).
// A failure at start can be transient: a pool that is not ready yet, or a deadlock victim of
// a concurrent write. Each line names the tries and the time since the first try, so a slow
// or failed refresh shows in the log. A try that succeeds is logged even when ctx ended
// just after it, since the refresh committed. When ctx ends (core stops) after a failed try
// or during a wait, it stops and logs nothing: a cancelled try is no failure of the refresh.
func refreshKinds(ctx context.Context, refresh func(context.Context) (int, error)) {
	start := time.Now()
	wait := refreshRetry
	for try := 1; ; try++ {
		changed, err := refresh(ctx)
		elapsed := time.Since(start).String()
		if err == nil {
			slog.Info("the kinds' tracking and life_basis are refreshed",
				"changed", changed, "tries", try, "elapsed", elapsed)
			return
		}
		if ctx.Err() != nil {
			return
		}
		if try == refreshTries {
			slog.Error("the kinds' tracking and life_basis were not refreshed",
				"error", err.Error(), "tries", try, "elapsed", elapsed)
			return
		}
		slog.Warn("the kinds' tracking and life_basis refresh failed; it runs again",
			"error", err.Error(), "try", try, "wait", wait.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait *= 2
	}
}

// workerRetry is how long the worker waits before it asks Temporal again.
var workerRetry = 5 * time.Second

// startWorker starts the named Temporal worker beside the HTTP servers. A Temporal out of reach
// does not stop core, which is the API pod's front. Until health (Temporal's CheckHealth)
// answers, the worker waits workerRetry and asks again. Then it builds a worker and starts it.
// The SDK keeps a worker's first Start result (sync.OnceValue), so a worker whose Start
// failed is never started again: it is stopped, so it lets go of what Start took, and the
// next try builds a new one. That Stop sends the SDK's ShutdownWorker call, so each failed
// try can add up to the client's RPC timeout and the SDK's warning that the call failed. A
// worker that starts after ctx ends is stopped at once. The function it gives stops the
// started worker, and waits for it at most until drain ends. A worker already handed on when
// stop is called is always stopped, even when drain has already ended (#8256, #8571).
func startWorker(ctx context.Context, name string, health func(context.Context) error, build func() worker.Worker) (stop func(drain context.Context)) {
	started := make(chan worker.Worker, 1)
	go func() {
		for {
			ask, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := health(ask)
			cancel()
			if err == nil {
				w := build()
				if err = w.Start(); err == nil {
					if ctx.Err() != nil {
						w.Stop()
						started <- nil
						return
					}
					started <- w
					slog.Info("the " + name + " worker polls Temporal")
					return
				}
				w.Stop()
			}
			if ctx.Err() == nil {
				slog.Warn("the "+name+" worker could not start", "error", err.Error())
			}
			select {
			case <-ctx.Done():
				started <- nil
				return
			case <-time.After(workerRetry):
			}
		}
	}()
	return func(drain context.Context) {
		// A worker already started is taken first: with drain already ended, a select on both
		// could pick drain and leave the worker running.
		var w worker.Worker
		select {
		case w = <-started:
		default:
			select {
			case w = <-started:
			case <-drain.Done():
				return
			}
		}
		if w == nil {
			return
		}
		stopped := make(chan struct{})
		go func() {
			w.Stop()
			close(stopped)
		}()
		select {
		case <-stopped:
		case <-drain.Done():
			slog.Warn("the " + name + " worker did not stop before the drain ended")
		}
	}
}

func or(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

const (
	// relayListenVariable is the address core's relay to its other pods listens on; the
	// ingress must not route it.
	relayListenVariable = "SCADBUDDY_CORE_RELAY_LISTEN"
	// relayAddrVariable is the host:port core's other pods reach this pod's relay by.
	relayAddrVariable = "SCADBUDDY_CORE_RELAY_ADDR"
)

// liveTerminals are the process's live terminals and, when it serves them (served: the area
// fleet-logins) with SCADBUDDY_CORE_RELAY_LISTEN and SCADBUDDY_CORE_RELAY_ADDR both set, its relay
// and the relay's listen address. With neither, the terminals are one pod's (a terminal whose
// control socket is on another pod closes with relay-off, and one whose stream reaches another
// pod with machine-offline); one without the other, or a relay without the KEK it signs with,
// stops the start.
func liveTerminals(pool *pgxpool.Pool, keys *seal.Keys, env func(string) string, served bool) (*fleet.Terminals, *fleet.PodRelay, string, error) {
	terminals := fleet.NewTerminals(pool, nil, origins.FromEnv(pool, env))
	listen, addr := env(relayListenVariable), env(relayAddrVariable)
	switch {
	case !served || listen == "" && addr == "":
		return terminals, nil, "", nil
	case listen == "" || addr == "":
		return nil, nil, "", errors.New(relayListenVariable + " and " + relayAddrVariable + " are set together, or neither")
	case keys == nil:
		return nil, nil, "", errors.New("the terminal relay signs with the KEK: " + relayListenVariable + " needs " + seal.Variable)
	}
	if host, port, err := net.SplitHostPort(addr); err != nil || host == "" || port == "" {
		return nil, nil, "", errors.New(relayAddrVariable + ": the relay's address is host:port")
	}
	relay, err := fleet.NewPodRelay(keys, addr, terminals)
	if err != nil {
		return nil, nil, "", err
	}
	terminals.Relay = relay
	return terminals, relay, listen, nil
}

// secured is a listener's TLS and its server's error log.
type secured struct {
	config   *tls.Config
	errorLog *log.Logger
}

// serve serves each address's handler, over TLS where tlsFor names the address, until ctx ends
// or one server fails. Then it drains the servers and flushes the telemetry, both within
// shutdownTimeout.
func serve(ctx context.Context, handlers map[string]http.Handler, tlsFor map[string]secured,
	flush func(context.Context)) error {
	// Every address is bound before any is served, so a failed bind leaves nothing running.
	listeners := map[net.Listener]http.Handler{}
	errorLogs := map[net.Listener]*log.Logger{}
	for address, handler := range handlers {
		listener, err := net.Listen("tcp", address)
		if err != nil {
			for l := range listeners {
				l.Close()
			}
			return err
		}
		if secure, ok := tlsFor[address]; ok {
			listener = tls.NewListener(listener, secure.config)
			errorLogs[listener] = secure.errorLog
		}
		listeners[listener] = handler
	}
	failed := make(chan error, len(listeners))
	var servers []*http.Server
	for listener, handler := range listeners {
		server := &http.Server{Handler: handler, ReadHeaderTimeout: 30 * time.Second, ErrorLog: errorLogs[listener]}
		servers = append(servers, server)
		slog.Info("scadbuddy-core listens", "address", listener.Addr().String())
		go func() { failed <- server.Serve(listener) }()
	}
	var err error
	select {
	case err = <-failed:
	case <-ctx.Done():
	}
	drain, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	for _, server := range servers {
		err = errors.Join(err, ignoreClosed(server.Shutdown(drain)))
	}
	flush(drain)
	return ignoreClosed(err)
}

func ignoreClosed(err error) error {
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// areaRoutes is a package's routes by area name, over the pool, with the KEKs (nil without
// SCADBUDDY_SECRET_KEY_FILE).
type areaRoutes func(pool *pgxpool.Pool, keys *seal.Keys) map[string][]crud.Route

// areaPackages are the packages whose areas the switch below does not name. Area notify's
// routes are not among them: its waiting read asks for stills through the router's Temporal
// (#10852), so newRouter adds them itself.
var areaPackages = []areaRoutes{
	access.Areas, agentreads.Areas, agentstart.Areas, approvals.Areas, audit.Areas, blobs.Areas,
	edits.Areas, escalations.Areas, forget.Areas, gate.Areas, mcprelay.Areas,
	ordercosts.Areas, packages.Areas, pending.Areas, pendingtasks.Areas, plugins.Areas, publish.Areas,
	questions.Areas, secrets.Areas, sessions.Areas, stores.Areas, sweeps.Areas, tasks.Areas,
	transcripts.Areas, workspace.Areas,
	assistantcost.Areas, fetchgrants.Areas,
}

// callerPackages are the packages whose areas are mounted for a caller of their own (the
// key), not for the agent.
var callerPackages = map[string]areaRoutes{
	inventory.Caller:   inventory.Areas,
	camerarelay.Caller: camerarelay.Areas,
}

// publicAreas is a package's public routes by area name, over the pool, with the KEKs.
// newRouter serves each behind the one person-auth gate (internal/auth); an area may have
// CRUD routes, public routes or both.
type publicAreas func(pool *pgxpool.Pool, keys *seal.Keys) map[string][]auth.Public

// publicPackages are the packages with public areas.
// Area unknown-trays is not among them: its resolve needs the router's Temporal, so newRouter
// adds its routes itself. Nor is area devices: its task answers go to Python (next).
// Area print-recordings is not among them either: its playlists sign through the router's
// Temporal (#7329), so newRouter adds its routes itself, as it does area printer-refill's,
// whose switch starts LanCommand on the router's Temporal (#9452).
var publicPackages = []publicAreas{scan.PublicAreas, findAreas, customers.PublicAreas, printgroups.PublicAreas, rackusage.PublicAreas, librarysearch.PublicAreas, usecost.PublicAreas, settingscatalogue.PublicAreas, cameralive.PublicAreas, entityhistory.PublicAreas, observability.PublicAreas}

// findAreas is area find (#9505): the finder over the pool, with area scan's decode of a
// stored photo (package find cannot import scan, which imports devices, which imports find).
func findAreas(pool *pgxpool.Pool, keys *seal.Keys) map[string][]auth.Public {
	photos := scan.New(pool, blobstore.New(pool, keys, os.LookupEnv, nil))
	defs := find.Store{Pool: pool}
	runner := find.Runner{Pool: pool, Defs: defs, Photo: photos.CodesIn}
	return map[string][]auth.Public{find.Area: append(runner.Public(), defs.Public()...)}
}

// namedAreas are the areas that newRouter's switch names in a case of their own.
var namedAreas = []string{
	"session-events:read", "session-events", "session-turns:read", "session-turns", "fleet",
	secrets.FleetLoginsArea, fleet.FilesArea, blobstore.Area, invoicefiles.Area, invoicefiles.UploadsArea, invoiceproposal.Area,
	tagreads.Area, filamentpresets.Area, labelprint.Area, packages.MirrorArea, "workspace", "changes", "ws",
	devices.Area, receiving.Area, unknowntrays.Area, unknowntrays.Read, platedocs.Area,
}

// areaNames are the names SCADBUDDY_CORE_AREAS accepts, sorted: namedAreas and the areas of
// the packages newRouter mounts with callerPackages. It builds the packages' routes over no
// pool and empty KEKs, so it opens no connection (TestAreaNamesNeedNoPool,
// TestEveryAreaNameStarts).
func areaNames() []string {
	names := slices.Clone(namedAreas)
	keys := &seal.Keys{}
	for _, p := range append(slices.Collect(maps.Values(callerPackages)), areaPackages...) {
		names = slices.AppendSeq(names, maps.Keys(p(nil, keys)))
	}
	for _, p := range publicPackages {
		names = slices.AppendSeq(names, maps.Keys(p(nil, keys)))
	}
	names = slices.AppendSeq(names, maps.Keys(notify.Areas(nil, keys)))
	names = slices.AppendSeq(names, maps.Keys(unknowntrays.Public(nil, keys, nil)))
	names = slices.AppendSeq(names, maps.Keys(printrecordings.Public(nil, keys, nil)))
	names = slices.AppendSeq(names, maps.Keys(printerrefill.Public(nil, keys, nil)))
	slices.Sort(names)
	return slices.Compact(names)
}

// mirrorBlobs is the blob store as area package-mirrors calls it (packages.Blobs): a
// publish to a key that names a blob is packages.ErrStale.
type mirrorBlobs struct{ *blobstore.Blobs }

func (m mirrorBlobs) PublishFile(ctx context.Context, key, name string, file io.ReadSeeker) error {
	err := m.Blobs.PublishFile(ctx, key, name, file)
	if errors.Is(err, blobstore.ErrStale) {
		return packages.ErrStale
	}
	return err
}

func (m mirrorBlobs) ReadFile(ctx context.Context, key, name string, max int64) ([]byte, bool, error) {
	data, found, err := m.Blobs.ReadFile(ctx, key, name, max)
	if errors.Is(err, blobstore.ErrTooLarge) {
		return nil, false, fmt.Errorf("%w: %w", packages.ErrTooLarge, err)
	}
	return data, found, err
}

// workspaceBlobs is the blob store as area workspace calls it (workspace.Store). Python
// names a store failure by its class in a write's refusal; the classes are its own.
type workspaceBlobs struct{ *blobstore.Blobs }

func (w workspaceBlobs) Put(ctx context.Context, kind, _ string, data []byte) (string, error) {
	key, err := w.Blobs.PutContent(ctx, kind, data)
	switch blobstore.Reason(err) {
	case "store_full":
		return "", storeClass{err, "StoreFullError"}
	case "store_busy":
		return "", storeClass{err, "StageLockBusyError"}
	}
	return key, err
}

func (w workspaceBlobs) Get(ctx context.Context, key string) (io.ReadCloser, bool, error) {
	return w.Blobs.Fetch(ctx, key)
}

// storeClass is a store failure with the name of Python's exception class for it.
type storeClass struct {
	error
	class string
}

func (e storeClass) Class() string { return e.class }
func (e storeClass) Unwrap() error { return e.error }

// sealed are the areas of newRouter's default case that seal or open with the KEK: without
// one they refuse to start. An area with a case of its own checks the KEK in its case
// (TestASealedAreaNeedsTheKEKAndTheOthersDoNot).
var sealed = map[string]bool{
	"credentials": true, "payload-keys": true, "keys": true, "notify": true, "transcripts": true,
	"remote-plugins": true,
}

// streams are what the event stream's areas (changes, ws) share: the process's one hub and
// the settings the socket reads.
type streams struct {
	hub *bus.Hub
	env func(string) string
}

// routerOptions are newRouter's optional parts: the event stream's areas' hub, the
// Temporal that the filament presets' writes, an unknown tray's resolve and an invoice's
// text read start on (none: they answer 503), and the Fleet page's forwarded routes
// (fleet_proxy.go).
type routerOptions struct {
	stream      *streams
	libraryRuns libraryrun.Starter
	// invoiceTexts starts an invoice's text read (#8774); none: the proposal answers 503.
	invoiceTexts libraryrun.Starter
	// invoiceFileWrites records an uploaded invoice file (#9283); none: the uploads' routes
	// are not served.
	invoiceFileWrites invoicefiles.Writes
	fleetProxy        []auth.Public
	// fleetContinues starts a person's continue (#9633); none: the route answers 503.
	fleetContinues fleet.ContinueStarter
	// footage signs camera segments (#7329); none: the playlists answer 503.
	footage printrecordings.Signer
	// lanCommands sends the auto-refill switch (#9452); none: the switch answers 503.
	lanCommands printerrefill.LanCommands
	// spoolOffers are the event rules' offers (#11553); none: the router reads them itself.
	spoolOffers *eventrules.Offers
	// jwksFetch replaces the front door's JWKS read (#9444), for a test.
	jwksFetch func(ctx context.Context, url string) ([]byte, error)
	// terminalNow replaces the live terminals' clock (#11247), for a test.
	terminalNow func() time.Time
	// terminals are the process's live terminals (#11247), shared by its routers, so a control
	// socket on one port and a browser on another meet; none: the router builds its own, on one
	// pod's relay.
	terminals *fleet.Terminals
	// desktopURLs and desktopTLS replace fleet.DesktopsVariable and fleet.DesktopsTLSVariable (#11898), for a test.
	desktopURLs, desktopTLS string
}

type routerOption func(*routerOptions)

func withStreams(s *streams) routerOption { return func(o *routerOptions) { o.stream = s } }

func withLibraryRuns(s libraryrun.Starter) routerOption {
	return func(o *routerOptions) { o.libraryRuns = s }
}

func withLanCommands(c printerrefill.LanCommands) routerOption {
	return func(o *routerOptions) { o.lanCommands = c }
}

func withFootage(s printrecordings.Signer) routerOption {
	return func(o *routerOptions) { o.footage = s }
}

func withInvoiceTexts(s libraryrun.Starter) routerOption {
	return func(o *routerOptions) { o.invoiceTexts = s }
}

func withInvoiceFileWrites(w invoicefiles.Writes) routerOption {
	return func(o *routerOptions) { o.invoiceFileWrites = w }
}

func withJWKSFetch(fetch func(ctx context.Context, url string) ([]byte, error)) routerOption {
	return func(o *routerOptions) { o.jwksFetch = fetch }
}

func withTerminalNow(now func() time.Time) routerOption {
	return func(o *routerOptions) { o.terminalNow = now }
}

func withDesktopURLs(urls, dir string) routerOption {
	return func(o *routerOptions) { o.desktopURLs, o.desktopTLS = urls, dir }
}

func withTerminals(t *fleet.Terminals) routerOption {
	return func(o *routerOptions) { o.terminals = t }
}

// envOf is lookupEnv as a getenv: "" for a variable that is unset, or for no lookupEnv.
func envOf(lookupEnv func(string) (string, bool)) func(string) string {
	return func(name string) string {
		if lookupEnv == nil {
			return ""
		}
		value, _ := lookupEnv(name)
		return value
	}
}

func withFleetContinues(s fleet.ContinueStarter) routerOption {
	return func(o *routerOptions) { o.fleetContinues = s }
}

func withSpoolOffers(s *eventrules.Offers) routerOption {
	return func(o *routerOptions) { o.spoolOffers = s }
}

func withFleetProxy(routes []auth.Public) routerOption {
	return func(o *routerOptions) { o.fleetProxy = routes }
}

// newRouter answers the named areas: <area> for all its routes here, <area>:read for its GETs.
// A named area's public routes stand in front of the CRUD router, behind the gate in
// SCADBUDDY_AUTH_MODE's mode; meter, when not nil, counts what enforce would refuse.
// lookupEnv is the process's environment, which the blobs area reads the store's settings from,
// and tel the process's telemetry (nil for none), which traces its store requests.
// stream is the process's event stream; without one, an area that needs it gets a hub of
// its own.
// The areas of areaPackages are the agent's; those of callers are their caller's. An area
// name that two callers' packages give stops the start; the agent's packages may share one
// (keys: secrets and fetchgrants).
func newRouter(pool *pgxpool.Pool, next http.Handler, keys *seal.Keys, areas, authMode string,
	callers map[string]areaRoutes, meter metric.MeterProvider,
	lookupEnv func(string) (string, bool), tel *telemetry.Telemetry, options ...routerOption) (http.Handler, error) {
	mode, err := auth.ParseMode(authMode, authMode != "")
	if err != nil {
		return nil, fmt.Errorf("SCADBUDDY_AUTH_MODE: %w", err)
	}
	// Pomerium's signed identity (#9444) is read from the stored settings; off by default.
	resolver := &auth.Resolver{Pool: pool, FrontDoor: auth.NewFrontDoor(pool)}
	var opts routerOptions
	for _, option := range options {
		option(&opts)
	}
	if opts.jwksFetch != nil {
		resolver.FrontDoor.Fetch = opts.jwksFetch
	}
	st := opts.stream
	streamOf := func() *streams {
		if st == nil {
			st = &streams{hub: bus.NewHub(pool, nil), env: os.Getenv}
		}
		return st
	}
	socket := false
	router := &crud.Router{
		Resolver: resolver,
		Tokens:   resolver,
		Enforce:  mode == auth.Enforce,
		Next:     next,
	}
	if opts.stream != nil {
		// Live, not Last: after the LISTEN connection comes back, a NOTIFY sent in the gap was
		// never heard here, so no answer carries a cursor until a fresh event is heard.
		router.Cursor = opts.stream.hub.Live
	}
	gate := auth.NewGate(resolver, mode, meter)
	public := http.NewServeMux()
	// overlapped holds the routes of area print-library-file: ServeMux refuses
	// /prints/{archive_id}/library-file beside /prints/recordings/{recording_id}, because
	// neither is more specific. publicFront asks it after public.
	overlapped := http.NewServeMux()
	served := false
	publics := map[string][]auth.Public{}
	for _, p := range publicPackages {
		for name, routes := range p(pool, keys) {
			publics[name] = append(publics[name], routes...)
		}
	}
	for name, routes := range unknowntrays.Public(pool, keys, opts.libraryRuns) {
		publics[name] = append(publics[name], routes...)
	}
	if opts.spoolOffers == nil {
		if opts.spoolOffers, err = eventrules.NewOffers(pool, nil, spooloffers.Rule()); err != nil {
			return nil, err
		}
	}
	for name, routes := range spooloffers.Public(pool, opts.spoolOffers) {
		publics[name] = append(publics[name], routes...)
	}
	for name, routes := range printrecordings.Public(pool, keys, opts.footage) {
		publics[name] = append(publics[name], routes...)
	}
	for name, routes := range printerrefill.Public(pool, keys, opts.lanCommands) {
		publics[name] = append(publics[name], routes...)
	}
	// mountPublic serves a named area's public routes behind the gate.
	mountPublic := func(name string) {
		mux := public
		if name == printgroups.LibraryFileArea {
			mux = overlapped
		}
		for _, p := range publics[name] {
			mux.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
			served = true
		}
	}
	log, turn := &events.Log{Pool: pool}, &turns.Turns{Pool: pool}
	more := map[string][]crud.Route{}
	callerOf := map[string]string{}
	add := func(caller string, p areaRoutes) error {
		for name, routes := range p(pool, keys) {
			if prev, twice := callerOf[name]; twice && prev != caller {
				return fmt.Errorf("two packages give the area %q", name)
			}
			more[name], callerOf[name] = append(more[name], routes...), caller
		}
		return nil
	}
	for _, p := range areaPackages {
		if err := add("agent", p); err != nil {
			return nil, err
		}
	}
	// Area notify's waiting read asks for a held task's camera still (#10852) through the
	// footage signer, when it can make stills.
	stills, _ := opts.footage.(notify.StillStarter)
	if err := add("agent", func(pool *pgxpool.Pool, keys *seal.Keys) map[string][]crud.Route {
		return notify.AreasWith(pool, keys, stills, opts.spoolOffers)
	}); err != nil {
		return nil, err
	}
	for caller, p := range callers {
		if err := add(caller, p); err != nil {
			return nil, err
		}
	}
	// Naming filament-presets twice mounts it once: a pattern given twice panics.
	presetsMounted := false
	// Naming plate-documents twice mounts it once.
	plateDocsMounted := false
	// Naming both `unknown-trays` and `unknown-trays:read` mounts the area once.
	unknownTraysMounted := false
	// Naming label-printing twice mounts it once.
	labelsMounted := false
	devicesNamed := false
	// Naming receive-scans twice mounts it once.
	receiveScansMounted := false
	// Naming fleet-files twice mounts it once.
	transcriptsMounted := false
	for name := range strings.SplitSeq(areas, ",") {
		name = strings.TrimSpace(name)
		_, routes := more[name]
		_, open := publics[name]
		// A sealed area's routes are in more only with the KEK. Without it, a name areaNames
		// lists goes on to the default case, which names the KEK; any other name is refused.
		sealedWithoutKEK := keys == nil && sealed[strings.TrimSuffix(name, ":read")] && slices.Contains(areaNames(), name)
		if name != "" && !slices.Contains(namedAreas, name) && !routes && !open && !sealedWithoutKEK {
			// A case below whose name namedAreas lacks is refused here too, so the switch
			// answers no name that areaNames does not list.
			return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which this build does not have", name)
		}
		switch name {
		case "":
		case "session-events:read":
			router.Add("agent", log.Reads()...)
		case "session-events":
			router.Add("agent", log.Reads()...)
			router.Add("agent", log.Writes()...)
		case "session-turns:read":
			router.Add("agent", turn.Reads()...)
		case "session-turns":
			router.Add("agent", turn.Reads()...)
			router.Add("agent", turn.Writes()...)
		case "fleet":
			router.Add(fleet.Caller, fleet.Routes(pool)...)
			router.Add(fleet.Caller, fleet.RegistryReads(pool)...)
			// fleetd's registry writes take its `fleet` access token too (#8041). Virtual
			// senders stay service-only: a machine's token never posts as `rotator` or
			// `github`.
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.RegistryWrites(pool)...)
			router.Add(fleet.VirtualCaller, fleet.VirtualRoutes(pool)...)
			// A person's continue from the fleet chat server (#8693): a target and seen_since,
			// never text; core writes the fixed text and allows each target once a minute. A
			// signed-in person's continue from the Fleet page may carry their own text; each
			// continue is recorded in Activity with who sent it.
			router.Add(fleet.Caller, fleet.ContinueTargetRoutes(pool, opts.fleetContinues)...)
			for _, p := range fleet.ContinuePublic(pool, opts.fleetContinues) {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
			// A session's summary (#8613): the session sets it through fleet chat, and the
			// person who owns the session edits or clears it. fleetd's caller has no route to it.
			router.Add(fleet.Caller, fleet.SummaryRoutes(pool)...)
			for _, p := range fleet.SummaryPublic(pool) {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case secrets.FleetLoginsArea:
			// The rotator's leases reveal a sealed login, and a person's fleet login is sealed
			// (#7984): the area needs the KEK. Its machine binding reads area fleet's tables.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, secrets.RotatorRoutes(pool, keys)...)
			// A machine's continue after its rotation (#7990): core posts the fixed text as
			// `rotator`, only to the rotation's own sessions on that machine.
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.ContinueRoutes(pool)...)
			// The fleet chat server reads the rotations (#8693): no secret column, service only.
			router.Add(fleet.Caller, secrets.RotationReads(pool)...)
			// The rotation targets (#8011): each rotator caller reads its own, the in-cluster worker
			// (a service credential with no machine, never a token) sets the GitHub ones, and the
			// chat server reads every one with no secret.
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, secrets.TargetReads(pool)...)
			router.Add(fleet.RotatorCaller, secrets.TargetWorkerRoutes(pool, keys)...)
			router.Add(fleet.Caller, secrets.FleetTargetRoutes(pool)...)
			// fleetd reads and acknowledges its machine's rescan (#9297).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.RescanRoutes(pool)...)
			// fleetd lists, claims and reports a person's tmux commands, and records the Remote
			// Control it typed after a rotation (#9413).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.TmuxRoutes(pool)...)
			// fleetd reports the Remote Control servers it keeps in a machine's folders (#11803).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.RemoteFolderRoutes(pool)...)
			// fleetd's control socket and each live terminal's stream (#11247); a person's browser
			// socket is among the person routes below.
			terms := opts.terminals
			if terms == nil {
				terms = fleet.NewTerminals(pool, nil, origins.FromEnv(pool, envOf(lookupEnv)))
			}
			// run shares one Terminals between its routers: the first one built gives it its
			// front door.
			if terms.FrontDoor == nil {
				terms.FrontDoor = resolver.FrontDoor
			}
			if opts.terminalNow != nil {
				terms.Now = opts.terminalNow
			}
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, terms.Routes()...)
			// A person forgets a machine (#8450): its row, its lease and its bound logins. A
			// person asks a machine for a rescan, and the Fleet page reads them (#9297). A person
			// spawns or sends to a machine's tmux session (#9413), or opens a live terminal on it
			// (#11247).
			personRoutes := append(secrets.FleetLoginRoutes(pool, keys), secrets.ForgetMachineRoutes(pool)...)
			personRoutes = append(personRoutes, secrets.TargetPublic(pool)...)
			// A person chooses a machine's login, or locks it against rotation (#11537, #11538).
			personRoutes = append(personRoutes, secrets.MachineLoginPublic(pool, keys)...)
			personRoutes = append(personRoutes, fleet.TmuxPublic(pool)...)
			personRoutes = append(personRoutes, fleet.RemoteFolderPublic(pool)...)
			personRoutes = append(personRoutes, terms.Public()...)
			// A person opens a recorded shell on a machine, and fleetd's recorder sends its
			// recording (#11495).
			shells := &fleet.Shells{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel), Meter: tel.Meter()}
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, shells.Routes()...)
			personRoutes = append(personRoutes, shells.Public()...)
			personRoutes = append(personRoutes, (&fleet.Snippets{Pool: pool, Meter: tel.Meter()}).Public()...)
			// A person's remote desktops, over the desktop service (#11898).
			desktops := &fleet.Desktops{Pool: pool, Terminals: terms}
			if opts.desktopURLs != "" {
				desktops.Reach(opts.desktopURLs, opts.desktopTLS)
			} else {
				desktops.Reach(envOf(lookupEnv)(fleet.DesktopsVariable), envOf(lookupEnv)(fleet.DesktopsTLSVariable))
			}
			personRoutes = append(personRoutes, desktops.Public()...)
			// The assistant asks for what the Fleet page does, and a person approves each (#9454, #11773, #11901).
			router.Add(fleet.AssistantCaller, (&fleet.AssistantActions{Pool: pool, Keys: keys, Shells: shells,
				Terminals: terms, Continues: opts.fleetContinues, Desktops: desktops}).Routes()...)
			for _, p := range append(personRoutes, fleet.RescanPublic(pool)...) {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case fleet.FilesArea:
			// fleetd's session files and their readers (#8612), over the blob store in
			// process, whose S3 secret is sealed under the KEK. The writes take the machine's
			// fleet token too, as the registry's do; the reads take a transcripts token.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			if transcriptsMounted {
				break
			}
			transcriptsMounted = true
			tr := &fleet.Files{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel), Keys: keys}
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, tr.Writes()...)
			// The sessions the uploads' retention swept, which fleetd does not send again (#9617).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.SweptRoutes(pool)...)
			// The sessions whose archive asks for their unsent files, and fleetd's answers (#11410).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.PushRoutes(pool)...)
			// How many of each session's files are only on the machine, as fleetd counts them (#11588).
			router.AddForToken(fleet.RotatorCaller, auth.FleetScope, fleet.UnsentRoutes(pool)...)
			// What the assistant's principals may read of the sessions (#11773).
			router.Add(fleet.AssistantCaller, tr.AssistantReads()...)
			for _, p := range tr.Public() {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case blobstore.Area:
			// A shared area (#7958): any caller whose scopes hold crud.blobs.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			router.AddShared(blobstore.Area, blobstore.Routes(pool, keys, lookupEnv, tel)...)
		case invoicefiles.Area:
			// The intake worker's read of an invoice's file (#8774), over the blob store in
			// process, whose S3 secret is sealed under the KEK. Its caller is intake, whose other
			// routes are Python's (api/crud_intake.py).
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			router.Add(invoicefiles.Caller, invoicefiles.Routes(pool, blobstore.New(pool, keys, lookupEnv, tel))...)
		case invoicefiles.UploadsArea:
			// An invoice file's presigned upload and its commit (#9283), over the blob store in
			// process, whose S3 secret is sealed under the KEK. Without Temporal the routes stay
			// Python's 404, and the page sends the file to the API's multipart route.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			if opts.invoiceFileWrites == nil {
				slog.Warn("area " + invoicefiles.UploadsArea + " needs SCADBUDDY_TEMPORAL_ADDRESS; its routes are not served")
				break
			}
			uploads := &invoicefiles.Uploads{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel), Writes: opts.invoiceFileWrites}
			for _, route := range uploads.Public() {
				public.Handle(route.Pattern, gate.Wrap(route.Route, route.Handler))
				served = true
			}
		case invoiceproposal.Area:
			// An invoice's proposal (#8774) reads the file's blob row through the blob store,
			// whose S3 secret is sealed under the KEK, and asks Python's colour route through
			// next. Python has no handler for it.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			p := &invoiceproposal.Proposer{
				Source:  invoiceproposal.StoreSource{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel)},
				Texts:   opts.invoiceTexts,
				Colours: invoiceproposal.UpstreamColours{Upstream: next},
			}
			for _, route := range p.Public() {
				public.Handle(route.Pattern, gate.Wrap(route.Route, route.Handler))
				served = true
			}
		case tagreads.Area:
			// The store's secret key is sealed: the dumps need the KEK, as area blobs does.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			reads := &tagreads.Reads{Pool: pool, Blobs: blobstore.New(pool, keys, lookupEnv, tel), Upstream: next,
				Devices: &devices.Store{Pool: pool}}
			for _, p := range reads.Public()[tagreads.Area] {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
			// The read history (#8271): a tag's reads, one read, its photo and its dump.
			for _, p := range reads.History() {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
			}
		case filamentpresets.Area:
			// Public routes that read documents from the blob store, whose S3 secret is
			// sealed under the KEK. publicPackages pass no lookupEnv or tel, so the case is
			// its own.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			if presetsMounted {
				break
			}
			presetsMounted = true
			store := filamentpresets.Store(blobstore.New(pool, keys, lookupEnv, tel))
			for _, p := range filamentpresets.Public(pool, store, opts.libraryRuns) {
				// no-store is set outside the gate, so its own 401 and 403 carry it too.
				public.Handle(p.Pattern, noStore(gate.Wrap(p.Route, p.Handler)))
				served = true
			}
		case platedocs.Area:
			// Public routes that read documents from the blob store, whose S3 secret is
			// sealed under the KEK, as filament-presets' do (#6275).
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			if plateDocsMounted {
				break
			}
			plateDocsMounted = true
			sources, blobs := platedocs.Store(pool, blobstore.New(pool, keys, lookupEnv, tel))
			for _, p := range platedocs.Public(sources, blobs, opts.libraryRuns) {
				public.Handle(p.Pattern, noStore(gate.Wrap(p.Route, p.Handler)))
				served = true
			}
		case labelprint.Area:
			// Public routes that call the CUPS server through the process's telemetry, so
			// the case is its own (#7170).
			if labelsMounted {
				break
			}
			labelsMounted = true
			for _, p := range labelprint.New(pool, tel).Public() {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case packages.MirrorArea:
			// The blob store in process (#8137); its secret key is sealed under the KEK.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			store := mirrorBlobs{blobstore.New(pool, keys, lookupEnv, tel)}
			router.Add("agent", packages.MirrorAreas(pool, store)[packages.MirrorArea]...)
		case "workspace":
			// Every route of crud_agent_workspace.py over the blob store in process (#8131):
			// a file is sealed under the KEK's keys, and the store's secret key is too.
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			store := workspaceBlobs{blobstore.New(pool, keys, lookupEnv, tel)}
			router.Add("agent", workspace.Routes(pool, keys, store)...)
		case "changes":
			s := streamOf()
			for caller, routes := range changes.Routes(s.hub) {
				router.Add(caller, routes...)
			}
		case "ws":
			streamOf()
			socket = true
		case devices.Area:
			if devicesNamed {
				break
			}
			devicesNamed = true
			// A device's task answer and photo go on to Python as its owner (#8574).
			env := lookupEnv
			if env == nil {
				env = os.LookupEnv
			}
			blobs := blobstore.New(pool, keys, env, tel)
			store := devices.New(pool, keys, blobs, env)
			store.Upstream = next
			store.Decode = scanCodes
			store.Photo = scan.New(pool, blobs).CodesIn
			// A task's Print label (#10360): the saved queue, whether or not the area
			// label-printing is named.
			store.Labels = labelprint.New(pool, tel)
			if keys != nil {
				// A receive scan's reads (#8778, plan Ruling 19): the consumer records each through
				// the blob store, whose secret is sealed, and owns a call only once a scan names it.
				store.Stream = &receiving.Store{Pool: pool,
					Reads: &tagreads.Reads{Pool: pool, Blobs: blobs, Devices: store, Upstream: next}}
			}
			for _, p := range store.Public() {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case receiving.Area:
			// A receive scan (#8778): its public routes. Its reads are consumed by the devices
			// area's store, which records them through the sealed blob store, so the area needs
			// the KEK as that consumer does, and the area devices (plan Ruling T3-13, checked
			// after the loop).
			if keys == nil {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			if receiveScansMounted {
				break
			}
			receiveScansMounted = true
			env := lookupEnv
			if env == nil {
				env = os.LookupEnv
			}
			// The routes' devices store starts and reads calls only, so it reads no blob.
			scans := &receiving.Store{Pool: pool, Devices: devices.New(pool, keys, nil, env)}
			for _, p := range scans.Public() {
				public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
				served = true
			}
		case unknowntrays.Area, unknowntrays.Read:
			// Its CRUD route is the print worker's, not the agent's (areaPackages mounts on
			// the agent), so it has a case of its own.
			// The full area holds every route of the read-only one.
			if name == unknowntrays.Read && strings.Contains(","+strings.ReplaceAll(areas, " ", "")+",", ","+unknowntrays.Area+",") {
				break
			}
			if !unknownTraysMounted {
				unknownTraysMounted = true
				router.Add(unknowntrays.Caller, unknowntrays.BlockRoutes(pool)...)
			}
			for _, p := range publics[name] {
				// no-store is set outside the gate, so its own 401 and 403 carry it too.
				public.Handle(p.Pattern, noStore(gate.Wrap(p.Route, p.Handler)))
				served = true
			}
		default:
			if keys == nil && sealed[strings.TrimSuffix(name, ":read")] {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which needs %s", name, seal.Variable)
			}
			routes, ok := more[name]
			_, open := publics[name]
			if !ok && !open {
				return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q, which this build does not have", name)
			}
			router.Add(callerOf[name], routes...)
			mountPublic(name)
		}
	}
	if receiveScansMounted && !devicesNamed {
		// Nothing else consumes the phone's stream reads (plan Ruling T3-13).
		return nil, fmt.Errorf("SCADBUDDY_CORE_AREAS names %q without %q, whose store consumes a scan's reads",
			receiving.Area, devices.Area)
	}
	for _, p := range opts.fleetProxy {
		public.Handle(p.Pattern, gate.Wrap(p.Route, p.Handler))
		served = true
	}
	var handler http.Handler = router
	if served {
		handler = &publicFront{muxes: []*http.ServeMux{public, overlapped}, next: router}
	}
	if socket {
		// The browser's socket is no CRUD route: it stands in front of the router.
		sock, err := realtime.New(context.Background(), st.hub, pool, handler, st.env, gate)
		if err != nil {
			return nil, err
		}
		if devicesNamed {
			// A paired device holds the same socket with its device token (#8244).
			sock.Devices = devices.New(pool, keys, nil, lookupEnv)
		}
		if transcriptsMounted {
			// A fleet session's page follows its session's new bytes (#9414).
			sock.FleetSessions = fleet.SessionReaders{Pool: pool}
		}
		return sock, nil
	}
	return handler, nil
}

// scanCodes is the codes a photo holds, for a device's task scan (devices.Store.Decode).
func scanCodes(ctx context.Context, body []byte) ([]find.CodeRef, string) {
	read, failure := scan.Codes(ctx, body)
	refs := make([]find.CodeRef, 0, len(read))
	for _, c := range read {
		refs = append(refs, find.CodeRef{Format: c.Format, Text: c.Text})
	}
	return refs, failure
}

// publicFront serves a request from the public routes only where its path is canonical and
// one of them matches it, method included; every other request, a path the mux would answer
// with its own redirect among them, goes on to next unchanged. The first mux with a match
// serves.
type publicFront struct {
	muxes []*http.ServeMux
	next  http.Handler
}

func (f *publicFront) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if p := r.URL.Path; p == canonical(p) {
		for _, mux := range f.muxes {
			if _, pattern := mux.Handler(r); pattern != "" {
				mux.ServeHTTP(w, r)
				return
			}
		}
	}
	f.next.ServeHTTP(w, r)
}

// canonical is p as net/http's mux cleans it: path.Clean, keeping a trailing slash.
func canonical(p string) string {
	if p == "" || p[0] != '/' {
		return "/" + p
	}
	c := path.Clean(p)
	if strings.HasSuffix(p, "/") && c != "/" {
		c += "/"
	}
	return c
}

// newUpstream forwards to the Python API at an http:// URL or a unix:///path socket. The
// request's client, as the trusted proxies name it, is the one X-Forwarded-For value Python
// reads; Python trusts the front alone. Each forward is a client span whose traceparent
// Python continues. A dial that Python refuses is tried again (upstreamWait).
func newUpstream(raw string, trusted front.Networks, tel *telemetry.Telemetry) (http.Handler, error) {
	target, err := url.Parse(raw)
	if err != nil || raw == "" {
		return nil, errors.New("SCADBUDDY_CORE_UPSTREAM is an http:// URL or a unix:// path")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DisableCompression = true
	transport.MaxIdleConnsPerHost = 64
	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	wait := &upstreamWait{}
	switch target.Scheme {
	case "http":
		transport.DialContext = wait.dial(dialer.DialContext)
	case "unix":
		path := target.Path
		transport.DialContext = wait.dial(func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", path)
		})
		target = &url.URL{Scheme: "http", Host: "scadbuddy"}
	default:
		return nil, errors.New("SCADBUDDY_CORE_UPSTREAM is an http:// URL or a unix:// path")
	}
	return &httputil.ReverseProxy{
		Transport:     tel.Transport(transport, target.Hostname()),
		FlushInterval: -1, // SSE and progress answers reach the client as they are written.
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out = p.Out.WithContext(context.WithValue(p.Out.Context(), requestDone{}, p.In.Context().Done()))
			p.Out.URL.Scheme, p.Out.URL.Host = target.Scheme, target.Host
			p.Out.Host = p.In.Host
			// Rewrite drops these; Python reads them from its trusted peer, the front.
			for _, h := range []string{"Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if v, ok := p.In.Header[h]; ok {
					p.Out.Header[h] = v
				}
			}
			p.Out.Header.Set("X-Forwarded-For", trusted.Client(p.In))
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if !errors.Is(err, context.Canceled) {
				slog.WarnContext(r.Context(), "the Python API did not answer",
					"path", r.URL.Path, "error", err.Error())
			}
			w.WriteHeader(http.StatusBadGateway)
		},
	}, nil
}

// requestDone carries the forwarded request's Done channel to the dial. The transport dials on
// a context that its request's cancellation does not end, but that keeps its values.
type requestDone struct{}

// upstreamWait dials again, every 250 ms, while the upstream refuses the connection (or its
// socket is not there yet), as it does while Python starts beside core, until the request
// ends or dialWait passes. Only the dial is tried again, so no request is sent twice. Once
// Python has taken one connection it is up: a later refusal (Python restarted) fails at once.
type upstreamWait struct{ answered atomic.Bool }

func (u *upstreamWait) dial(dial func(ctx context.Context, network, address string) (net.Conn, error)) func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		done, _ := ctx.Value(requestDone{}).(<-chan struct{})
		deadline := time.Now().Add(dialWait)
		for {
			conn, err := dial(ctx, network, address)
			if err == nil {
				u.answered.Store(true)
				return conn, nil
			}
			if u.answered.Load() || !refused(err) || !time.Now().Before(deadline) {
				return nil, err
			}
			select {
			case <-ctx.Done():
				return nil, err
			case <-done:
				return nil, err
			case <-time.After(250 * time.Millisecond):
			}
		}
	}
}

// refused is a dial that found nothing listening: a refused TCP connection, or a Unix
// socket that is not there yet.
func refused(err error) bool {
	return errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ENOENT)
}

// noStore sets Cache-Control: no-store before next answers, whatever it answers.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}
