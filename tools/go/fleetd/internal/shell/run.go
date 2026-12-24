package shell

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/tmux"
)

const (
	// readSize is the most bytes one read of the terminal takes, so one event of the recording.
	readSize = 32 << 10
	// startTries and startWait bound the tries to take the shell from core: core was there a
	// moment ago, since it asked for the shell.
	startTries = 5
	startWait  = time.Second
	// drainFor is how long the output of a process that ended is still read: a program it left in
	// the background can hold the terminal open.
	drainFor = 300 * time.Millisecond
	// killAfter is how long a stopped process has to end by itself.
	killAfter = 5 * time.Second
)

// Options configure Run.
type Options struct {
	Core Core
	// In and Out are the tmux pane's terminal.
	In, Out *os.File
	// Env is the environment of the shell (os.Environ).
	Env []string
	// Tmux reads the pane's screen after a gap in the recording; nil reads none.
	Tmux tmux.Runner
}

// Run takes the shell from core, runs it in a PTY on the pane's terminal, streams its recording,
// and answers its exit status. It returns once core has the whole recording, or endFor after the
// process ended.
func Run(ctx context.Context, o Options) (int, error) {
	// First, so that what is typed while core answers reaches the shell as it was typed.
	restore := raw(o.In)
	defer restore()
	size := sizeOf(o.In)
	spec, err := start(ctx, o.Core, size)
	if err != nil {
		return 1, err
	}
	shell := loginShell(o.Env)
	cmd := command(shell, spec.Command)
	cmd.Env = childEnv(o.Env)
	head := castHeader{Term: castTerm{Cols: size.Cols, Rows: size.Rows, Type: valueOf(o.Env, "TERM")},
		Command: spec.Command, Env: map[string]string{"SHELL": shell}}
	c := newCast(time.Now, bufferMax, head)

	var stopOnce sync.Once
	var stopped, hungUp = make(chan struct{}), make(chan struct{})
	stop := func() { stopOnce.Do(func() { close(stopped) }) }
	refused := func() {
		fmt.Fprint(o.Out, "\r\nfleetd: ScadBuddy no longer takes this shell's recording, so the shell ends\r\n")
		stop()
	}
	ended := make(chan End, 1)
	var sending sync.WaitGroup
	sending.Go(func() {
		send(ctx, o.Core, c, clock{time.Now, time.After}, ended, stop, refused, func() []byte { return screen(ctx, o) })
	})

	tty, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(size.Cols), Rows: uint16(size.Rows)})
	if err != nil {
		fmt.Fprintf(o.Out, "fleetd: the shell did not start: %v\r\n", err)
		c.add(codeOutput, []byte("fleetd: the shell did not start\r\n"))
		c.finish(127)
		ended <- End{ExitCode: 127, Reason: "exited"}
		sending.Wait()
		return 127, err
	}

	signals := make(chan os.Signal, 8)
	signal.Notify(signals, syscall.SIGWINCH, syscall.SIGHUP, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)
	exited := make(chan struct{})
	var watching sync.WaitGroup
	watching.Go(func() {
		var hup sync.Once
		for {
			select {
			case <-exited:
				return
			case <-stopped:
				endGroup(cmd.Process.Pid, exited)
				return
			case s := <-signals:
				if s == syscall.SIGWINCH {
					if now := sizeOf(o.In); now != size {
						size = now
						_ = pty.Setsize(tty, &pty.Winsize{Cols: uint16(now.Cols), Rows: uint16(now.Rows)})
						c.resize(now.Cols, now.Rows)
					}
					continue
				}
				// tmux ended the pane, or the machine stops: the process goes with it.
				hup.Do(func() {
					close(hungUp)
					watching.Go(func() { endGroup(cmd.Process.Pid, exited) })
				})
			}
		}
	})

	// What is typed: until the terminal or the process ends. The read of the pane's terminal does
	// not end with the process, so nothing waits for this copy.
	go func() {
		buf := make([]byte, readSize)
		for {
			n, err := o.In.Read(buf)
			if n > 0 {
				if spec.RecordInput {
					c.add(codeInput, buf[:n])
				}
				if _, err := tty.Write(buf[:n]); err != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	drained := make(chan struct{})
	go func() {
		defer close(drained)
		buf := make([]byte, readSize)
		for {
			n, err := tty.Read(buf)
			if n > 0 {
				// The pane first: a slow recording never holds back what the person sees.
				_, _ = o.Out.Write(buf[:n])
				c.add(codeOutput, buf[:n])
			}
			if err != nil {
				return
			}
		}
	}()

	code := exitCode(cmd.Wait())
	close(exited)
	select {
	case <-drained:
	case <-time.After(drainFor):
	}
	// A read that still waits ends with this process; what it reads after finish is dropped.
	_ = tty.Close()
	watching.Wait()
	c.finish(code)
	end := End{ExitCode: code, Reason: "exited"}
	select {
	case <-stopped:
		end.Reason = "stopped"
	case <-hungUp:
		end.Reason = "closed"
	default:
	}
	ended <- end
	sent := make(chan struct{})
	go func() {
		sending.Wait()
		close(sent)
	}()
	select {
	case <-sent:
		return code, nil
	case <-time.After(time.Second):
	}
	fmt.Fprint(o.Out, "\r\nfleetd: sending the end of the recording to ScadBuddy\r\n")
	<-sent
	return code, nil
}

// start takes the shell from core, trying again a fault that may pass.
func start(ctx context.Context, core Core, size Size) (Spec, error) {
	for try := 1; ; try++ {
		spec, err := core.Start(ctx, size)
		if err == nil || forGood(err) || try == startTries {
			return spec, err
		}
		select {
		case <-ctx.Done():
			return Spec{}, ctx.Err()
		case <-time.After(startWait):
		}
	}
}

// command is the process: the person's login shell, or command run by it.
func command(shell, command string) *exec.Cmd {
	if command != "" {
		return exec.Command(shell, "-l", "-c", command)
	}
	cmd := exec.Command(shell)
	// A login shell, as a new terminal starts one: its name begins with "-" (bash(1), INVOCATION).
	cmd.Args[0] = "-" + filepath.Base(shell)
	return cmd
}

// loginShell is $SHELL when it is a program, else /bin/sh.
func loginShell(env []string) string {
	s := valueOf(env, "SHELL")
	if st, err := os.Stat(s); filepath.IsAbs(s) && err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
		return s
	}
	return "/bin/sh"
}

func valueOf(env []string, name string) string {
	out := ""
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, name+"="); ok {
			out = v
		}
	}
	return out
}

