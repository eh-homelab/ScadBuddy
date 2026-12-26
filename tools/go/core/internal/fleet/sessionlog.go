package fleet

// The session page's reading of a Claude Code transcript (#9414): one JSONL line becomes the
// page's events (a person's message, the assistant's text, a tool call, a tool's result) and the
// facts the touches index keeps (the paths a tool named, the `owner/repo#N` references). Every
// text that leaves here is redacted of known credential shapes (redact.go) and capped. The line
// format is Claude Code's own; the shapes read here were seen in transcripts of 2026-11-29
// (tools/go/core/internal/fleet/testdata/session-transcript.jsonl holds trimmed copies).

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// messageMax caps a person's message and the assistant's text in an event.
	messageMax = 32 << 10
	// resultMax caps a tool's result: the page shows it collapsed.
	resultMax = 2 << 10
	// summaryMax caps a tool call's one-line summary.
	summaryMax = 300
	// editMax caps each side of an edit (its old and new text).
	editMax = 16 << 10
)

// Event is one thing the page shows. Events of one line share its cursor.
type Event struct {
	// Cursor is the position after the line: the next page's `after`.
	Cursor    string  `json:"cursor"`
	Kind      string  `json:"kind"`
	UUID      string  `json:"uuid,omitempty"`
	At        *string `json:"at"`
	Text      string  `json:"text,omitempty"`
	Truncated bool    `json:"truncated,omitempty"`
	// Queued is a person's message typed while the session was busy.
	Queued    bool      `json:"queued,omitempty"`
	ToolUseID string    `json:"tool_use_id,omitempty"`
	Name      string    `json:"name,omitempty"`
	Summary   string    `json:"summary,omitempty"`
	Edits     []Edit    `json:"edits,omitempty"`
	IsError   bool      `json:"is_error,omitempty"`
	Subagent  *Subagent `json:"subagent,omitempty"`
}

// Edit is one change an Edit, MultiEdit, Write or NotebookEdit call asked for, from its input:
// Write's whole content is New with an empty Old.
type Edit struct {
	Path      string `json:"path"`
	Tool      string `json:"tool"`
	Old       string `json:"old"`
	New       string `json:"new"`
	Truncated bool   `json:"truncated,omitempty"`
}

// Subagent is the transcript a tool call's subagent wrote, which the events route reads with
// ?path=.
type Subagent struct {
	AgentID string `json:"agent_id"`
	Path    string `json:"path"`
}

// Touch is one path a tool call named.
type Touch struct {
	Path string
	Tool string
	At   time.Time
}

// Ref is one `owner/repo#N` a line named.
type Ref struct {
	Repo   string
	Number int64
	At     time.Time
}

type block struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
}

type line struct {
	Type      string `json:"type"`
	Subtype   string `json:"subtype"`
	UUID      string `json:"uuid"`
	Timestamp string `json:"timestamp"`
	IsMeta    bool   `json:"isMeta"`
	Message   struct {
		Content json.RawMessage `json:"content"`
	} `json:"message"`
	ToolUseResult json.RawMessage `json:"toolUseResult"`
	Attachment    struct {
		Type   string `json:"type"`
		Prompt string `json:"prompt"`
	} `json:"attachment"`
	PRNumber     int64  `json:"prNumber"`
	PRRepository string `json:"prRepository"`
}

var agentIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,200}$`)

// Parsed is what one line gives: its events, and the touches and references it names.
type Parsed struct {
	Events  []Event
	Touches []Touch
	Refs    []Ref
}

// ParseLine reads one transcript line. A line that is not JSON, or of a type the page does not
// show, gives nothing.
func ParseLine(raw []byte, cursor string) Parsed { return parseLine(raw, cursor, Redact) }

// parseLine is ParseLine with each text as show gives it, before it is cut.
func parseLine(raw []byte, cursor string, show func(string) string) Parsed {
	var l line
	if json.Unmarshal(raw, &l) != nil {
		return Parsed{}
	}
	at, when := lineTime(l.Timestamp)
	ev := func(kind string) Event { return Event{Cursor: cursor, Kind: kind, UUID: l.UUID, At: at} }
	var out Parsed
	refs := func(text string) {
		for _, r := range RefsIn(text) {
			r.At = when
			out.Refs = append(out.Refs, r)
		}
	}
	switch l.Type {
	case "user":
		if l.IsMeta {
			return out
		}
		var text string
		if json.Unmarshal(l.Message.Content, &text) == nil {
			if strings.TrimSpace(text) != "" {
				e := ev("person")
				e.Text, e.Truncated = capText(show, text, messageMax)
				out.Events = append(out.Events, e)
				refs(text)
			}
			return out
		}
		var blocks []block
		if json.Unmarshal(l.Message.Content, &blocks) != nil {
			return out
		}
		agent := agentOf(l.ToolUseResult)
		var texts []string
		for _, b := range blocks {
			switch b.Type {
			case "text":
				texts = append(texts, b.Text)
			case "tool_result":
				e := ev("tool_result")
				e.ToolUseID = b.ToolUseID
				e.IsError = b.IsError
				e.Text, e.Truncated = capText(show, resultText(b.Content), resultMax)
				if agent != "" {
					e.Subagent = &Subagent{AgentID: agent, Path: "subagents/agent-" + agent + ".jsonl"}
				}
				out.Events = append(out.Events, e)
			}
		}
		if joined := strings.Join(texts, "\n"); strings.TrimSpace(joined) != "" {
			e := ev("person")
			e.Text, e.Truncated = capText(show, joined, messageMax)
			out.Events = append(out.Events, e)
			refs(joined)
		}
	case "assistant":
		var blocks []block
		if json.Unmarshal(l.Message.Content, &blocks) != nil {
			return out
		}
		for _, b := range blocks {
			switch b.Type {
			case "text":
				if strings.TrimSpace(b.Text) == "" {
					continue
				}
				e := ev("assistant")
				e.Text, e.Truncated = capText(show, b.Text, messageMax)
				out.Events = append(out.Events, e)
				refs(b.Text)
			case "tool_use":
				e := ev("tool_call")
				e.ToolUseID, e.Name = b.ID, b.Name
				var input map[string]any
				_ = json.Unmarshal(b.Input, &input)
				e.Summary, _ = capText(show, summaryOf(b.Name, input), summaryMax)
				e.Edits = editsOf(show, b.Name, input)
				out.Events = append(out.Events, e)
				for _, p := range pathsOf(b.Name, input) {
					out.Touches = append(out.Touches, Touch{Path: p, Tool: b.Name, At: when})
				}
				if b.Name == "Bash" {
					refs(str(input, "command"))
				}
			}
		}
	case "attachment":
		if l.Attachment.Type == "queued_command" && strings.TrimSpace(l.Attachment.Prompt) != "" {
			e := ev("person")
			e.Queued = true
			e.Text, e.Truncated = capText(show, l.Attachment.Prompt, messageMax)
			out.Events = append(out.Events, e)
		}
	case "system":
		if l.Subtype == "compact_boundary" {
			e := ev("notice")
			e.Text = "The conversation was compacted."
			out.Events = append(out.Events, e)
		}
	case "pr-link":
		if r, ok := refOf(l.PRRepository, l.PRNumber); ok {
			r.At = when
			out.Refs = append(out.Refs, r)
		}
	}
	return out
}

func lineTime(s string) (*string, time.Time) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return nil, time.Time{}
	}
	text := t.UTC().Format("2006-01-02T15:04:05.000Z")
	return &text, t.UTC()
}

// agentOf is the subagent a tool result names (toolUseResult.agentId), "" for none.
func agentOf(raw json.RawMessage) string {
	var r struct {
		AgentID string `json:"agentId"`
	}
	if json.Unmarshal(raw, &r) != nil || !agentIDPattern.MatchString(r.AgentID) {
		return ""
	}
	return r.AgentID
}

// resultText is a tool result's text: a string, or its text blocks; an image is "[image]".
func resultText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []block
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	parts := make([]string, 0, len(blocks))
	for _, b := range blocks {
		switch b.Type {
		case "text":
			parts = append(parts, b.Text)
		case "image":
			parts = append(parts, "[image]")
		}
	}
	return strings.Join(parts, "\n")
}

func str(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

// summaryOf is a tool call's input in one line.
func summaryOf(name string, in map[string]any) string {
	first := func(s string) string {
		s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
		return s
	}
	switch name {
	case "Bash":
		return first(str(in, "command"))
	case "Read", "Edit", "Write", "MultiEdit":
		return str(in, "file_path")
	case "NotebookEdit":
		return str(in, "notebook_path")
	case "Grep":
		if p := str(in, "path"); p != "" {
			return str(in, "pattern") + " in " + p
		}
		return str(in, "pattern")
	case "Glob":
		return str(in, "pattern")
	case "Agent", "Task":
		return str(in, "description")
	case "WebFetch":
		return str(in, "url")
	case "WebSearch":
		return str(in, "query")
	case "TodoWrite":
		todos, _ := in["todos"].([]any)
		return fmt.Sprintf("%d todos", len(todos))
	}
	for _, key := range []string{"description", "command", "path", "query", "url", "name"} {
		if s := str(in, key); s != "" {
			return first(s)
		}
	}
	return ""
}

// editsOf is the changes an editing call asked for, each side as show gives it and capped.
func editsOf(show func(string) string, name string, in map[string]any) []Edit {
	edit := func(path, old, new string) Edit {
		e := Edit{Path: show(path), Tool: name}
		var t1, t2 bool
		e.Old, t1 = capText(show, old, editMax)
		e.New, t2 = capText(show, new, editMax)
		e.Truncated = t1 || t2
		return e
	}
	switch name {
	case "Edit":
		return []Edit{edit(str(in, "file_path"), str(in, "old_string"), str(in, "new_string"))}
	case "Write":
		return []Edit{edit(str(in, "file_path"), "", str(in, "content"))}
	case "NotebookEdit":
		return []Edit{edit(str(in, "notebook_path"), "", str(in, "new_source"))}
	case "MultiEdit":
		list, _ := in["edits"].([]any)
		out := make([]Edit, 0, len(list))
		for _, item := range list {
			m, _ := item.(map[string]any)
			out = append(out, edit(str(in, "file_path"), str(m, "old_string"), str(m, "new_string")))
		}
		return out
	}
	return nil
}

// pathsOf is the paths a call named: a file tool's own, or a Bash command's when they are
// beyond doubt (bashPaths).
func pathsOf(name string, in map[string]any) []string {
	var p string
	switch name {
	case "Read", "Edit", "Write", "MultiEdit":
		p = str(in, "file_path")
	case "NotebookEdit":
		p = str(in, "notebook_path")
	case "Bash":
		return bashPaths(str(in, "command"))
	}
	if p == "" || len(p) > 1024 || !utf8.ValidString(p) {
		return nil
	}
	return []string{p}
}

// fileCommands are the commands whose every operand is a file. Any other command's words are
// not counted: a sed script, a grep pattern or a git ref can look like a path.
var fileCommands = map[string]bool{
	"cat": true, "head": true, "tail": true, "rm": true, "touch": true, "cp": true, "mv": true,
	"wc": true, "diff": true, "mkdir": true, "chmod": true, "stat": true, "less": true,
}

// bashPaths is the paths a Bash command names beyond doubt: the operands of a fileCommands
// command, in a simple command of the line (split at `&&`, `||`, `;`, `|` and new lines), that
// carry no quote, glob, variable, substitution or redirection, and look like a path (a slash
// or a dot in the name).
func bashPaths(command string) []string {
	if len(command) > 64<<10 {
		return nil
	}
	var out []string
	splitter := strings.NewReplacer("&&", "\n", "||", "\n", ";", "\n", "|", "\n")
	for _, simple := range strings.Split(splitter.Replace(command), "\n") {
		words := strings.Fields(simple)
		if len(words) < 2 || !fileCommands[words[0]] {
			continue
		}
		options := true
		for _, w := range words[1:] {
			if options && strings.HasPrefix(w, "-") {
				if w == "--" {
					options = false
				}
				continue
			}
			if strings.ContainsAny(w, "'\"`$*?[]{}<>()~\\=") || !strings.ContainsAny(w, "/.") || len(w) > 1024 {
				continue
			}
			if w == "." || w == ".." || !utf8.ValidString(w) {
				continue
			}
			out = append(out, w)
		}
	}
	return out
}

