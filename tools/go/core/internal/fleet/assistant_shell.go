package fleet

// The assistant's recorded shells (#11773): a person's open (shell.go), then the terminal that starts
// it. On the page a browser holds that terminal. Here core holds one with nobody at it, until the
// machine's recorder took the shell. The shell runs on in its tmux session, as it does when a page
// closes. So any fleetd that has recorded shells can run a command for the assistant.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/credshape"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// startCols and startRows are the size of a shell that nobody looks at.
	startCols, startRows = 200, 50
	// outputRead is how much of a recording's end one read of a command's output takes, and
	// outputMax the most characters it answers.
	outputRead = 1 << 20
	outputMax  = 32 << 10
)

// startWait is how long core waits for the recorder to take a shell.
var startWait = 20 * time.Second

func shellBody(a actionInput) (map[string]string, map[string]any) {
	body := map[string]any{}
	if a.Dir != nil {
		body["dir"] = *a.Dir
	}
	if a.Text != nil {
		body["command"] = *a.Text
	}
	return hostPath(a), body
}

// startsShell opens a shell as the page does and starts it. A shell that did not start is ended, so
// that it never starts later, and the reason is a refusal: nothing ran.
func startsShell(s *AssistantActions) func(*http.Request) (any, error) {
	return func(r *http.Request) (any, error) {
		got, err := s.Shells.open(r)
		if err != nil {
			return nil, err
		}
		opened := got.(shell)
		ctx := r.Context()
		failed := s.Terminals.startShell(ctx, auth.CallerOf(ctx), opened.ID)
		if failed == nil {
			return opened, nil
		}
		stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if _, err := s.Shells.Pool.Exec(stop, `UPDATE fleet_shells SET ended_at = now(), end_reason = 'stopped'
			WHERE id = $1 AND started_at IS NULL AND ended_at IS NULL`, opened.ID); err != nil {
			return nil, err
		}
		// The recorder may have taken it in the last moment: then it runs.
		var started bool
		if err := s.Shells.Pool.QueryRow(stop, `SELECT started_at IS NOT NULL FROM fleet_shells WHERE id = $1`, opened.ID).Scan(&started); err != nil {
			return nil, err
		}
		if started {
			return opened, nil
		}
		shellTold(stop, s.Pool, opened.ID, opened.MachineID, "ended")
		return nil, failed
	}
}

// startShell opens shell id's terminal for caller, waits until its recorder took the shell, and closes
// the terminal. It is nil once the shell started.
func (t *Terminals) startShell(ctx context.Context, caller auth.Caller, id string) error {
	refuse := func(reason string) error {
		return httpx.WithReason(http.StatusConflict, "the machine did not start the shell: "+reason, reason)
	}
	if !t.serve() {
		return refuse("restarting")
	}
	defer t.serving.Done()
	term, secret, pod, err := t.open(ctx, opening{principal: caller.Principal, session: id, shell: true,
		cols: startCols, rows: startRows, caller: caller})
	if err != nil {
		return err
	}
	term.control = pod
	var (
		stream *streamHalf
		wg     sync.WaitGroup
		reason = "started"
	)
	defer func() { t.end(ctx, term, nil, stream, nil, &wg, reason) }()
	f := openFrame{Type: "open", TerminalID: term.id, SessionID: term.session, Secret: secret, Cols: startCols, Rows: startRows, Shell: term.start}
	if pod == t.Relay.Self() {
		err = t.deliver(ctx, term.machine, f)
	} else {
		err = t.Relay.Open(ctx, pod, f)
	}
	if err != nil {
		reason = "machine-offline"
		if errors.Is(err, errRelayOff) {
			reason = "relay-off"
		}
		return refuse(reason)
	}
	wait := time.NewTimer(startWait)
	defer wait.Stop()
	look := time.NewTicker(100 * time.Millisecond)
	defer look.Stop()
	ended := make(chan string, 1)
	arrived := term.waiter.stream
	for {
		select {
		case stream = <-arrived:
			arrived = nil
			// What the terminal draws is in the recording, so it is read and dropped.
			wg.Go(func() {
				for {
					if _, _, err := stream.conn.Read(ctx); err != nil {
						ended <- streamReason(err)
						return
					}
				}
			})
		case <-look.C:
			var started bool
			if err := t.Pool.QueryRow(ctx, `SELECT started_at IS NOT NULL FROM fleet_shells WHERE id = $1`, id).Scan(&started); err != nil {
				reason = "closed"
				return err
			}
			if started {
				return nil
			}
		case r := <-ended:
			reason = shellReason(r)
			return refuse(reason)
		case <-wait.C:
			reason = "start-timeout"
			return refuse(reason)
		case <-t.base.Done():
			reason = "restarting"
			return refuse(reason)
		case <-ctx.Done():
			reason = "closed"
			return refuse(reason)
		}
	}
}

