import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { HistoryIcon, RotateCwIcon } from 'lucide-react'
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { USER_ONLY } from '../../../agent/dom'
import type { SessionHost } from '../../../api/fleetSession'
import { HISTORY_LINES_MAX, MESSAGE_BYTES_MAX, shellTerminalURL, terminalURL, type TerminalFrame, type TerminalRequest } from '../../../api/fleetTerminal'
import { useMediaQuery } from '../../../lib/useMediaQuery'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { REASON_TEXT } from '../TmuxControls'
import { cssOf, parseAnsi } from './ansi'
import { TerminalKeys, type BarKey } from './TerminalKeys'
import { TERMINAL_BG, TERMINAL_FG, terminalColors } from './terminalColors'
import { openLinks } from './terminalLinks'

/**
 * Where the socket is. `dialing`: no frame from core yet. `connecting`: core waits for fleetd to
 * attach the pane. `closed`: core's reason, or the close's code when core sent none.
 * `UNREADABLE` is the page's own reason: core sent a text frame that is not JSON.
 */
const UNREADABLE = 'unreadable-frame'

type Phase = { phase: 'dialing' | 'connecting' | 'open' } | { phase: 'closed'; reason?: string; code?: number }

/** Sends `bytes`, UTF-8 encoded, in binary messages of at most `MESSAGE_BYTES_MAX` bytes while the socket is open. */
function sendBytes(socket: WebSocket | null, bytes: string) {
  if (socket?.readyState !== WebSocket.OPEN) return
  const encoded = new TextEncoder().encode(bytes)
  for (let at = 0; at < encoded.length; at += MESSAGE_BYTES_MAX) socket.send(encoded.subarray(at, at + MESSAGE_BYTES_MAX))
}

function sendFrame(socket: WebSocket | null, frame: TerminalRequest) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
}

/**
 * A paste without control characters but tab, newline and carriage return. xterm.js brackets a
 * paste (`ESC[200~` … `ESC[201~`) when the session asks for it, and does not strip ESC from the
 * text: a clipboard that holds `ESC[201~` would end the bracket and run the rest as typed keys.
 */
function pasteSafe(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}

/**
 * The control byte of Ctrl with `data`, a single typed character: a letter and `@ [ \ ] ^ _` as
 * a terminal maps them, `?` as DEL and a space as NUL; undefined for anything else.
 */
function withCtrl(data: string): string | undefined {
  if (data.length !== 1) return undefined
  if (data === ' ') return '\x00'
  if (data === '?') return '\x7f'
  const code = data.toUpperCase().charCodeAt(0)
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code & 0x1f) : undefined
}

/**
 * What a key of the key bar sends. The arrows follow the cursor key mode the session set
 * (DECCKM): `ESC O` in application mode, `ESC [` otherwise, as a keyboard's arrows do.
 */
function keyBytes(key: BarKey, applicationCursor: boolean): string {
  switch (key) {
    case 'Esc':
      return '\x1b'
    case 'Tab':
      return '\t'
    case 'Ctrl+C':
      return '\x03'
    default:
      return (applicationCursor ? '\x1bO' : '\x1b[') + { Up: 'A', Down: 'B', Right: 'C', Left: 'D' }[key]
  }
}

/** How long after a key or a mouse button in the terminal a copy from tmux may set the clipboard. */
const COPY_MS = 3_000

/**
 * The text of an OSC 52 that sets the clipboard (`<targets>;<base64>`), undefined for one that
 * asks for the clipboard (`?`) or does not decode. The page never answers such a question: the
 * session must not read what the person copied elsewhere.
 */
function copiedText(data: string): string | undefined {
  const base64 = data.slice(data.indexOf(';') + 1)
  if (base64 === '' || base64 === '?') return undefined
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)))
  } catch {
    return undefined
  }
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function statusOf(status: Phase, hostname: string, what: string): { text: string; tone: 'quiet' | 'ok' | 'warn' } {
  switch (status.phase) {
    case 'dialing':
      return { text: `Connecting to ${hostname}`, tone: 'quiet' }
    case 'connecting':
      return { text: `Waiting for fleetd on ${hostname} to attach the pane`, tone: 'quiet' }
    case 'open':
      return { text: `Live: what you type goes to the ${what}`, tone: 'ok' }
    case 'closed':
      if (status.reason === UNREADABLE) return { text: 'The server sent a message the page could not read', tone: 'warn' }
      if (status.reason) return { text: capitalized(REASON_TEXT[status.reason] ?? status.reason), tone: 'warn' }
      return { text: status.code === 1000 ? 'The terminal closed' : `The connection closed (code ${status.code ?? 'unknown'})`, tone: 'warn' }
  }
}