// childEnv is env without fleetd's own variables.
func childEnv(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if !strings.HasPrefix(kv, "FLEETD_") {
			out = append(out, kv)
		}
	}
	return out
}

// endGroup asks the processes of the shell's session to end, and ends them after killAfter.
// SIGHUP is what a terminal that closes sends, and an interactive shell passes it to its jobs.
func endGroup(pid int, exited <-chan struct{}) {
	_ = syscall.Kill(-pid, syscall.SIGHUP)
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(killAfter):
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
}

// exitCode is a process's status as a shell gives it: 128 plus the signal for one a signal ended.
func exitCode(err error) int {
	var exit *exec.ExitError
	if err == nil {
		return 0
	}
	if !errors.As(err, &exit) {
		return 1
	}
	if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return exit.ExitCode()
}

// sizeOf is f's terminal size, 80 by 24 when it has none.
func sizeOf(f *os.File) Size {
	rows, cols, err := pty.Getsize(f)
	if err != nil || rows < 1 || cols < 1 {
		return Size{Cols: 80, Rows: 24}
	}
	return Size{Cols: cols, Rows: rows}
}

// raw sets f's terminal to pass every byte as typed (cfmakeraw, termios(3)): the PTY of the shell
// does the line editing, the echo and the signals. It answers what puts the old mode back.
func raw(f *os.File) (restore func()) {
	fd := int(f.Fd())
	was, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err != nil {
		return func() {}
	}
	now := *was
	now.Iflag &^= unix.IGNBRK | unix.BRKINT | unix.PARMRK | unix.ISTRIP | unix.INLCR | unix.IGNCR | unix.ICRNL | unix.IXON
	now.Oflag &^= unix.OPOST
	now.Lflag &^= unix.ECHO | unix.ECHONL | unix.ICANON | unix.ISIG | unix.IEXTEN
	now.Cflag &^= unix.CSIZE | unix.PARENB
	now.Cflag |= unix.CS8
	now.Cc[unix.VMIN], now.Cc[unix.VTIME] = 1, 0
	if unix.IoctlSetTermios(fd, unix.TCSETS, &now) != nil {
		return func() {}
	}
	return func() { _ = unix.IoctlSetTermios(fd, unix.TCSETS, was) }
}

// screen is what draws the pane as it is now on a terminal in any state: a reset, the visible
// lines with their colours, and the cursor. It is empty when tmux does not answer.
func screen(ctx context.Context, o Options) []byte {
	pane, ok := paneOfEnv(o.Env)
	if !ok || o.Tmux == nil {
		return nil
	}
	text, err := tmux.Capture(ctx, o.Tmux, pane)
	if err != nil {
		return nil
	}
	out := append([]byte("\x1bc"), bytes.ReplaceAll(bytes.TrimSuffix(text, []byte("\n")), []byte("\n"), []byte("\r\n"))...)
	at, err := o.Tmux.Run(ctx, nil, "-S", pane.Socket, "display-message", "-p", "-t", pane.ID, "#{cursor_x} #{cursor_y}")
	if err != nil {
		return out
	}
	x, y, _ := strings.Cut(strings.TrimSpace(string(at)), " ")
	col, errX := strconv.Atoi(x)
	row, errY := strconv.Atoi(y)
	if errX != nil || errY != nil {
		return out
	}
	return fmt.Appendf(out, "\x1b[%d;%dH", row+1, col+1)
}

// paneOfEnv is the pane TMUX and TMUX_PANE name.
func paneOfEnv(env []string) (tmux.Pane, bool) {
	socket, _, _ := strings.Cut(valueOf(env, "TMUX"), ",")
	id := valueOf(env, "TMUX_PANE")
	return tmux.Pane{Socket: socket, ID: id}, filepath.IsAbs(socket) && strings.HasPrefix(id, "%")
}
