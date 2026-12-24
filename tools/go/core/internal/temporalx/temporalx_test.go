package temporalx

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// describes answers each activity id's Describe; an id it does not name is NotFound.
type describes map[string]func() (*client.ActivityExecutionDescription, error)

type fakeClient struct {
	client.Client
	answers describes
}

func (f fakeClient) GetActivityHandle(o client.GetActivityHandleOptions) client.ActivityHandle {
	return fakeHandle{id: o.ActivityID, answers: f.answers}
}

type fakeHandle struct {
	client.ActivityHandle
	id      string
	answers describes
}

func (h fakeHandle) Describe(context.Context, client.DescribeActivityOptions) (*client.ActivityExecutionDescription, error) {
	if answer, ok := h.answers[h.id]; ok {
		return answer()
	}
	return nil, serviceerror.NewNotFound("activity not found")
}

func described(status enumspb.ActivityExecutionStatus, scheduled time.Time) func() (*client.ActivityExecutionDescription, error) {
	return func() (*client.ActivityExecutionDescription, error) {
		d := &client.ActivityExecutionDescription{}
		d.Status = status
		d.ScheduleTime = scheduled
		return d, nil
	}
}

func TestFindAsksEveryKindAndPrefersAnOpenActivity(t *testing.T) {
	kinds := []string{"inventory.A", "inventory.B", "inventory.C", "inventory.D"}
	closedAt := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	openAt := time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC)
	broken := errors.New("temporal is out of reach")
	failing := func() (*client.ActivityExecutionDescription, error) { return nil, broken }
	ctx := context.Background()

	c := Checker{Kinds: kinds, Client: fakeClient{answers: describes{
		store.ActivityID("inventory.B", "op"): described(enumspb.ACTIVITY_EXECUTION_STATUS_COMPLETED, closedAt),
		store.ActivityID("inventory.C", "op"): described(enumspb.ACTIVITY_EXECUTION_STATUS_RUNNING, openAt),
	}}}
	got, found, err := c.Find(ctx, "op")
	if err != nil || !found || got.State != store.Open || got.Kind != "inventory.C" || !got.Scheduled.Equal(openAt) {
		t.Fatalf("open over closed: %+v %v %v", got, found, err)
	}

	c.Client = fakeClient{answers: describes{
		store.ActivityID("inventory.B", "op"): described(enumspb.ACTIVITY_EXECUTION_STATUS_COMPLETED, closedAt),
	}}
	got, found, err = c.Find(ctx, "op")
	if err != nil || !found || got.State != store.Completed || got.Kind != "inventory.B" || !got.Scheduled.Equal(closedAt) {
		t.Fatalf("closed: %+v %v %v", got, found, err)
	}

	c.Client = fakeClient{answers: describes{}}
	if got, found, err = c.Find(ctx, "op"); err != nil || found {
		t.Fatalf("every describe NotFound: %+v %v %v", got, found, err)
	}

	c.Client = fakeClient{answers: describes{store.ActivityID("inventory.D", "op"): failing}}
	if got, found, err = c.Find(ctx, "op"); !errors.Is(err, broken) || found {
		t.Fatalf("nothing found and a describe failed: %+v %v %v", got, found, err)
	}

	c.Client = fakeClient{answers: describes{
		store.ActivityID("inventory.A", "op"): failing,
		store.ActivityID("inventory.C", "op"): described(enumspb.ACTIVITY_EXECUTION_STATUS_RUNNING, openAt),
	}}
	got, found, err = c.Find(ctx, "op")
	if err != nil || !found || got.State != store.Open || got.Kind != "inventory.C" {
		t.Fatalf("found despite another kind's failed describe: %+v %v %v", got, found, err)
	}

	closure, err := Checker{Client: fakeClient{answers: describes{}}}.Closed(ctx, "inventory.A:op", "")
	if err != nil || closure.State != store.Failed || closure.Detail != "Temporal has no activity inventory.A:op" {
		t.Fatalf("Closed of an unknown id: %+v %v", closure, err)
	}
}

func TestTheConfigNeedsAnAddressAndHasItsDefaults(t *testing.T) {
	if _, err := FromEnv(func(string) string { return "" }); err == nil || !strings.Contains(err.Error(), "SCADBUDDY_TEMPORAL_ADDRESS") {
		t.Fatalf("got %v", err)
	}
	c, err := FromEnv(func(k string) string { return map[string]string{"SCADBUDDY_TEMPORAL_ADDRESS": "temporal:7233"}[k] })
	if err != nil || c != (Config{Address: "temporal:7233", Namespace: "scadbuddy", InventoryQueue: "inventory",
		FilamentPresetsQueue: "filament-presets", LibraryQueue: "library", DevicesQueue: "devices", FleetQueue: "fleet",
		CustomerFilesQueue: "customer-files", CameraQueue: "camera",
		CameraFootageQueue: "camera-footage", LabelPrintingQueue: "label-printing", EventRulesQueue: "event-rules",
		BambuddyQueue: "bambuddy"}) {
		t.Fatalf("%+v %v", c, err)
	}
	c, err = FromEnv(func(k string) string {
		return map[string]string{"SCADBUDDY_TEMPORAL_ADDRESS": "t:1", "SCADBUDDY_TEMPORAL_NAMESPACE": "ns",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY": "q", "SCADBUDDY_TEMPORAL_TASK_QUEUE_FILAMENT_PRESETS": "p",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_LIBRARY": "l", "SCADBUDDY_TEMPORAL_TASK_QUEUE_DEVICES": "d",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_FLEET": "f", "SCADBUDDY_TEMPORAL_TASK_QUEUE_CUSTOMER_FILES": "c",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA": "v", "SCADBUDDY_TEMPORAL_TASK_QUEUE_CAMERA_FOOTAGE": "w",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_LABEL_PRINTING": "x", "SCADBUDDY_TEMPORAL_TASK_QUEUE_EVENT_RULES": "e",
			"SCADBUDDY_TEMPORAL_TASK_QUEUE_BAMBUDDY": "b"}[k]
	})
	if err != nil || c != (Config{Address: "t:1", Namespace: "ns", InventoryQueue: "q", FilamentPresetsQueue: "p", LibraryQueue: "l",
		DevicesQueue: "d", FleetQueue: "f", CustomerFilesQueue: "c", CameraQueue: "v", CameraFootageQueue: "w", LabelPrintingQueue: "x",
		EventRulesQueue: "e", BambuddyQueue: "b"}) {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := Client(c, nil, nil); err != nil {
		t.Fatal(err)
	}
}
