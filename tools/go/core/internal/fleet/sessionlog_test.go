package fleet

import (
	"bytes"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func parseFile(t *testing.T, name string) []Parsed {
	t.Helper()
	raw, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	var out []Parsed
	for _, line := range bytes.SplitAfter(raw, []byte("\n")) {
		if len(line) > 0 {
			out = append(out, ParseLine(line, "c"))
		}
	}
	return out
}

// A transcript's lines become the page's events, in order: a person's message, the assistant's
// text and tool calls, the tools' results (a subagent's named), a queued message and a notice.
// A meta line, thinking, a snapshot and a broken line give none.
func TestATranscriptBecomesEvents(t *testing.T) {
	var kinds []string
	var events []Event
	for _, p := range parseFile(t, "testdata/session-transcript.jsonl") {
		for _, e := range p.Events {
			kinds = append(kinds, e.Kind+":"+e.Name)
			events = append(events, e)
		}
	}
	want := []string{"person:", "assistant:", "tool_call:Read", "tool_call:Bash", "tool_result:", "tool_result:",
		"tool_call:Edit", "tool_result:", "tool_call:Agent", "tool_result:", "person:", "notice:"}
	if !reflect.DeepEqual(kinds, want) {
		t.Fatalf("kinds %v\nwant  %v", kinds, want)
	}
	if strings.Contains(events[0].Text, "sk-ant-") || !strings.Contains(events[0].Text, Redacted) {
		t.Fatalf("the person's message was not redacted: %q", events[0].Text)
	}
	if *events[0].At != "2026-11-29T23:41:00.000Z" || events[0].UUID != "00000000-0000-4000-8000-000000000001" {
		t.Fatalf("at %v uuid %q", *events[0].At, events[0].UUID)
	}
	if events[3].Summary != "cat /repo/b.txt && sed -n 1p /repo/c.go | head -n 2 notes.md" {
		t.Fatalf("the Bash summary is its first line: %q", events[3].Summary)
	}
	if !events[5].IsError || events[5].Text != "exit 1" || events[5].ToolUseID != "toolu_bash" {
		t.Fatalf("the Bash result: %+v", events[5])
	}
	edit := events[6].Edits
	if len(edit) != 1 || edit[0].Path != "/repo/a.go" || edit[0].Old != "package a\n" ||
		strings.Contains(edit[0].New, "hunter2") {
		t.Fatalf("the edit: %+v", edit)
	}
	sub := events[9].Subagent
	if sub == nil || sub.AgentID != "a1b2c3d4" || sub.Path != "subagents/agent-a1b2c3d4.jsonl" || events[9].ToolUseID != "toolu_agent" {
		t.Fatalf("the agent's result names its transcript: %+v", events[9])
	}
	if !events[10].Queued || events[10].Text != "Also look at the README." {
		t.Fatalf("the queued message: %+v", events[10])
	}
}

// The touches are the file tools' paths and a Bash command's file operands; the references
// are the texts' `owner/repo#N`, a Bash command's, and a pull-request link's.
func TestATranscriptNamesItsTouchesAndReferences(t *testing.T) {
	var touches, refs []string
	for _, p := range parseFile(t, "testdata/session-transcript.jsonl") {
		for _, x := range p.Touches {
			touches = append(touches, x.Tool+" "+x.Path)
		}
		for _, r := range p.Refs {
			refs = append(refs, r.Repo+"#"+strconv.FormatInt(r.Number, 10))
		}
	}
	if want := []string{"Read /repo/a.go", "Bash /repo/b.txt", "Bash notes.md", "Edit /repo/a.go"}; !reflect.DeepEqual(touches, want) {
		t.Fatalf("touches %v, want %v", touches, want)
	}
	if want := []string{"eh-homelab/ScadBuddy#9414", "eh-homelab/clusters#4616", "eh-homelab/ScadBuddy#9500"}; !reflect.DeepEqual(refs, want) {
		t.Fatalf("refs %v, want %v", refs, want)
	}
	var sub []string
	for _, p := range parseFile(t, "testdata/session-subagent.jsonl") {
		for _, x := range p.Touches {
			sub = append(sub, x.Tool+" "+x.Path)
		}
	}
	if want := []string{"Write /repo/new.go"}; !reflect.DeepEqual(sub, want) {
		t.Fatalf("subagent touches %v", sub)
	}
}

// A Bash command's words count as paths only beyond doubt.
func TestBashPathsAreOnlyTheUnambiguousOnes(t *testing.T) {
	for command, want := range map[string][]string{
		"cat a/b.txt":                          {"a/b.txt"},
		"rm -rf build/ && touch x.go":          {"build/", "x.go"},
		"cp -- -odd.txt dst/":                  {"-odd.txt", "dst/"},
		"sed -i 's/a/b/' file.txt":             nil,
		"grep -r foo src/":                     nil,
		"cat \"quoted file.txt\"":              nil,
		"cat $HOME/x.txt *.go":                 nil,
		"cat README":                           nil,
		"wc -l a.go; git add b.go | head c.md": {"a.go", "c.md"},
		"echo hi > out.txt":                    nil,
	} {
		if got := bashPaths(command); !reflect.DeepEqual(got, want) {
			t.Errorf("%q: %v, want %v", command, got, want)
		}
	}
}

func TestRefsInFindsShortFormsAndURLs(t *testing.T) {
	got := RefsIn("see eh-homelab/ScadBuddy#12, https://github.com/a/b/pull/7 and https://github.com/a/b/issues/8; again eh-homelab/ScadBuddy#12; not #5 or a/b#0")
	var keys []string
	for _, r := range got {
		keys = append(keys, r.Repo+"#"+strconv.FormatInt(r.Number, 10))
	}
	if want := []string{"eh-homelab/ScadBuddy#12", "a/b#7", "a/b#8"}; !reflect.DeepEqual(keys, want) {
		t.Fatalf("%v, want %v", keys, want)
	}
}

// Each credential shape is replaced; plain text stays.
func TestRedactStripsCredentialShapes(t *testing.T) {
	for _, secret := range []string{
		"sk-ant-oat01-" + strings.Repeat("x", 40),
		"ghp_" + strings.Repeat("A", 36),
		"github_pat_" + strings.Repeat("B", 40),
		"AKIA" + strings.Repeat("C", 16),
		"xoxb-" + strings.Repeat("1", 20),
		"sbpat_" + strings.Repeat("d", 32),
		"sbsvc_" + strings.Repeat("e", 32),
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
		"-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
	} {
		got := Redact("before " + secret + " after")
		if strings.Contains(got, secret) || got != "before "+Redacted+" after" {
			t.Errorf("%q became %q", secret, got)
		}
	}
	for in, want := range map[string]string{
		"Authorization: Bearer abcdefghijklmnopqrstuvwxyz": "Authorization: Bearer " + Redacted,
		`"password": "correct-horse-battery"`:              `"password": "` + Redacted + `"`,
		"GITHUB_TOKEN=abcdef123456":                        "GITHUB_TOKEN=" + Redacted,
		"max_tokens: 4096":                                 "max_tokens: 4096",
		"plain words about a token":                        "plain words about a token",
	} {
		if got := Redact(in); got != want {
			t.Errorf("%q became %q, want %q", in, got, want)
		}
	}
}

// A text past its cap is cut on a rune boundary and marked.
func TestCapTextCutsOnARune(t *testing.T) {
	text, cut := capText(Redact, strings.Repeat("é", 10), 5)
	if !cut || text != "éé" {
		t.Fatalf("%q %v", text, cut)
	}
}