/** #11247 — a session's tmux window on one of its machines. */
export function LiveTerminal({ sessionId, host }: { sessionId: string; host: SessionHost }) {
  const machineId = host.machine_id
  const dial = useCallback((cols: number, rows: number) => terminalURL(sessionId, machineId, cols, rows), [sessionId, machineId])
  return <TerminalSocket dial={dial} hostname={host.hostname} what="session" />
}

/**
 * #11495 — a recorded shell. Its first terminal starts it. `onClosed` hears each close with core's
 * reason, `shell-ended` once the shell is over. `handle` types a snippet into it.
 */
export function ShellTerminal({
  shellId,
  hostname,
  onClosed,
  handle,
}: {
  shellId: string
  hostname: string
  onClosed: (reason: string | undefined) => void
  handle?: React.Ref<TerminalHandle>
}) {
  const dial = useCallback((cols: number, rows: number) => shellTerminalURL(shellId, cols, rows), [shellId])
  return <TerminalSocket dial={dial} hostname={hostname} what="shell" onClosed={onClosed} handle={handle} />
}

/** What a page may do with a terminal it shows. */
export interface TerminalHandle {
  /**
   * Pastes `command` as a person's paste would be, then presses Enter when `run`. Nothing is typed
   * where the terminal is not open (`closed`), or where several lines are only to be filled in
   * (`lines`): a program that does not take a paste as one runs each line as it arrives, and the
   * page cannot tell, since tmux itself always takes one.
   */
  type: (command: string, run: boolean) => 'typed' | 'closed' | 'lines'
}

/**
 * A tmux window as a live terminal (xterm.js, sized to the tab by its fit addon), over core's
 * terminal socket at `dial`. Keys go to it as typed; the size follows the tab.
 * tmux's prefix and the mouse work on the window (fleetd's `internal/terminal/keys.go`), and what a
 * drag copies there reaches the clipboard. A link opens on a click (`openLinks`). "History" reads the pane's scrollback read-only. A
 * closed terminal stays closed until the person presses Reconnect. Where there is a touch screen the key bar
 * adds the keys its keyboard lacks.
 */
