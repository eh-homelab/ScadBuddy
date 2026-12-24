// Package temporalx is core's Temporal client and worker settings, read from the
// environment as the Python API reads its own (core/config.py, workflows/client.py), and
// the operations read's question to Temporal (store.Temporal).
package temporalx

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/trace"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	temporalotel "go.temporal.io/sdk/contrib/opentelemetry"
	"go.temporal.io/sdk/interceptor"
	"go.temporal.io/sdk/log"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

const (
	// DefaultNamespace is core/config.py DEFAULT_TEMPORAL_NAMESPACE.
	DefaultNamespace = "scadbuddy"
	// DefaultInventoryQueue is the inventory activities' task queue (design §6.1a).
	DefaultInventoryQueue = "inventory"
	// DefaultFilamentPresetsQueue is the task queue of core's LibraryRun workflow
	// (#7204, plan ruling P21; #8489 U2: the preset writes and the unknown-tray resolve).
	DefaultFilamentPresetsQueue = "filament-presets"
	// DefaultLibraryQueue is core/settings.py temporal_task_queue_library: the Python queue
	// the preset write activities run on.
	DefaultLibraryQueue = "library"
	// DefaultDevicesQueue is the task queue of core's devices worker: the device calls'
	// retention (#8251).
	DefaultDevicesQueue = "devices"
	// DefaultFleetQueue is the task queue of core's fleet worker: the clearing of expired
	// tmux sends' texts (#9527), a person's continue (#9633) and the retention of fleet
	// uploads (#9617).
	DefaultFleetQueue = "fleet"
	// DefaultCustomerFilesQueue is core/settings.py temporal_task_queue_customer_files: the
	// intake worker's queue, which the invoice text read runs on (#8774).
	DefaultCustomerFilesQueue = "customer-files"
	// DefaultCameraQueue is backend/scadbuddy/camera/settings.py temporal_task_queue_camera:
	// the recorders' queue (#7329).
	DefaultCameraQueue = "camera"
	// DefaultCameraFootageQueue is core's own queue of the camera footage's retention
	// (#7333, internal/camerafootage).
	DefaultCameraFootageQueue = "camera-footage"
	// DefaultLabelPrintingQueue is core's own queue of the label printers' conditions poll
	// (#9037, internal/labelprint).
	DefaultLabelPrintingQueue = "label-printing"
	// DefaultEventRulesQueue is core's own queue of the event rules' windows (#11553,
	// internal/eventrules).
	DefaultEventRulesQueue = "event-rules"
	// DefaultBambuddyQueue is core/settings.py temporal_task_queue_bambuddy: the print
	// worker's queue, which Python's LanCommand workflow runs on (#9452).
	DefaultBambuddyQueue = "bambuddy"
)

// Config is where core's Temporal is: SCADBUDDY_TEMPORAL_ADDRESS (host:port, no TLS, as the
// Python client uses none), SCADBUDDY_TEMPORAL_NAMESPACE,
// SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY, SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS,
// SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY (Python's own variable for the library queue),
// SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES, SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET and
// SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES (Python's own variable for the intake queue).
type Config struct {
	Address, Namespace, InventoryQueue, FilamentPresetsQueue, LibraryQueue, DevicesQueue, FleetQueue string
	CustomerFilesQueue                                                                               string
	// CameraQueue is the recorders' queue (#7329, backend/scadbuddy/camera/activities.py).
	CameraQueue string
	// CameraFootageQueue is the footage sweep's queue (#7333).
	CameraFootageQueue string
	// LabelPrintingQueue is the label printers' conditions poll's queue (#9037),
	// SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING.
	LabelPrintingQueue string
	// EventRulesQueue is the event rules' queue (#11553), SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES.
	EventRulesQueue string
	// BambuddyQueue is the print worker's queue, SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY
	// (Python's own variable), where a printer's LAN commands run (#9452).
	BambuddyQueue string
}

