import type { Diagnostic, ModelSummary, PinLibraryFix } from '../api/types'

/** The owner string every marker this app sets carries, so it can replace its own. */
export const MARKER_OWNER = 'openscad-check'

/**
 * `monaco.MarkerSeverity` as plain numbers — Hint 1, Info 2, Warning 4, Error 8.
 * Spelled out so this module (and its test) pull no editor in.
 */
const SEVERITY: Record<Diagnostic['severity'], number> = { error: 8, warning: 4, trace: 2 }

export interface EditorMarker {
  severity: number
  message: string
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  source: string
}

/**
 * OpenSCAD reports a line and no column, so a marker spans the line's text: from its
 * first non-space character to its end. A diagnostic that names no line at all — a
 * schema-derivation failure, say — lands on line 1 rather than being dropped.
 */
export function toMarkers(diagnostics: Diagnostic[], source: string): EditorMarker[] {
  const lines = source.split('\n')
  return diagnostics.map((diagnostic) => {
    const line =
      diagnostic.line != null && diagnostic.line >= 1 && diagnostic.line <= lines.length
        ? diagnostic.line
        : 1
    const text = lines[line - 1] ?? ''
    const startColumn = text.length - text.trimStart().length + 1
    return {
      severity: SEVERITY[diagnostic.severity] ?? SEVERITY.error,
      message: diagnostic.message,
      startLineNumber: line,
      startColumn,
      endLineNumber: line,
      endColumn: Math.max(text.length + 1, startColumn + 1),
      source: 'OpenSCAD',
    }
  })
}

/** The editor line a diagnostic's marker is on: its own, or line 1 (`toMarkers`). */
function markerLine(diagnostic: Diagnostic, lines: number): number {
  return diagnostic.line != null && diagnostic.line >= 1 && diagnostic.line <= lines ? diagnostic.line : 1
}

/**
 * #8638 — the "pin this library" quick fixes for the markers Monaco asks about: each
 * marker whose diagnostic (same message, same line) carries a fix.
 */
export function pinActions<M extends Pick<EditorMarker, 'message' | 'startLineNumber'>>(
  markers: readonly M[],
  diagnostics: Diagnostic[],
  source: string,
): { marker: M; fix: PinLibraryFix }[] {
  const lines = source.split('\n').length
  return markers.flatMap((marker) => {
    const found = diagnostics.find(
      (d) => d.fix && d.message === marker.message && markerLine(d, lines) === marker.startLineNumber,
    )
    return found?.fix ? [{ marker, fix: found.fix }] : []
  })
}

/** #8638 — one fix per library, in the order the diagnostics name them. */
export function pinFixes(diagnostics: Diagnostic[]): PinLibraryFix[] {
  const seen = new Map<string, PinLibraryFix>()
  for (const d of diagnostics) if (d.fix && !seen.has(d.fix.name)) seen.set(d.fix.name, d.fix)
  return [...seen.values()]
}

/** #8638 — what the quick fix and the check report's button say. */
export function pinTitle(fix: PinLibraryFix): string {
  return `Pin ${fix.name} ${fix.ref} to this model`
}

/**
 * #8638 — the save `base` after a pin. A pin is a revision of the model that leaves the
 * source as it is, so a save may go on from it, but only when the pin is the one
 * revision since `base`. Anything else in between (another tab's save) keeps `base`,
 * so that save still gets its 409 and the compare view.
 */
export function baseAfterPin(base: string | undefined, record: Pick<ModelSummary, 'version' | 'previous_version'>) {
  return base && record.version && record.previous_version === base ? record.version : base
}