function TerminalSocket({
  dial,
  hostname,
  what,
  onClosed,
  handle,
}: {
  dial: (cols: number, rows: number) => string
  hostname: string
  what: string
  onClosed?: (reason: string | undefined) => void
  handle?: React.Ref<TerminalHandle>
}) {
  const closedRef = useRef(onClosed)
  useEffect(() => {
    closedRef.current = onClosed
  }, [onClosed])
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const ctrlRef = useRef(false)
  // Whether core said the terminal is open: core drops the bytes it gets before that.
  const openRef = useRef(false)
  const [ctrl, setCtrlState] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<Phase>({ phase: 'dialing' })
  const [history, setHistory] = useState<{ text?: string } | undefined>()
  const [clipboardProblem, setClipboardProblem] = useState<string | undefined>()
  const coarse = useMediaQuery('(pointer: coarse)')
  // A laptop's or a tablet's first pointer can be a mouse, a trackpad or a pen, beside a touch screen.
  const touch = useMediaQuery('(any-pointer: coarse)')

  const setCtrl = (held: boolean) => {
    ctrlRef.current = held
    setCtrlState(held)
  }

  useEffect(() => {
    const container = containerRef.current!
    const term = new Terminal({
      fontFamily: getComputedStyle(container).fontFamily || 'monospace',
      fontSize: 13,
      theme: { background: TERMINAL_BG, foreground: TERMINAL_FG, cursor: TERMINAL_FG },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    fit.fit()
    termRef.current = term
    const unlink = openLinks(term, container)
    const send = (data: string) => {
      let bytes = data
      if (ctrlRef.current) {
        bytes = withCtrl(data) ?? data
        ctrlRef.current = false
        setCtrlState(false)
      }
      if (openRef.current) sendBytes(socketRef.current, bytes)
    }
    const typed = term.onData(send)
    // An Android keyboard composes each word, and xterm.js sends it only once the word ends. The key
    // bar's Ctrl is for the next letter, so that one is taken as soon as it is composed (#11806).
    const textarea = term.textarea!
    let before = ''
    const composing = () => {
      before = textarea.value
    }
    let taking = false
    const composed = (event: Event) => {
      const { data, isComposing } = event as InputEvent
      if (!ctrlRef.current || !isComposing || !data) return
      event.stopPropagation()
      send(data)
      // The letter is not also to be typed: it leaves the textarea, and the blur ends the composition.
      taking = true
      textarea.value = before
      textarea.blur()
      textarea.focus()
      taking = false
    }
    // A tap on the key bar blurs the textarea, which ends the word. xterm.js empties the textarea on a
    // blur before it reads the word, so the word is sent here.
    let word = ''
    const wordEnded = (event: CompositionEvent) => {
      word = event.data
      setTimeout(() => {
        word = ''
      }, 0)
    }
    const blurred = () => {
      if (word !== '' && !taking) send(word)
      word = ''
    }
    container.addEventListener('beforeinput', composing, true)
    container.addEventListener('input', composed, true)
    container.addEventListener('compositionend', wordEnded, true)
    container.addEventListener('blur', blurred, true)
    const copy = (text: string) =>
      navigator.clipboard.writeText(text).then(
        () => setClipboardProblem(undefined),
        (cause: unknown) => setClipboardProblem(`Could not copy: ${cause instanceof Error ? cause.message : String(cause)}`),
      )
    // Ctrl+V pastes and, with a selection, Ctrl+C copies, as everywhere else in the browser.
    // xterm.js would send both as control characters; Ctrl+C with no selection still goes.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return true
      const letter = event.key.toLowerCase() // Caps Lock gives a capital.
      if (letter === 'v') return false
      if (letter === 'c' && term.hasSelection()) {
        event.preventDefault()
        void copy(term.getSelection())
        term.clearSelection()
        return false
      }
      return true
    })
    // tmux hands a drag's text to the terminal as OSC 52. Every viewer of the pane gets it, so it
    // sets the clipboard only of the page the person has just used.
    let used = -Infinity
    let held = false
    const pressed = (event: Event) => {
      used = performance.now()
      if (event.type === 'pointerdown') held = true
    }
    // A drag may end outside the terminal.
    const released = () => {
      if (held) used = performance.now()
      held = false
    }
    container.addEventListener('keydown', pressed, true)
    container.addEventListener('pointerdown', pressed, true)
    window.addEventListener('pointerup', released, true)
    window.addEventListener('pointercancel', released, true)
    const osc = term.parser.registerOscHandler(52, (data) => {
      const text = copiedText(data)
      if (text !== undefined && performance.now() - used < COPY_MS) void copy(text)
      return true
    })
    // A paste from the keyboard or a menu goes through `pasteSafe` too. This listener runs
    // before xterm.js's own, on its textarea, which then never sees the event.
    const pasted = (event: ClipboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      term.paste(pasteSafe(event.clipboardData?.getData('text/plain') ?? ''))
    }
    container.addEventListener('paste', pasted, true)
    const resized = term.onResize(({ cols, rows }) => sendFrame(socketRef.current, { type: 'resize', cols, rows }))
    // One fit per animation frame, however many size changes the frame saw.
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (frame === 0)
        frame = requestAnimationFrame(() => {
          frame = 0
          fit.fit()
        })
    })
    observer.observe(container)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      container.removeEventListener('paste', pasted, true)
      container.removeEventListener('beforeinput', composing, true)
      container.removeEventListener('input', composed, true)
      container.removeEventListener('compositionend', wordEnded, true)
      container.removeEventListener('blur', blurred, true)
      unlink()
      container.removeEventListener('keydown', pressed, true)
      container.removeEventListener('pointerdown', pressed, true)
      window.removeEventListener('pointerup', released, true)
      window.removeEventListener('pointercancel', released, true)
      osc.dispose()
      typed.dispose()
      resized.dispose()
      term.dispose()
      termRef.current = null
    }
  }, [])

  useEffect(() => {
    const term = termRef.current!
    const socket = new WebSocket(dial(term.cols, term.rows))
    socket.binaryType = 'arraybuffer'
    socketRef.current = socket
    openRef.current = false
    // Once per socket: from core's frame, or from the close where that frame did not come.
    let told = false
    const tell = (reason: string | undefined) => {
      if (!told) closedRef.current?.(reason)
      told = true
    }
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data !== 'string') {
        term.write(new Uint8Array(event.data))
        return
      }
      let frame: TerminalFrame
      try {
        frame = JSON.parse(event.data) as TerminalFrame
      } catch {
        openRef.current = false
        setStatus({ phase: 'closed', reason: UNREADABLE })
        socket.close()
        return
      }
      if (frame.type === 'history') setHistory((was) => (was ? { text: frame.text } : was))
      else if (frame.type !== 'state') return
      else {
        openRef.current = frame.state === 'open'
        if (frame.state === 'closed') {
          setStatus({ phase: 'closed', reason: frame.reason })
          tell(frame.reason)
          return
        }
        // A size change while the socket was not open was not sent: send the size once it is.
        if (frame.state === 'open') sendFrame(socket, { type: 'resize', cols: term.cols, rows: term.rows })
        setStatus({ phase: frame.state })
      }
    }
    socket.onclose = (event) => {
      openRef.current = false
      setStatus((was) => (was.phase === 'closed' ? was : { phase: 'closed', reason: event.reason || undefined, code: event.code }))
      tell(event.reason || undefined)
    }
    return () => {
      socket.onmessage = null
      socket.onclose = null
      socket.close()
      socketRef.current = null
      openRef.current = false
    }
  }, [dial, attempt])

  useImperativeHandle(
    handle,
    () => ({
      type: (command, run) => {
        const term = termRef.current
        if (!term || !openRef.current) return 'closed'
        const text = pasteSafe(command).replace(/[\r\n]+$/, '')
        if (!run && /[\r\n]/.test(text)) return 'lines'
        term.paste(text)
        if (run) sendBytes(socketRef.current, '\r')
        term.focus()
        return 'typed'
      },
    }),
    [],
  )

  const reconnect = () => {
    termRef.current?.reset()
    setStatus({ phase: 'dialing' })
    setAttempt((n) => n + 1)
  }

  const openHistory = () => {
    setHistory({})
    sendFrame(socketRef.current, { type: 'history', lines: HISTORY_LINES_MAX })
  }

  const key = (pressed: BarKey) => {
    setCtrl(false)
    if (openRef.current) sendBytes(socketRef.current, keyBytes(pressed, termRef.current?.modes.applicationCursorKeysMode ?? false))
    termRef.current?.focus()
  }

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText()
      setClipboardProblem(undefined)
      termRef.current?.paste(pasteSafe(text))
    } catch (cause) {
      setClipboardProblem(`Could not read the clipboard: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    termRef.current?.focus()
  }

  const { text, tone } = statusOf(status, hostname, what)
  const open = status.phase === 'open'
  return (
    <div className="flex flex-col gap-2" {...USER_ONLY}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className={cn('text-xs', tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-muted-foreground')}>
          {text}
        </p>
        <div className="flex gap-1.5">
          {status.phase === 'closed' && (
            <Button type="button" variant="outline" size="xs" onClick={reconnect}>
              <RotateCwIcon aria-hidden="true" />
              Reconnect
            </Button>
          )}
          <Button type="button" variant="outline" size="xs" disabled={!open} onClick={openHistory}>
            <HistoryIcon aria-hidden="true" />
            History
          </Button>
        </div>
      </div>
      {/* The padding is on the frame, so the fit addon sizes the terminal by its inner box. */}
      <div
        role="region"
        aria-label={`Live terminal on ${hostname}`}
        className={cn('h-[min(70vh,40rem)] rounded-sb p-2 font-mono transition-opacity', status.phase === 'closed' && 'opacity-60')}
        style={terminalColors}
      >
        <div ref={containerRef} className="h-full w-full overflow-hidden" />
      </div>
      {!coarse && (
        <p className="text-xs text-muted-foreground">
          tmux’s prefix (Ctrl+B unless your tmux.conf changes it) works for {what === 'shell' ? 'scrolling, not for more panes: only this one is recorded' : 'panes, zoom and scrolling'}. The wheel scrolls back and q returns. Drag to copy; hold
          Shift to select as in the browser. Click a link to open it.
        </p>
      )}
      {touch && <TerminalKeys ctrl={ctrl} onCtrl={(held) => (setCtrl(held), termRef.current?.focus())} onKey={key} onPaste={() => void paste()} disabled={!open} />}
      {clipboardProblem && (
        <p role="alert" className="text-xs text-warn">
          {clipboardProblem}
        </p>
      )}
      <HistoryDialog hostname={hostname} history={history} live={open} onClose={() => setHistory(undefined)} />
    </div>
  )
}

/** The pane's scrollback as core's `history` frame answered it, read-only, with its colors. */
function HistoryDialog({
  hostname,
  history,
  live,
  onClose,
}: {
  hostname: string
  history: { text?: string } | undefined
  live: boolean
  onClose: () => void
}) {
  const runs = useMemo(() => parseAnsi(history?.text ?? ''), [history?.text])
  return (
    <Dialog open={history !== undefined} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>History on {hostname}</DialogTitle>
          <DialogDescription>The pane’s scrollback as tmux keeps it, read once. Typing stays in the live terminal.</DialogDescription>
        </DialogHeader>
        {history?.text === undefined ? (
          <p role="status" className="text-sm text-muted-foreground">
            {live ? 'Reading the pane’s history' : 'The terminal closed before the history came.'}
          </p>
        ) : history.text === '' ? (
          <p className="text-sm text-muted-foreground">fleetd could not read the pane’s history.</p>
        ) : (
          <pre
            aria-label={`History of the tmux pane on ${hostname}`}
            className="max-h-[65vh] overflow-auto rounded-sb p-3 font-mono text-xs leading-tight"
            style={terminalColors}
          >
            {runs.map((run, index) => (
              <span key={index} style={cssOf(run.style)}>
                {run.text}
              </span>
            ))}
          </pre>
        )}
      </DialogContent>
    </Dialog>
  )
}