// shellFacts is a shell without its command.
func shellFacts(s shell) map[string]any {
	kind := "shell"
	if s.Command != nil {
		kind = "command"
	}
	return map[string]any{"shell_id": s.ID, "kind": kind, "machine_id": s.MachineID, "hostname": s.Hostname, "state": s.State,
		"dir": s.Dir, "opened_at": s.OpenedAt, "started_at": s.StartedAt, "ended_at": s.EndedAt, "end_reason": s.EndReason,
		"exit_code": s.ExitCode, "bytes": s.Bytes}
}

func followShell(ctx context.Context, s *AssistantActions, row actionRow, answer map[string]any) (map[string]any, error) {
	one, err := s.shellNow(ctx, row, answer)
	if err != nil || one == nil {
		return nil, err
	}
	return shellFacts(*one), nil
}

func (s *AssistantActions) shellNow(ctx context.Context, row actionRow, answer map[string]any) (*shell, error) {
	id, _ := answer["id"].(string)
	one, err := readShell(ctx, s.Pool, row.actedAs, id)
	if reasonIs(err, "unknown-shell") {
		return nil, nil
	}
	return &one, err
}

func reasonIs(err error, reason string) bool { return err != nil && refusalOf(err) == reason }

// noOutputKey is the context's key of a read that leaves out a command's output.
type noOutputKey struct{}

// followRun is a command's shell with the end of its output, which its approver gave to the asker.
// Each read of the output is audited, as a person's read of a recording is. Unredacted it is read as the
// person who approved that, who must be one who may read the shell on its page.
func followRun(ctx context.Context, s *AssistantActions, row actionRow, answer map[string]any) (map[string]any, error) {
	one, err := s.shellNow(ctx, row, answer)
	if err != nil || one == nil {
		return nil, err
	}
	out := shellFacts(*one)
	if one.Bytes == 0 || ctx.Value(noOutputKey{}) != nil {
		return out, nil
	}
	if _, err := assistantMay(ctx, s.Pool); err != nil {
		return nil, err
	}
	reader := row.actedAs
	if who := unredactedFor(ctx); who != "" {
		if _, err := readShell(ctx, s.Pool, who, one.ID); reasonIs(err, "unknown-shell") {
			return nil, notTheApprovers()
		} else if err != nil {
			return nil, err
		}
		reader = who
	}
	as := auth.WithCaller(ctx, auth.Caller{Kind: auth.KindPerson, SessionKind: "login", Principal: reader, Via: "the assistant"})
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		return auditShell(as, tx, reader, "fleet.shell-output", map[string]any{"shell_id": one.ID, "action_id": row.id, "unredacted": unredacted(ctx)}, nil)
	})
	if err != nil {
		return nil, err
	}
	raw, tail, err := s.tailOf(ctx, one.ID)
	if err != nil {
		return nil, storeFailed(ctx, err)
	}
	text, cut, withheld := outputOf(raw, tail, one.State != "ended", unredacted(ctx))
	out["output_cut"] = cut
	if withheld {
		out["output"], out["output_withheld"] = nil, "it holds a NUL, which can hide a credential: read it on the shell's page"
		return out, nil
	}
	out["output"] = text
	return out, nil
}

// tailOf is the last outputRead bytes of shell id's recording. A merge may replace the parts while they
// are read, so a read that fails is tried once more with the parts as they are then.
func (s *AssistantActions) tailOf(ctx context.Context, id string) (raw []byte, tail bool, err error) {
	for range 2 {
		var parts []shellPart
		if parts, err = shellParts(ctx, s.Pool, id); err != nil {
			return nil, false, err
		}
		size := int64(0)
		for _, p := range parts {
			size += p.size
		}
		from := max(0, size-outputRead)
		var b bytes.Buffer
		if _, err = s.Shells.stream(ctx, &b, parts, from, size); err == nil {
			return b.Bytes(), from > 0, nil
		}
	}
	return nil, false, err
}

