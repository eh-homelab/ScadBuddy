package tmuxcmd

import (
	"os"
	"path/filepath"
	"strings"
)

// flagTakes is how many values one of Claude Code's options takes.
type flagTakes int

const (
	takesNone     flagTakes = iota
	takesOne                // <value>
	takesOptional           // [value]
	takesMany               // <values...>
)

// launchFlag is what an adopt does with an option the session was started with.
type launchFlag struct {
	takes flagTakes
	// drop leaves it out: the resumed conversation has it already, or it only said which
	// conversation to open.
	drop bool
	// file: each value must be a file or directory that exists. A value that is inline JSON is none,
	// so it is refused: it can hold a secret, and the line is typed into a shell.
	file bool
}

// launchFlags are the options of `claude` an adopt knows (Claude Code 2.1.357's --help and
// https://code.claude.com/docs/en/cli-reference, read 2026-12-23). Claude Code restores the
// model, the name and the permission mode of a resumed session, but not the others
// (https://code.claude.com/docs/en/sessions, "Flags to pass again when you resume").
var launchFlags = map[string]launchFlag{
	"--resume": {takes: takesOptional, drop: true}, "-r": {takes: takesOptional, drop: true},
	"--continue": {drop: true}, "-c": {drop: true},
	"--fork-session": {drop: true},
	"--from-pr":      {takes: takesOptional, drop: true},
	"--teleport":     {takes: takesOptional, drop: true},
	"--session-id":   {takes: takesOne, drop: true},
	"--worktree":     {takes: takesOptional, drop: true}, "-w": {takes: takesOptional, drop: true},
	"--name": {takes: takesOne, drop: true}, "-n": {takes: takesOne, drop: true},
	"--model": {takes: takesOne, drop: true},
	"--debug": {takes: takesOptional, drop: true}, "-d": {takes: takesOptional, drop: true},

	"--dangerously-skip-permissions":       {},
	"--allow-dangerously-skip-permissions": {},
	"--permission-mode":                    {takes: takesOne}, // ResumeFlags keeps only bypassPermissions
	"--strict-mcp-config":                  {},
	"--restricted":                         {},
	"--safe-mode":                          {},
	"--bare":                               {},
	"--disable-slash-commands":             {},
	"--chrome":                             {},
	"--no-chrome":                          {},
	"--ide":                                {},
	"--verbose":                            {},
	"--brief":                              {},
	"--ax-screen-reader":                   {},
	"--allow-account-switch":               {},
	"--exclude-dynamic-system-prompt-sections": {},
	"--remote-control":                         {takes: takesOptional},
	"--rc":                                     {takes: takesOptional},
	"--remote-control-session-name-prefix":     {takes: takesOne},
	"--prompt-suggestions":                     {takes: takesOptional},
	"--agent":                                  {takes: takesOne},
	"--effort":                                 {takes: takesOne},
	"--autocompact":                            {takes: takesOne},
	"--fallback-model":                         {takes: takesOne},
	"--setting-sources":                        {takes: takesOne},
	"--teammate-mode":                          {takes: takesOne},
	"--tools":                                  {takes: takesMany},
	"--allowedTools":                           {takes: takesMany},
	"--allowed-tools":                          {takes: takesMany},
	"--disallowedTools":                        {takes: takesMany},
	"--disallowed-tools":                       {takes: takesMany},
	"--betas":                                  {takes: takesMany},
	"--channels":                               {takes: takesMany},
	"--settings":                               {takes: takesOne, file: true},
	"--agents":                                 {takes: takesOne, file: true},
	"--plugin-dir":                             {takes: takesOne, file: true},
	"--mcp-config":                             {takes: takesMany, file: true},
	"--add-dir":                                {takes: takesMany, file: true},
}

// ResumeFlags are the options to give `claude --resume` so the session reopens as it was started,
// from argv, its process's command line. ok is false when one is not known here, or names a file
// that is not there from cwd: the session would come back without it, so it is not touched.
func ResumeFlags(argv []string, cwd string) (flags []string, ok bool) {
	return resumeFlags(argv, cwd, false)
}

// resumeFlags is ResumeFlags. With abs, the files it names get their full paths, so that the options
// mean the same in another folder than cwd.
func resumeFlags(argv []string, cwd string, abs bool) (flags []string, ok bool) {
	if len(argv) == 0 {
		return nil, false
	}
	args := argv[1:]
	if base := filepath.Base(argv[0]); (base == "node" || base == "bun") && len(args) > 0 {
		args = args[1:] // the script
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break // the prompt follows
		}
		if !strings.HasPrefix(arg, "-") {
			continue // the first prompt, which the conversation holds
		}
		name, inline, hasInline := strings.Cut(arg, "=")
		f, known := launchFlags[name]
		if !known || (hasInline && f.takes == takesNone) {
			return nil, false
		}
		var values []string
		if hasInline {
			values = []string{inline}
		}
		for !hasInline && i+1 < len(args) && f.takes != takesNone {
			next := args[i+1]
			// A required value is taken as it is; an optional or a further one ends at the next option.
			if (f.takes == takesOptional || len(values) > 0) && strings.HasPrefix(next, "-") {
				break
			}
			values = append(values, next)
			i++
			if f.takes != takesMany {
				break
			}
		}
		if len(values) == 0 && (f.takes == takesOne || f.takes == takesMany) {
			return nil, false
		}
		if f.drop || (name == "--permission-mode" && values[0] != "bypassPermissions") {
			continue
		}
		for j, v := range values {
			if !f.file {
				break
			}
			if !exists(v, cwd) {
				return nil, false
			}
			if abs && !filepath.IsAbs(v) {
				values[j] = filepath.Join(cwd, v)
			}
		}
		// As it was given: `--flag=value` keeps a value that starts with a dash one argument.
		if hasInline {
			flags = append(flags, name+"="+values[0])
		} else {
			flags = append(append(flags, name), values...)
		}
	}
	return flags, true
}

func exists(path, cwd string) bool {
	if !filepath.IsAbs(path) {
		path = filepath.Join(cwd, path)
	}
	_, err := os.Stat(path)
	return err == nil
}

// ServerFlags are the options to give `claude --resume` for a session that a `claude remote-control`
// started with args ran. ok is false when one is not known here, such as --sandbox: the session would
// come back with fewer restrictions. A session in a worktree does not run in the server's folder, so the
// files have their full paths.
func ServerFlags(args []string, cwd string) (flags []string, ok bool) {
	rest := []string{"claude"}
	for i := 0; i < len(args); i++ {
		name, _, inline := strings.Cut(args[i], "=")
		switch name {
		case "--create-session-in-dir", "--no-create-session-in-dir":
		case "--spawn", "--capacity", "--debug-file": // They only say how the server itself works.
			if !inline {
				i++
			}
		default:
			rest = append(rest, args[i])
		}
	}
	return resumeFlags(rest, cwd, true)
}
