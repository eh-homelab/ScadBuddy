package labelprint

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// The stored settings the Labels page saves (#7170 R9), which a task's Print label uses (#10360).
const (
	// QueueSetting names the saved CUPS queue.
	QueueSetting = "filament_label_queue"
	// OptionsSetting names the saved job options.
	OptionsSetting = "filament_label_job_options"
	// ZebraZPL is the make_and_model of a queue that takes the job options (the web's
	// labelPrinting.ts ZEBRA_ZPL): another queue gets none, as the Labels page sends it.
	ZebraZPL = "Zebra ZPL Label Printer"
)

// ErrNoQueue means no label queue is saved.
var ErrNoQueue = errors.New("no label queue saved")

// errBadOptions means the stored job options break the rule of the print route's query.
var errBadOptions = errors.New("the stored label job options are not valid")

// Sent is a job PrintSaved sent: the job, and the queue's name as people read it (its
// printer-info, else its name).
type Sent struct {
	Job
	QueueName string `json:"queue_name"`
}

// PrintSaved sends doc, a labels PDF, to the saved queue with the saved job options, as the
// Labels page's "Print to label printer" sends it: the options go to a Zebra ZPL queue only.
// It answers ErrNoQueue when no queue is saved and ErrQueueUnknown when the server lacks it.
// A failure is recorded on a (RecordFailure).
func (s *Service) PrintSaved(ctx context.Context, doc []byte, a *Attempt) (Sent, error) {
	a.Bytes = len(doc)
	a.Begin(StepCheck)
	sent, err := s.printSaved(ctx, doc, a)
	if err != nil {
		s.RecordFailure(ctx, a, err)
	}
	return sent, err
}

func (s *Service) printSaved(ctx context.Context, doc []byte, a *Attempt) (Sent, error) {
	queue, err := s.savedQueue(ctx)
	if err != nil {
		return Sent{}, err
	}
	opts, err := s.savedOptions(ctx)
	if err != nil {
		return Sent{}, err
	}
	q, job, err := s.send(ctx, queue, doc, a, func(q Queue) Options {
		if q.MakeAndModel == ZebraZPL {
			return opts
		}
		return Options{}
	})
	if err != nil {
		return Sent{}, err
	}
	name := q.Info
	if name == "" {
		name = q.Name
	}
	return Sent{Job: job, QueueName: name}, nil
}

// CheckSaved answers what PrintSaved would refuse before it reads the server: ErrNoQueue, or
// stored job options that break the print route's rule.
func (s *Service) CheckSaved(ctx context.Context) error {
	if _, err := s.savedQueue(ctx); err != nil {
		return err
	}
	_, err := s.savedOptions(ctx)
	return err
}

// setting is the stored JSON value of name, nil when it has no row.
func (s *Service) setting(ctx context.Context, name string) (json.RawMessage, error) {
	var value json.RawMessage
	err := s.Pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, name).Scan(&value)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return value, err
}

func (s *Service) savedQueue(ctx context.Context) (string, error) {
	raw, err := s.setting(ctx, QueueSetting)
	if err != nil {
		return "", err
	}
	var queue *string
	if raw != nil && json.Unmarshal(raw, &queue) != nil {
		return "", ErrQueueUnknown
	}
	if queue == nil || *queue == "" {
		return "", ErrNoQueue
	}
	return *queue, nil
}

// savedOptions are the stored job options, none when none are stored. Python checks them
// when it stores them (filament/label_printing.py LabelJobOptions); here they pass the print
// route's own rule.
func (s *Service) savedOptions(ctx context.Context) (Options, error) {
	raw, err := s.setting(ctx, OptionsSetting)
	if err != nil || raw == nil {
		return Options{}, err
	}
	var stored *struct {
		MediaType *string `json:"media_type"`
		Darkness  *int    `json:"darkness"`
		PrintRate *string `json:"print_rate"`
	}
	if json.Unmarshal(raw, &stored) != nil {
		return Options{}, errBadOptions
	}
	if stored == nil {
		return Options{}, nil
	}
	q := url.Values{}
	if stored.MediaType != nil {
		q.Set("media_type", *stored.MediaType)
	}
	if stored.Darkness != nil {
		q.Set("darkness", strconv.Itoa(*stored.Darkness))
	}
	if stored.PrintRate != nil {
		q.Set("print_rate", *stored.PrintRate)
	}
	opts, ok := options(q)
	if !ok {
		return Options{}, errBadOptions
	}
	return opts, nil
}