// refPattern is `owner/repo#N` (GitHub's name rules) or a GitHub issue or pull request URL.
var refPattern = regexp.MustCompile(`(?:\b|github\.com/)([A-Za-z0-9][A-Za-z0-9-]{0,38})/([A-Za-z0-9._-]{1,100})(?:#|/(?:pull|issues)/)([0-9]{1,7})\b`)

// RefsIn is the `owner/repo#N` references a text names, each once.
func RefsIn(text string) []Ref {
	if len(text) > 1<<20 {
		text = text[:1<<20]
	}
	seen := map[string]bool{}
	var out []Ref
	for _, m := range refPattern.FindAllStringSubmatch(text, 200) {
		n, _ := strconv.ParseInt(m[3], 10, 64)
		r, ok := refOf(m[1]+"/"+m[2], n)
		key := fmt.Sprintf("%s#%d", r.Repo, r.Number)
		if ok && !seen[key] {
			seen[key] = true
			out = append(out, r)
		}
	}
	return out
}

var repoPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$`)

func refOf(repo string, number int64) (Ref, bool) {
	repo = strings.TrimSuffix(repo, ".git")
	if !repoPattern.MatchString(repo) || number <= 0 || number > 1<<31-1 {
		return Ref{}, false
	}
	return Ref{Repo: repo, Number: number}, true
}

// capText is text as show gives it, then cut to at most max bytes on a rune boundary.
func capText(show func(string) string, text string, max int) (string, bool) {
	text = show(strings.ToValidUTF8(text, "�"))
	if len(text) <= max {
		return text, false
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut], true
}
