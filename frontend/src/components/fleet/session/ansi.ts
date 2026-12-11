/**
 * #9904 — a tmux pane's text (`tmux capture-pane -p -e`) as styled runs. Only SGR sequences
 * (`ESC [ … m`) style the text; every other escape sequence is dropped. The runs render as React
 * text, never as HTML.
 */

export interface AnsiStyle {
  fg?: string
  bg?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  inverse?: boolean
}

export interface AnsiRun {
  text: string
  style: AnsiStyle
}

/** The 16 base colors, as xterm draws them. */
const BASE = [
  '#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff',
]

/** Color n of the 256-color palette: the base 16, a 6×6×6 cube, then 24 grays. */
export function color256(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 16) return BASE[n]
  if (n < 232) {
    const level = (v: number) => (v === 0 ? 0 : 55 + v * 40)
    const i = n - 16
    return rgb(level(Math.floor(i / 36)), level(Math.floor(i / 6) % 6), level(i % 6))
  }
  const gray = 8 + (n - 232) * 10
  return rgb(gray, gray, gray)
}

const rgb = (r: number, g: number, b: number) => `rgb(${r}, ${g}, ${b})`

/**
 * An extended color (`38;5;n` or `38;2;r;g;b`) at codes[i], and how many codes it used after the
 * 38 or 48.
 */
function extended(codes: number[], i: number): [string | undefined, number] {
  if (codes[i + 1] === 5) return [color256(codes[i + 2] ?? -1), 2]
  if (codes[i + 1] === 2) {
    const [r, g, b] = [codes[i + 2], codes[i + 3], codes[i + 4]]
    const ok = [r, g, b].every((v) => v !== undefined && v >= 0 && v <= 255)
    return [ok ? rgb(r!, g!, b!) : undefined, 4]
  }
  return [undefined, 0]
}

/** style after the SGR parameters params ("" is a reset). */
function applySgr(style: AnsiStyle, params: string): AnsiStyle {
  const codes = params === '' ? [0] : params.split(/[;:]/).map((p) => (p === '' ? 0 : Number(p)))
  let next = { ...style }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!
    if (c === 0) next = {}
    else if (c === 1) next.bold = true
    else if (c === 2) next.dim = true
    else if (c === 3) next.italic = true
    else if (c === 4) next.underline = true
    else if (c === 7) next.inverse = true
    else if (c === 22) next.bold = next.dim = false
    else if (c === 23) next.italic = false
    else if (c === 24) next.underline = false
    else if (c === 27) next.inverse = false
    else if (c >= 30 && c <= 37) next.fg = BASE[c - 30]
    else if (c >= 90 && c <= 97) next.fg = BASE[c - 90 + 8]
    else if (c === 39) next.fg = undefined
    else if (c >= 40 && c <= 47) next.bg = BASE[c - 40]
    else if (c >= 100 && c <= 107) next.bg = BASE[c - 100 + 8]
    else if (c === 49) next.bg = undefined
    else if (c === 38 || c === 48) {
      const [value, used] = extended(codes, i)
      if (c === 38) next.fg = value
      else next.bg = value
      i += used
    }
  }
  return next
}

// An SGR sequence (group 1 its parameters), any other CSI sequence, an OSC sequence ended by BEL
// or ST, a character set's designation, or any other two-byte escape.
// eslint-disable-next-line no-control-regex
const ESCAPE = /\x1b\[([0-9;:]*)m|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[()*+][0-9A-Za-z]|\x1b[@-_]?/g

/** text as styled runs; adjacent runs of one style are one run. */
export function parseAnsi(text: string): AnsiRun[] {
  const runs: AnsiRun[] = []
  let style: AnsiStyle = {}
  const push = (chunk: string) => {
    if (chunk === '') return
    const last = runs[runs.length - 1]
    if (last && last.style === style) last.text += chunk
    else runs.push({ text: chunk, style })
  }
  let at = 0
  for (const match of text.matchAll(ESCAPE)) {
    push(text.slice(at, match.index))
    at = match.index + match[0].length
    if (match[1] !== undefined) style = applySgr(style, match[1])
  }
  push(text.slice(at))
  return runs
}

/** The CSS of a run's style; inverse swaps the colors, with the view's own when one is unset. */
export function cssOf(style: AnsiStyle): React.CSSProperties {
  let fg = style.fg
  let bg = style.bg
  if (style.inverse) [fg, bg] = [bg ?? 'var(--terminal-bg)', fg ?? 'var(--terminal-fg)']
  return {
    color: fg,
    backgroundColor: bg,
    fontWeight: style.bold ? 'bold' : undefined,
    opacity: style.dim ? 0.7 : undefined,
    fontStyle: style.italic ? 'italic' : undefined,
    textDecoration: style.underline ? 'underline' : undefined,
  }
}