// FromEnv reads the Config. An empty address is an error naming its variable: the start
// stops without it.
func FromEnv(env func(string) string) (Config, error) {
	c := Config{
		Address:        env("SCADBUDDY_TEMPORAL_ADDRESS"),
		Namespace:      env("SCADBUDDY_TEMPORAL_NAMESPACE"),
		InventoryQueue: env("SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY"),

		FilamentPresetsQueue: env("SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS"),
		LibraryQueue:         env("SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY"),
		DevicesQueue:         env("SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES"),
		FleetQueue:           env("SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET"),
		CustomerFilesQueue:   env("SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES"),
		CameraQueue:          env("SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA"),
		CameraFootageQueue:   env("SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA_FOOTAGE"),
		LabelPrintingQueue:   env("SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING"),
		EventRulesQueue:      env("SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES"),
		BambuddyQueue:        env("SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY"),
	}
	if c.Address == "" {
		return Config{}, errors.New("SCADBUDDY_TEMPORAL_ADDRESS is required when SCADBUDDY_CORE_AREAS names inventory")
	}
	if c.Namespace == "" {
		c.Namespace = DefaultNamespace
	}
	if c.InventoryQueue == "" {
		c.InventoryQueue = DefaultInventoryQueue
	}
	if c.FilamentPresetsQueue == "" {
		c.FilamentPresetsQueue = DefaultFilamentPresetsQueue
	}
	if c.LibraryQueue == "" {
		c.LibraryQueue = DefaultLibraryQueue
	}
	if c.DevicesQueue == "" {
		c.DevicesQueue = DefaultDevicesQueue
	}
	if c.FleetQueue == "" {
		c.FleetQueue = DefaultFleetQueue
	}
	if c.CustomerFilesQueue == "" {
		c.CustomerFilesQueue = DefaultCustomerFilesQueue
	}
	if c.CameraQueue == "" {
		c.CameraQueue = DefaultCameraQueue
	}
	if c.CameraFootageQueue == "" {
		c.CameraFootageQueue = DefaultCameraFootageQueue
	}
	if c.LabelPrintingQueue == "" {
		c.LabelPrintingQueue = DefaultLabelPrintingQueue
	}
	if c.EventRulesQueue == "" {
		c.EventRulesQueue = DefaultEventRulesQueue
	}
	if c.BambuddyQueue == "" {
		c.BambuddyQueue = DefaultBambuddyQueue
	}
	return c, nil
}

// Client is a lazy client of c: it connects on its first call, so core starts, and serves
// its HTTP routes, while Temporal is out of reach. With tracer (nil for none), each
// activity a worker of it runs is a span that continues the caller's trace. With meter (nil
// for none), the SDK's own metrics (the temporal_ ones) go to it. Payloads use the SDK's
// default JSON converter, which reads Python's pydantic_data_converter's json/plain
// payloads.
func Client(c Config, tracer trace.TracerProvider, meter metric.MeterProvider) (client.Client, error) {
	opts, err := options(c, tracer, meter)
	if err != nil {
		return nil, err
	}
	return client.NewLazyClient(opts)
}

// MeterScope is the instrumentation scope of the SDK's metrics.
const MeterScope = "go.temporal.io/sdk"

// latencyBuckets are the bounds, in seconds, of the SDK's latency histograms. The
// OpenTelemetry SDK's default bounds (0, 5, 10 … 10000) suit milliseconds; a poll waits up
// to about a minute.
var latencyBuckets = []float64{0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120}

// options is the client.Options of Client. With no meter, MetricsHandler stays nil and the
// SDK records nothing.
func options(c Config, tracer trace.TracerProvider, meter metric.MeterProvider) (client.Options, error) {
	opts := client.Options{
		HostPort:  c.Address,
		Namespace: c.Namespace,
		Logger:    log.NewStructuredLogger(slog.Default()),
	}
	if tracer != nil {
		tracing, err := temporalotel.NewTracingInterceptor(temporalotel.TracerOptions{
			Tracer:            tracer.Tracer(MeterScope),
			TextMapPropagator: propagation.TraceContext{},
		})
		if err != nil {
			return client.Options{}, err
		}
		opts.Interceptors = []interceptor.ClientInterceptor{tracing}
	}
	if meter != nil {
		// The handler's timers are histograms with unit "s" that record the duration's
		// seconds; bucketed adds bounds in seconds to them.
		opts.MetricsHandler = temporalotel.NewMetricsHandler(temporalotel.MetricsHandlerOptions{
			Meter:                bucketed{meter.Meter(MeterScope)},
			UseMonotonicCounters: true,
			OnError: func(err error) {
				slog.Warn("a Temporal SDK metric could not be made", "error", err)
			},
		})
	}
	return opts, nil
}

// bucketed is a meter whose histograms get latencyBuckets as their bounds.
type bucketed struct{ metric.Meter }

func (b bucketed) Float64Histogram(name string, opts ...metric.Float64HistogramOption) (metric.Float64Histogram, error) {
	return b.Meter.Float64Histogram(name, append(opts, metric.WithExplicitBucketBoundaries(latencyBuckets...))...)
}

// Checker answers the operations read's question (store.Temporal) with a client. Kinds are the
// inventory activities' types (inventory.<Name>), which Find asks for.
type Checker struct {
	Client client.Client
	Kinds  []string
}