// keyEnd is the end of a private key's block.
var keyEnd = regexp.MustCompile(`-----END [A-Z ]*PRIVATE KEY-----`)

// escapes are a terminal's control sequences: CSI, OSC and the other strings, and the short ones.
var escapes = regexp.MustCompile(`\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-~])`)

// escapeEnd is what a control sequence ends with that could be the text's own: a program that writes a
// lone escape, or cuts one short, loses the text's next letters to it, and all up to
// the next escape when they start a string that does not end. A colour, a character set (`tput
// sgr0` writes one) and the other usual ones are left out: they join the text's words.
var (
	escapeEnd   = regexp.MustCompile(`^\x1b(?:\[[0-?]*)?([ -/]*[0-~]|[\]PX^_][^\x07\x1b]*)$`)
	usualEscape = regexp.MustCompile(`^\x1b(?:\[[0-?]*[mKHJhl]|[()*+][0-~])$`)
)

// outputOf is what an asciicast's "o" events wrote, without the terminal's control sequences and with
// its credentials redacted by their shape: the last outputMax characters. A credential can stand around
// what was taken out, so credshape.RedactBroken gets the places. tail says that raw starts inside the
// recording: its first line, the output's first line, and a private key whose block began earlier may
// be cut, so they are left out. running leaves out the output's last line while it has no end: it may
// hold the start of a credential. An output with a NUL is withheld. asItIs redacts, withholds and leaves
// out nothing but the control sequences.
func outputOf(raw []byte, tail, running, asItIs bool) (text string, cut, withheld bool) {
	lines := bytes.Split(raw, []byte("\n"))
	if tail {
		lines = lines[1:]
	}
	var b strings.Builder
	for _, line := range lines {
		var event []json.RawMessage
		var kind, data string
		if json.Unmarshal(line, &event) != nil || len(event) != 3 || json.Unmarshal(event[1], &kind) != nil || kind != "o" ||
			json.Unmarshal(event[2], &data) != nil {
			continue
		}
		b.WriteString(data)
	}
	text = b.String()
	if asItIs {
		text, _ = plain(text)
		return lastOf(text, tail)
	}
	if strings.Contains(text, "\x00") {
		return "", tail, true
	}
	if tail {
		_, text, _ = strings.Cut(text, "\n")
	}
	if running {
		text = text[:strings.LastIndexByte(text, '\n')+1]
	}
	text, breaks := plain(text)
	if tail {
		if end := keyEnd.FindStringIndex(text); end != nil && !strings.Contains(text[:end[0]], "-----BEGIN") {
			text = text[end[1]:]
			n, _ := slices.BinarySearchFunc(breaks, end[1], func(b credshape.Break, at int) int { return b.At - at })
			breaks = breaks[n:]
			for i := range breaks {
				breaks[i].At -= end[1]
			}
		}
	}
	text = credshape.RedactBroken(text, breaks)
	return lastOf(text, tail)
}

// lastOf is outputOf's answer: text's last outputMax characters.
func lastOf(text string, tail bool) (last string, cut, withheld bool) {
	r := []rune(text)
	if len(r) > outputMax {
		return string(r[len(r)-outputMax:]), true, false
	}
	return text, tail, false
}

// plain is text without the terminal's control sequences and the control characters but a new line and
// a tab, and the places in it where one stood, each once.
func plain(text string) (string, []credshape.Break) {
	var (
		b      strings.Builder
		breaks []credshape.Break
	)
	gone := func() {
		if len(breaks) == 0 || breaks[len(breaks)-1].At < b.Len() {
			breaks = append(breaks, credshape.Break{At: b.Len()})
		}
	}
	keep := func(s string) {
		for _, c := range s {
			if c != '\n' && c != '\t' && unicode.IsControl(c) || c != '\n' && unseen(string(c)) != 0 {
				gone()
				continue
			}
			b.WriteRune(c)
		}
	}
	last := 0
	for _, loc := range escapes.FindAllStringIndex(text, -1) {
		keep(text[last:loc[0]])
		gone()
		if one := text[loc[0]:loc[1]]; !usualEscape.MatchString(one) {
			if end := escapeEnd.FindStringSubmatch(one); end != nil {
				breaks[len(breaks)-1].Took += end[1]
			}
		}
		last = loc[1]
	}
	keep(text[last:])
	return b.String(), breaks
}
