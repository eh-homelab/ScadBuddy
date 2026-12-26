package labelprint

import (
	"context"
	"net/url"
	"strings"
	"time"
)

// WaitingJob is a job the label server has not finished (#9037): its queue, id and state,
// and when it was made.
type WaitingJob struct {
	Queue string
	ID    int32
	State string
	// Created is when the job was made, on core's clock; zero when the reply gave no time.
	Created time.Time
}

// jobAttrs are the attributes Get-Jobs asks of each job (RFC 8011 sections 5.3.1 job-id,
// 5.3.3 job-printer-uri, 5.3.7 job-state, 5.3.14.1 time-at-creation, 5.3.14.4
// job-printer-up-time and 5.3.14.5 date-time-at-creation).
// https://www.rfc-editor.org/rfc/rfc8011#section-5.3
var jobAttrs = []string{
	"job-id", "job-printer-uri", "job-state", "time-at-creation", "job-printer-up-time", "date-time-at-creation",
}

// now is the clock the job times are read on.
func (c *Client) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

// NotCompleted lists the server's jobs that are not completed, of every queue, with one
// Get-Jobs (operation 0x000A) whose "which-jobs" is 'not-completed': pending, pending-held,
// processing and processing-stopped (RFC 8011 section 4.2.6.1). Its target is the server's
// root, which CUPS reads as every queue: `get_jobs` takes a resource of "/" or "/jobs" as no
// printer (https://github.com/OpenPrinting/cups/blob/b98dd778b13bda6afae5773d926f3e103ec95b8e/scheduler/ipp.c#L6981).
//
// A job's age is its "job-printer-up-time" less its "time-at-creation": both count the
// printer's up-time in seconds (RFC 8011 section 5.4.29), so the server's clock does not
// matter. Without them, "date-time-at-creation" is the time. A job whose queue the reply does
// not name in "job-printer-uri" is left out.
// https://www.rfc-editor.org/rfc/rfc8011#section-4.2.6
func (c *Client) NotCompleted(ctx context.Context) ([]WaitingJob, error) {
	req := Message{Version: [2]byte{1, 1}, Code: 0x000A, RequestID: 1, Attrs: []Attr{
		StrAttr(TagOperation, "attributes-charset", TagCharset, "utf-8"),
		StrAttr(TagOperation, "attributes-natural-language", TagLanguage, "en"),
		StrAttr(TagOperation, "printer-uri", TagURI, "ipp://"+c.Base.Host+c.basePath()+"/"),
		StrAttr(TagOperation, "requesting-user-name", TagName, "scadbuddy"),
		StrAttr(TagOperation, "which-jobs", TagKeyword, "not-completed"),
		StrAttr(TagOperation, "requested-attributes", TagKeyword, jobAttrs...),
	}}
	reply, err := c.do(ctx, c.listTimeout(), c.path("/"), req, nil)
	if err != nil {
		return nil, err
	}
	if err := statusError(reply); err != nil {
		return nil, err
	}
	now := c.now()
	var out []WaitingJob
	for _, g := range reply.Groups(TagJob) {
		j := Message{Attrs: g}
		id, ok := j.Int(TagJob, "job-id")
		if !ok {
			continue
		}
		uris := j.Strings(TagJob, "job-printer-uri")
		if len(uris) == 0 {
			continue
		}
		queue := queueOfURI(uris[0])
		if queue == "" {
			continue
		}
		job := WaitingJob{Queue: queue, ID: id}
		if s, ok := j.Int(TagJob, "job-state"); ok {
			job.State = jobStates[s]
		}
		created, createdOK := j.Int(TagJob, "time-at-creation")
		up, upOK := j.Int(TagJob, "job-printer-up-time")
		switch at, atOK := j.DateTime(TagJob, "date-time-at-creation"); {
		case createdOK && upOK && up >= created:
			job.Created = now.Add(-time.Duration(up-created) * time.Second)
		case atOK:
			job.Created = at
		}
		out = append(out, job)
	}
	return out, nil
}

// queueOfURI is the queue a printer URI names: its last path segment after /printers/ or
// /classes/, as CUPS names a queue's URI. "" when it names none.
func queueOfURI(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	for _, prefix := range []string{"/printers/", "/classes/"} {
		if i := strings.LastIndex(u.Path, prefix); i >= 0 {
			if name := u.Path[i+len(prefix):]; ValidQueue(name) {
				return name
			}
		}
	}
	return ""
}
