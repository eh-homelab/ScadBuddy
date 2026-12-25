package registry

// The session files routes (#8612; tools/go/core/README.md "A session's files"):
// GET …/fleet-rotator/settings, GET …/machines/{machine_id}/files, POST …/sessions/{session_id}/files/uploads and
// …/files/commits. The bytes go to the presigned PUT core's blob store answers, which carries
// no token: only core's own routes see it.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

// Chunk is a transcript chunk as core names it: no bytes.
type Chunk struct {
	Offset int64  `json:"offset"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// FileState is where one file's upload stands in core.
type FileState struct {
	ID            int64   `json:"id"`
	SessionID     string  `json:"session_id"`
	Path          string  `json:"path"`
	Kind          string  `json:"kind"`
	Generation    int64   `json:"generation"`
	UploadedBytes int64   `json:"uploaded_bytes"`
	FileSHA256    *string `json:"file_sha256"`
	LastChunk     *Chunk  `json:"last_chunk"`
}

// Upload is the blob store's presigned PUT of one upload.
type Upload struct {
	UploadID string            `json:"upload_id"`
	URL      string            `json:"url"`
	Headers  map[string]string `json:"headers"`
}

// Begin asks for an upload: a transcript chunk's Generation and Offset, or a file's
// MediaType.
type Begin struct {
	Path       string `json:"path"`
	MediaType  string `json:"media_type,omitempty"`
	Generation int64  `json:"generation"`
	Offset     int64  `json:"offset"`
	Size       int64  `json:"size"`
	SHA256     string `json:"sha256"`
}

// Began is core's answer: Recorded with the file's state when it holds those bytes there
// already, else the Upload.
type Began struct {
	Recorded bool       `json:"recorded"`
	File     *FileState `json:"file"`
	Upload   *Upload    `json:"upload"`
}

// Commit records an upload.
type Commit struct {
	Path       string `json:"path"`
	Generation int64  `json:"generation"`
	Offset     int64  `json:"offset"`
	UploadID   string `json:"upload_id"`
}

// Settings is what core answers fleetd at start (GET …/fleet-rotator/settings).
type Settings struct {
	// SessionFilesUpload is core's setting fleet_session_files_upload: off by default.
	SessionFilesUpload bool `json:"session_files_upload"`
	// CaptureLogins is core's setting fleet_capture_logins: off by default (#9063). An older
	// core leaves it out, which reads as off.
	CaptureLogins bool `json:"capture_logins"`
	// RemoteControlAfterRotation is core's setting fleet_remote_control_after_rotation: off by
	// default (#9413). An older core leaves it out, which reads as off.
	RemoteControlAfterRotation bool `json:"remote_control_after_rotation"`
}

// Settings reads core's fleet settings. A core that does not serve them answers
// ErrRouteMissing.
func (c *Client) Settings(ctx context.Context) (Settings, error) {
	var out Settings
	err := c.call(ctx, http.MethodGet, "/settings", nil, &out)
	return out, err
}

// SweptSessions lists the machine's sessions whose uploads core's retention deleted, with no
// upload since, by id after the session id after (#9617). A core that does not serve them
// answers ErrRouteMissing.
func (c *Client) SweptSessions(ctx context.Context, machineID, after string, limit int) ([]string, bool, error) {
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	if after != "" {
		q.Set("after", after)
	}
	var out struct {
		Sessions []string `json:"sessions"`
		More     bool     `json:"more"`
	}
	err := c.call(ctx, http.MethodGet, machinePath(machineID)+"/swept-sessions?"+q.Encode(), nil, &out)
	return out.Sessions, out.More, err
}

// Push is a session whose files core asks for: one a person archived (#11410) or refreshed.
type Push struct {
	ID        int64  `json:"id"`
	SessionID string `json:"session_id"`
}

// ArchivePushes lists the machine's sessions with a push whose files are not all sent, by push
// id after after. A core that does not serve them answers ErrRouteMissing.
func (c *Client) ArchivePushes(ctx context.Context, machineID string, after int64, limit int) ([]Push, bool, error) {
	q := url.Values{"after": {strconv.FormatInt(after, 10)}, "limit": {strconv.Itoa(limit)}}
	var out struct {
		Pushes []Push `json:"pushes"`
		More   bool   `json:"more"`
	}
	err := c.call(ctx, http.MethodGet, machinePath(machineID)+"/archive-pushes?"+q.Encode(), nil, &out)
	return out.Pushes, out.More, err
}

// AnswerPush tells core how many files the push's session has on this machine and how many of
// them core does not hold. A push that is over is a 404 unknown-push.
func (c *Client) AnswerPush(ctx context.Context, machineID string, id int64, files, unsent int) error {
	var out struct{}
	return c.call(ctx, http.MethodPut, machinePath(machineID)+"/archive-pushes/"+strconv.FormatInt(id, 10),
		map[string]int{"files": files, "unsent": unsent}, &out)
}

// Unsent is how many files a session has on this machine, how many of them core does not hold, and
// how many of those are not sent as they are (#11588).
type Unsent struct {
	SessionID string `json:"session_id"`
	Files     int    `json:"files"`
	Unsent    int    `json:"unsent"`
	Held      int    `json:"held"`
}

// UnsentFiles lists the counts core holds of the machine's sessions with an unsent file, by session
// id after after. A core that does not serve them answers ErrRouteMissing.
func (c *Client) UnsentFiles(ctx context.Context, machineID, after string, limit int) ([]Unsent, bool, error) {
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	if after != "" {
		q.Set("after", after)
	}
	var out struct {
		Sessions []Unsent `json:"sessions"`
		More     bool     `json:"more"`
	}
	err := c.call(ctx, http.MethodGet, machinePath(machineID)+"/unsent-files?"+q.Encode(), nil, &out)
	return out.Sessions, out.More, err
}

// TellUnsent tells core the counts of sessions, at most 500 of them, and with done that it has every
// count now. It answers the sessions core has no row of on this machine yet.
func (c *Client) TellUnsent(ctx context.Context, machineID string, sessions []Unsent, done bool) ([]string, error) {
	var out struct {
		Unknown []string `json:"unknown"`
	}
	if sessions == nil {
		sessions = []Unsent{}
	}
	err := c.call(ctx, http.MethodPut, machinePath(machineID)+"/unsent-files",
		map[string]any{"sessions": sessions, "done": done}, &out)
	return out.Unknown, err
}

// Files lists where the machine's sessions' uploads stand, or one session's when sessionID is not
// "", after the file id after. A core that does not know the filter lists them all.
func (c *Client) Files(ctx context.Context, machineID, sessionID string, after int64, limit int) ([]FileState, bool, error) {
	q := url.Values{"after": {strconv.FormatInt(after, 10)}, "limit": {strconv.Itoa(limit)}}
	if sessionID != "" {
		q.Set("session_id", sessionID)
	}
	var out struct {
		Files []FileState `json:"files"`
		More  bool        `json:"more"`
	}
	err := c.call(ctx, http.MethodGet, machinePath(machineID)+"/files?"+q.Encode(), nil, &out)
	return out.Files, out.More, err
}

func sessionFiles(machineID, sessionID string) string {
	return machinePath(machineID) + "/sessions/" + url.PathEscape(sessionID) + "/files"
}

// BeginUpload asks core for an upload of b.
func (c *Client) BeginUpload(ctx context.Context, machineID, sessionID string, b Begin) (Began, error) {
	var out Began
	err := c.call(ctx, http.MethodPost, sessionFiles(machineID, sessionID)+"/uploads", b, &out)
	if err == nil && !out.Recorded && out.Upload == nil {
		err = fmt.Errorf("core answered no upload")
	}
	return out, err
}

// CommitUpload records an upload whose bytes were PUT.
func (c *Client) CommitUpload(ctx context.Context, machineID, sessionID string, b Commit) (FileState, error) {
	var out FileState
	err := c.callWith(ctx, c.blobs, http.MethodPost, sessionFiles(machineID, sessionID)+"/commits", b, &out)
	return out, err
}

// PutBytes PUTs body to the upload's presigned URL, with its signed headers and no token.
func (c *Client) PutBytes(ctx context.Context, up Upload, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, up.URL, bytes.NewReader(body))
	if err != nil {
		return errors.New("core answered a presigned URL that does not parse")
	}
	req.ContentLength = int64(len(body))
	for k, v := range up.Headers {
		req.Header.Set(k, v)
	}
	res, err := c.blobs.Do(req)
	if err != nil {
		// A *url.Error's text quotes the presigned URL, signature included: keep only its cause.
		var uerr *url.Error
		if errors.As(err, &uerr) {
			return fmt.Errorf("the blob PUT failed: %w", uerr.Err)
		}
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<20))
	if res.StatusCode/100 != 2 {
		return &ProblemError{Status: res.StatusCode, Reason: "blob-put", RetryAfter: retryAfter(res.Header)}
	}
	return nil
}

// call sends body as JSON to core's route with the token and decodes a 2xx answer into out.
func (c *Client) call(ctx context.Context, method, route string, body, out any) error {
	return c.callWith(ctx, c.http, method, route, body, out)
}

// callWith is call over client, whose timeout bounds it.
func (c *Client) callWith(ctx context.Context, client *http.Client, method, route string, body, out any) error {
	token, err := c.token()
	if err != nil {
		return err
	}
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+route, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode/100 != 2 {
		return problemOf(res)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(out)
}
