package camerafootage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
)

const (
	// DeleteActivity and ListActivity are the recorders' activities
	// (backend/scadbuddy/camera/footage.py).
	DeleteActivity = "camera_delete"
	ListActivity   = "camera_list"
	// Batch is the most keys one delete names and one listing answers (footage.py BATCH).
	Batch = 1000
	// callTimeout bounds one activity, from its schedule to its close: a delete of Batch keys
	// takes a few seconds at footage.py's DELETE_AT_ONCE.
	callTimeout = 2 * time.Minute
	// callTries is how many times call runs an activity, each with a request sealed afresh: a
	// retry of the same sealed request could start past footage.py's MAX_SKEW_S and be refused.
	callTries = 2
)

// Recorder deletes and lists camera objects. Only the recorder pods hold the camera bucket's
// keys (spec D10), so core never touches the bucket itself.
type Recorder interface {
	// Delete deletes the keys' objects. A key the bucket no longer holds is deleted too.
	Delete(ctx context.Context, keys []string) (Deleted, error)
	// List answers the segment objects after the key after (none: from the start), one page.
	List(ctx context.Context, after string) (Listing, error)
}

// Deleted is camera_delete's answer: the keys whose objects are gone, and the rest with the
// bucket's error code.
type Deleted struct {
	Deleted []string    `json:"deleted"`
	Errors  []KeyFailed `json:"errors"`
}

// KeyFailed is a key the bucket did not delete.
type KeyFailed struct {
	Key  string `json:"key"`
	Code string `json:"code"`
}

// Listing is camera_list's answer: one page of segment objects, the key the next page starts
// after (nil on the last page), and how many other objects the page held.
type Listing struct {
	Objects []Object `json:"objects"`
	Next    *string  `json:"next"`
	Skipped int      `json:"skipped"`
}

// Object is one listed segment object.
type Object struct {
	Key      string    `json:"key"`
	Bytes    int64     `json:"bytes"`
	Modified time.Time `json:"modified"`
}

// CameraRecorder runs camera_delete and camera_list as standalone activities on the recorders'
// camera queue, each request and answer sealed under Key (seal.go).
type CameraRecorder struct {
	Client client.Client
	Queue  string
	Key    []byte
	// Now is the clock of a request's issued_at; nil is time.Now.
	Now func() time.Time

	// execute replaces the activity's run on Temporal, for a test.
	execute func(ctx context.Context, op string, input map[string]any, out any) error
}

// Delete runs camera_delete over keys, at most Batch.
func (r *CameraRecorder) Delete(ctx context.Context, keys []string) (Deleted, error) {
	var out Deleted
	err := r.call(ctx, DeleteActivity, map[string]any{"keys": keys}, &out)
	return out, err
}

// List runs camera_list for the page after after.
func (r *CameraRecorder) List(ctx context.Context, after string) (Listing, error) {
	var out Listing
	err := r.call(ctx, ListActivity, map[string]any{"after": after, "max_keys": Batch}, &out)
	return out, err
}

// call runs op, and once more with a request sealed afresh when a try fails with an error the
// recorder did not mark final. A repeat is safe: a delete counts a missing object as deleted,
// and a listing only reads.
func (r *CameraRecorder) call(ctx context.Context, op string, plain map[string]any, out any) error {
	var err error
	for try := 0; try < callTries; try++ {
		if err = r.try(ctx, op, plain, out); err == nil || final(err) || ctx.Err() != nil {
			return err
		}
	}
	return err
}

// final reports whether err is a refusal that a repeat would meet again.
func final(err error) bool {
	var app *temporal.ApplicationError
	return errors.As(err, &app) && app.NonRetryable()
}

func (r *CameraRecorder) try(ctx context.Context, op string, plain map[string]any, out any) error {
	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	plain["issued_at"] = now().Unix()
	sealed, nonce, err := sealRequest(r.Key, op, plain)
	if err != nil {
		return fmt.Errorf("seal %s: %w", op, err)
	}
	var envelope struct {
		V      int    `json:"v"`
		Sealed string `json:"sealed"`
	}
	run := r.execute
	if run == nil {
		run = r.runActivity
	}
	if err := run(ctx, op, map[string]any{"v": 1, "sealed": sealed}, &envelope); err != nil {
		return err
	}
	if err := openAnswer(r.Key, op, nonce, envelope.Sealed, out); err != nil {
		return fmt.Errorf("%s's answer: %w", op, err)
	}
	return nil
}

func (r *CameraRecorder) runActivity(ctx context.Context, op string, input map[string]any, out any) error {
	id := make([]byte, 8)
	_, _ = rand.Read(id)
	handle, err := r.Client.ExecuteActivity(ctx, client.StartActivityOptions{
		ID:                     "camera-footage-" + hex.EncodeToString(id),
		TaskQueue:              r.Queue,
		ScheduleToCloseTimeout: callTimeout,
		StartToCloseTimeout:    callTimeout,
		RetryPolicy:            &temporal.RetryPolicy{MaximumAttempts: 1},
	}, op, input)
	if err != nil {
		return fmt.Errorf("start %s: %w", op, err)
	}
	if err := handle.Get(ctx, out); err != nil {
		return fmt.Errorf("%s: %w", op, err)
	}
	return nil
}