// Closed tells the state of the activity id (a standalone one, store.ActivityID) or of the workflow
// workflowID (one that runs it as a step). Failed, timed out, cancelled or terminated is
// store.Failed, with the last failure's message; completed is store.Completed. An id
// Temporal does not know is store.Failed too: no attempt of it will run.
func (c Checker) Closed(ctx context.Context, id, workflowID string) (store.Closure, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var notFound *serviceerror.NotFound
	if workflowID != "" {
		d, err := c.Client.DescribeWorkflowExecution(ctx, workflowID, "")
		if errors.As(err, &notFound) {
			return store.Closure{State: store.Failed, Detail: "Temporal has no workflow " + workflowID}, nil
		}
		if err != nil {
			return store.Closure{}, err
		}
		info := d.GetWorkflowExecutionInfo()
		at := info.GetCloseTime().AsTime()
		switch status := info.GetStatus(); status {
		case enumspb.WORKFLOW_EXECUTION_STATUS_COMPLETED:
			return store.Closure{State: store.Completed, At: at}, nil
		case enumspb.WORKFLOW_EXECUTION_STATUS_FAILED, enumspb.WORKFLOW_EXECUTION_STATUS_TIMED_OUT,
			enumspb.WORKFLOW_EXECUTION_STATUS_CANCELED, enumspb.WORKFLOW_EXECUTION_STATUS_TERMINATED:
			return store.Closure{State: store.Failed, At: at,
				Detail: fmt.Sprintf("the workflow %s ended %s", workflowID, status)}, nil
		}
		return store.Closure{State: store.Open}, nil
	}
	closure, found, err := c.activity(ctx, id)
	if err == nil && !found {
		return store.Closure{State: store.Failed, Detail: "Temporal has no activity " + id}, nil
	}
	return closure, err
}

// Find tells the state of the standalone activity of the operation operationID. Its kind is
// not known, so Find describes the activity id (store.ActivityID) of each of c.Kinds at once.
// An open activity comes before a closed one; else the first kind in c.Kinds that Temporal
// knows. It is false when Temporal knows none of them. It returns an error only when it found
// no kind and a describe failed with an error other than NotFound.
func (c Checker) Find(ctx context.Context, operationID string) (store.Closure, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	type answer struct {
		closure store.Closure
		found   bool
		err     error
	}
	answers := make([]answer, len(c.Kinds))
	var wg sync.WaitGroup
	for i, kind := range c.Kinds {
		wg.Go(func() {
			a := &answers[i]
			a.closure, a.found, a.err = c.activity(ctx, store.ActivityID(kind, operationID))
			a.closure.Kind = kind
		})
	}
	wg.Wait()
	var chosen *answer
	var failed error
	for i := range answers {
		a := &answers[i]
		switch {
		case a.err != nil:
			failed = a.err
		case !a.found:
		case chosen == nil || (a.closure.State == store.Open && chosen.closure.State != store.Open):
			chosen = a
		}
	}
	if chosen != nil {
		return chosen.closure, true, nil
	}
	return store.Closure{}, false, failed
}

// activity describes the standalone activity id: its state, as Closed tells it, and when it
// was scheduled. It is false when Temporal does not know the id.
func (c Checker) activity(ctx context.Context, id string) (store.Closure, bool, error) {
	var notFound *serviceerror.NotFound
	d, err := c.Client.GetActivityHandle(client.GetActivityHandleOptions{ActivityID: id}).
		Describe(ctx, client.DescribeActivityOptions{})
	if errors.As(err, &notFound) {
		return store.Closure{}, false, nil
	}
	if err != nil {
		return store.Closure{}, false, err
	}
	switch d.Status {
	case enumspb.ACTIVITY_EXECUTION_STATUS_COMPLETED:
		return store.Closure{State: store.Completed, At: d.CloseTime, Scheduled: d.ScheduleTime}, true, nil
	case enumspb.ACTIVITY_EXECUTION_STATUS_FAILED, enumspb.ACTIVITY_EXECUTION_STATUS_TIMED_OUT,
		enumspb.ACTIVITY_EXECUTION_STATUS_CANCELED, enumspb.ACTIVITY_EXECUTION_STATUS_TERMINATED:
		detail := d.RawResponse.GetInfo().GetLastFailure().GetMessage()
		if detail == "" {
			detail = "the activity ended " + d.Status.String()
		}
		return store.Closure{State: store.Failed, Detail: detail, At: d.CloseTime, Scheduled: d.ScheduleTime}, true, nil
	}
	return store.Closure{State: store.Open, Scheduled: d.ScheduleTime}, true, nil
}
