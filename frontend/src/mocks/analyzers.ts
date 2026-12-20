import type {
  AnalysisReport,
  AnalysisRequest,
  AnalyzerDecision,
  AnalyzerDiagnostic,
  AnalyzerFix,
  AnalyzerSource,
  Output,
  ScopeRef,
} from '../api/types'
import { SCOPE_RANK } from '../lib/analyzers'

/**
 * #284 — the mock print analyzers, shaped like `POST /analyzers/run`'s answer
 * (`backend/scadbuddy/analyzers/runner.py` `build_report`, advanced detail). The rules
 * and their sources are the backend's own (`backend/scadbuddy/analyzers/builtin.py`,
 * `sources.py`); the measurements are made up for the keychain.
 */

const ACCESSED = '2026-09-28'
const STUDIO = 'https://github.com/bambulab/BambuStudio/blob/f977235e6d736c4c0b650520ac5a5b72cbfe9244'

export const MESH_DEFECT_SEVERITY: AnalyzerSource = {
  url: 'https://wiki.bambulab.com/en/software/bambu-studio/release/release-note-2-7-1',
  title: 'Bambu Studio V2.7.1 Release Note | Bambu Lab Wiki',
  quote: 'Non‑manifold edges are reported as Error, and open edges as Info.',
  accessed: ACCESSED,
  supports: ['SB1001', 'SB1002'],
}

export const SUPPORT_THRESHOLD_ANGLE: AnalyzerSource = {
  url: `${STUDIO}/src/libslic3r/PrintConfig.cpp#L6005-L6013`,
  title: 'Bambu Studio PrintConfig.cpp: support_threshold_angle',
  quote: 'Support will be generated for overhangs whose slope angle is below the threshold.',
  accessed: ACCESSED,
  supports: ['SB1003', 'support_threshold_angle'],
}

export const PROCESS_COMMON_SUPPORT: AnalyzerSource = {
  url: `${STUDIO}/resources/profiles/BBL/process/fdm_process_common.json#L31`,
  title: 'Bambu Studio fdm_process_common.json (every BBL process preset inherits it)',
  quote: '"enable_support": "0",',
  accessed: ACCESSED,
  supports: ['SB1003', 'enable_support'],
}

export const ANALYZER_CRASH: AnalyzerSource = {
  url: 'https://github.com/eh-homelab/ScadBuddy/issues/284',
  title: '#284 Print analyzers & fixers',
  quote: 'A crashed analyzer is itself a visible diagnostic (`SB0001`), never a silent skip.',
  accessed: ACCESSED,
  supports: ['SB0001'],
}

/** `SB1003` as the backend reports it, with its one fix (an unverified target). */
export const overhangDiagnostic: AnalyzerDiagnostic = {
  id: 'SB1003',
  key: 'SB1003',
  title: 'Overhangs past the support threshold',
  severity: 'info',
  category: 'geometry',
  message:
    "38 mm² of overhang slopes 30° or less from horizontal, where Bambu Studio's default threshold generates support once supports are on.",
  why: "Bambu's process presets generate support below a 30° slope and leave supports off.",
  location: {
    kind: 'mesh',
    bbox: { min: [2, 1, 3], max: [20, 9, 4], size: [18, 8, 1] },
    edges: [],
    edges_truncated: false,
  },
  evidence: [
    { label: 'overhang area at 60° or more below horizontal', value: 38, unit: 'mm²', origin: 'geometry' },
  ],
  sources: [SUPPORT_THRESHOLD_ANGLE, PROCESS_COMMON_SUPPORT],
  fixes: [
    {
      id: 'enable-support',
      title: 'Turn on supports',
      description:
        'Slice with supports on, as a process override over the resolved preset. The threshold angle is left at the preset\'s.',
      changes: [
        {
          target: 'process_overrides',
          setting: 'enable_support',
          base: null,
          base_known: false,
          base_note:
            'Every BBL system process preset inherits "enable_support": "0" from fdm_process_common.json.',
          proposed: '1',
          sources: [PROCESS_COMMON_SUPPORT],
          verified: true,
          to_verify: null,
          outward: true,
        },
      ],
    },
  ],
  slots: [],
  status: 'open',
}

/**
 * `SB1005` with two places, as the mesh check reports a floating start (#10195); the
 * mesh check's report holds it (`features/analyzers.ts` `meshReport`), so a place can be
 * shown on the model (#10230).
 */
export const floatingStartsDiagnostic: AnalyzerDiagnostic = {
  id: 'SB1005',
  key: 'SB1005',
  title: 'Parts of the model start in mid-air',
  severity: 'warning',
  category: 'geometry',
  message: '2 places in the model start in mid-air, with nothing under them to print on.',
  why: 'A layer that starts in mid-air has nothing to stick to, and the slicer prints it into the air.',
  location: {
    kind: 'mesh',
    bbox: { min: [4, 2, 3], max: [16, 6, 5], size: [12, 4, 2] },
    edges: [],
    edges_truncated: false,
    places: [
      { bbox: { min: [4, 2, 3], max: [7, 5, 3.4], size: [3, 3, 0.4] }, centre: [5.5, 3.5, 3], height_mm: 3, area_mm2: 9 },
      { bbox: { min: [12, 3, 4.6], max: [16, 6, 5], size: [4, 3, 0.4] }, centre: [14, 4.5, 4.6], height_mm: 4.6, area_mm2: 12 },
    ],
    places_total: 2,
  },
  evidence: [{ label: 'places that start in mid-air', value: 2, origin: 'geometry' }],
  sources: [MESH_DEFECT_SEVERITY],
  fixes: [],
  slots: [],
  status: 'open',
}

/** `SB1002` on the keychain's second part. */
export const openEdgesDiagnostic: AnalyzerDiagnostic = {
  id: 'SB1002',
  key: 'SB1002:part-2',
  title: 'Open edges',
  severity: 'info',
  category: 'geometry',
  message: 'The Black part (part 2) has 3 open edges.',
  why: 'Measured on the closed per-colour solid ScadBuddy renders for this colour, never on the preview split.',
  location: {
    kind: 'mesh',
    part: 2,
    colour: 'Black',
    edges: [
      { part: 2, colour: 'Black', kind: 'open', faces: 1, start: [0, 0, 0], end: [1, 0, 0] },
      { part: 2, colour: 'Black', kind: 'open', faces: 1, start: [1, 0, 0], end: [1, 1, 0] },
      { part: 2, colour: 'Black', kind: 'open', faces: 1, start: [1, 1, 0], end: [0, 0, 0] },
    ],
    edges_truncated: false,
  },
  evidence: [{ label: 'open edges', value: 3, origin: 'geometry' }],
  sources: [MESH_DEFECT_SEVERITY],
  fixes: [],
  slots: [],
  status: 'open',
}

/** `SB0001`: an analyzer that raised, reported as a finding (`runner.py` `_crashed`). */
export function crashedDiagnostic(analyzer: string, title: string): AnalyzerDiagnostic {
  return {
    id: 'SB0001',
    key: `SB0001:${analyzer}`,
    title: 'An analyzer failed',
    severity: 'warning',
    category: 'analyzer',
    message: `${analyzer} (${title}) failed and did not run: ValueError.`,
    location: { kind: 'analyzer', edges: [], edges_truncated: false },
    evidence: [{ label: 'analyzer', value: analyzer, origin: 'runner' }],
    sources: [ANALYZER_CRASH],
    fixes: [],
    slots: [],
    status: 'open',
  }
}

/** A short stable digest, standing in for the backend's sha256 (`context.configuration_key`). */
export function digest(text: string, length = 16): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b + code, 0x85ebca6b) >>> 0
  }
  const hex = `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`
  return hex.repeat(Math.ceil(length / hex.length)).slice(0, length)
}

/** The material each mock plate slot holds, as `material_keys` spells it. */
export const SLOT_MATERIALS: Record<number, string> = { 1: 'pla', 2: 'petg' }

/** #1753 — a file in Bambuddy's library, judged as any print is. */
export type LibrarySubject = { library_file_id: number }

/** What a report judges: an output, or a library file. */
export type AnalysisSubject = Output | LibrarySubject

function isLibrary(subject: AnalysisSubject): subject is LibrarySubject {
  return 'library_file_id' in subject
}

/** Every scope a decision about this print can be stored at, broadest first (`context.scopes`). */
export function analysisScopes(subject: AnalysisSubject, request: AnalysisRequest): ScopeRef[] {
  const printerId = request.printer_id ?? 1
  const common: ScopeRef[] = [
    { kind: 'global', key: '' },
    ...[...new Set(Object.values(SLOT_MATERIALS))].map((key) => ({
      kind: 'material' as const,
      key,
    })),
    { kind: 'printer', key: 'model:h2c' },
    { kind: 'printer', key: `id:${printerId}` },
  ]
  // A library file has no template: its own prints are its narrowest scope.
  if (isLibrary(subject)) return [...common, { kind: 'print', key: `library:${subject.library_file_id}` }]
  const output = subject
  const values = output.params ?? {}
  const params = JSON.stringify(values, Object.keys(values).sort())
  return [
    ...common,
    { kind: 'template', key: output.slug },
    ...(output.model_version
      ? [{ kind: 'template_version' as const, key: `${output.slug}@${output.model_version}` }]
      : []),
    { kind: 'configuration', key: `${output.slug}#${digest(params)}` },
    { kind: 'print', key: output.id },
  ]
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2, hidden: 3 } as const

/**
 * `scopes` for a finding about `slots` (every slot when empty), as `context.scopes_for`:
 * a material scope applies only when one of those slots is that material.
 */
export function scopesFor(scopes: ScopeRef[], slots: number[]): ScopeRef[] {
  const allowed = new Set(
    Object.entries(SLOT_MATERIALS)
      .filter(([slot]) => slots.length === 0 || slots.includes(Number(slot)))
      .map(([, material]) => material),
  )
  return scopes.filter((scope) => scope.kind !== 'material' || allowed.has(scope.key))
}

/**
 * The decision that decides `diagnostic` at `scopes` (`decisions.resolve`): an enforced
 * one at the broadest scope, else the narrowest, one about this instance beating one
 * about every instance at the same scope. The rank is the scope's position once sorted
 * by kind, so a printer id (listed after the model) outranks the printer's model.
 */
export function resolveDecision(
  diagnostic: AnalyzerDiagnostic,
  decisions: AnalyzerDecision[],
  scopes: ScopeRef[],
): AnalyzerDecision | undefined {
  const ordered = scopes
    .map((scope, index) => ({ scope, index }))
    .sort((a, b) => SCOPE_RANK[a.scope.kind] - SCOPE_RANK[b.scope.kind] || a.index - b.index)
  const ranks = new Map(ordered.map(({ scope }, index) => [`${scope.kind}\u0000${scope.key}`, index]))
  const scopeRank = (decision: AnalyzerDecision) =>
    ranks.get(`${decision.scope.kind}\u0000${decision.scope.key}`) ?? -1
  const specific = (decision: AnalyzerDecision) => Number(decision.instance != null)
  const applicable = decisions.filter(
    (decision) =>
      decision.diagnostic_id === diagnostic.id &&
      (decision.instance == null || decision.instance === diagnostic.key) &&
      scopeRank(decision) >= 0,
  )
  const enforced = applicable.filter((decision) => decision.enforced)
  if (enforced.length > 0) {
    return enforced.sort((a, b) => scopeRank(a) - scopeRank(b) || specific(b) - specific(a))[0]
  }
  return applicable.sort((a, b) => scopeRank(b) - scopeRank(a) || specific(b) - specific(a))[0]
}

/**
 * A test double, not a bundled rule: a verified `print_options` fix, which #461's own
 * tests apply.
 */
export const verifiedFixDiagnostic: AnalyzerDiagnostic = {
  id: 'SB9901',
  key: 'SB9901',
  title: 'A rule with a verified fix',
  severity: 'warning',
  category: 'profile',
  message: 'Timelapse is off for a print worth watching.',
  location: { kind: 'choices', setting: 'timelapse', edges: [], edges_truncated: false },
  evidence: [],
  sources: [ANALYZER_CRASH],
  fixes: [
    {
      id: 'timelapse-on',
      title: 'Record a timelapse',
      description: 'Turn on the queue item\'s timelapse.',
      changes: [
        {
          target: 'print_options',
          setting: 'timelapse',
          base: false,
          base_known: true,
          proposed: true,
          sources: [ANALYZER_CRASH],
          verified: true,
          to_verify: null,
          outward: true,
        },
      ],
    },
  ],
  slots: [],
  status: 'open',
}

/** What an accepted decision is compared against on later runs (`model.diff_digest`). */
export function fixDigest(fix: AnalyzerFix): string {
  return digest(
    JSON.stringify({
      fix: fix.id,
      changes: fix.changes.map((row) => [row.target, row.setting, row.base, row.proposed, row.slot_id]),
    }),
    64,
  )
}

/**
 * What a preview is confirmed against (`model.fingerprint`): the diagnostic, the fix and
 * its diff, the scope, the output, and the base the request resolves to.
 */
export function fixFingerprint(
  subjectId: string,
  diagnosticKey: string,
  fix: AnalyzerFix,
  scope: ScopeRef,
  request: AnalysisRequest,
): string {
  return digest(
    JSON.stringify({
      diagnostic: diagnosticKey,
      digest: fixDigest(fix),
      scope: [scope.kind, scope.key],
      subject: subjectId,
      base: [
        request.printer_id ?? null,
        request.choices ?? null,
        request.plate_id,
        request.filament_plan?.slots ?? [],
      ],
    }),
    64,
  )
}

/** Each diagnostic with the status its decision gives it (`runner.apply_decisions`). */
function decide(
  diagnostics: AnalyzerDiagnostic[],
  decisions: AnalyzerDecision[],
  scopes: ScopeRef[],
): AnalyzerDiagnostic[] {
  return diagnostics.map((diagnostic) => {
    const decision = resolveDecision(diagnostic, decisions, scopesFor(scopes, diagnostic.slots ?? []))
    if (!decision) return diagnostic
    if (decision.kind === 'accept') {
      const fix = diagnostic.fixes?.find((row) => row.id === decision.fix_id)
      // An accepted diff that has since changed is stale, and the finding open again.
      const holds = fix !== undefined && fixDigest(fix) === decision.diff_digest
      return {
        ...diagnostic,
        status: holds ? 'accepted' : 'open',
        decision: { decision, stale: !holds },
      }
    }
    return {
      ...diagnostic,
      status: decision.kind === 'suppress' ? 'suppressed' : 'ignored',
      decision: { decision, stale: false },
    }
  })
}

/** The report for `subject`: `diagnostics` decided, sorted and counted as `build_report` does. */
export function analysisReport(
  subject: AnalysisSubject,
  request: AnalysisRequest,
  diagnostics: AnalyzerDiagnostic[] = [overhangDiagnostic, openEdgesDiagnostic],
  decisions: AnalyzerDecision[] = [],
): AnalysisReport {
  const scopes = analysisScopes(subject, request)
  const sorted = decide(diagnostics, decisions, scopes).sort(
    (left, right) =>
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
      left.key.localeCompare(right.key),
  )
  const open = sorted.filter((row) => row.status === 'open')
  const count = (severity: AnalyzerDiagnostic['severity']) =>
    open.filter((row) => row.severity === severity).length
  const errors = count('error')
  const warnings = count('warning')
  const suggestions = count('info')
  const parts = (
    [
      [errors, 'problem'],
      [warnings, 'warning'],
      [suggestions, 'suggestion'],
    ] as const
  )
    .filter(([n]) => n > 0)
    .map(([n, noun]) => `${n} ${noun}${n === 1 ? '' : 's'}`)
  const nozzles = request.choices?.nozzles ?? []
  return {
    output_id: isLibrary(subject) ? null : subject.id,
    slug: isLibrary(subject) ? null : subject.slug,
    library_file_id: isLibrary(subject) ? subject.library_file_id : null,
    detail: 'advanced',
    summary: {
      headline: parts.length > 0 ? parts.join(', ') : 'Nothing to report',
      errors,
      warnings,
      suggestions,
    },
    diagnostics: sorted,
    accepted_changes: sorted.flatMap((row) => {
      const applied = row.status === 'accepted' ? row.decision?.decision : undefined
      return (applied?.changes ?? []).map((change) => ({
        diagnostic_id: row.id,
        diagnostic_key: row.key,
        fix_id: applied?.fix_id ?? '',
        decision_id: applied?.id ?? '',
        scope: applied?.scope ?? scopes[scopes.length - 1]!,
        change,
      }))
    }),
    skipped: [],
    inputs: (['output', 'geometry', 'plate', 'printer', 'choices', 'filaments', 'inventory'] as const).map(
      (name) => ({ name, available: name !== 'choices' || request.choices != null }),
    ),
    scopes,
    decisions_available: true,
    decisions_reason: null,
    // #10191: a request that repairs the mesh is judged on the repaired one.
    mesh: request.repair_mesh === true ? 'repaired' : 'as_found',
    geometry_pending: false,
    plate_fit_pending: false,
    mesh_skipped: null,
    // #10230: the mocks draw each plate's preview mesh in the model's own frame.
    mesh_frame: { plate: request.plate_id ?? 1, offset: [0, 0, 0] },
    base: {
      printer_id: request.printer_id ?? 1,
      printer_model: 'H2C',
      choices_origin: request.choices ? 'request' : null,
      nozzle_sizes: nozzles.map((nozzle) => nozzle.size),
      high_flow: nozzles.some((nozzle) => nozzle.flow === 'high_flow'),
      printer_preset_name: null,
      process_preset_name: request.choices?.process_name ?? null,
      bed_type: request.choices?.bed_type ?? null,
      plate_id: request.plate_id ?? 1,
      plate_model: 'H2C',
      slots: (request.filament_plan?.slots ?? []).map((slot) => ({
        slot_id: slot.slot_id,
        spool_id: slot.spool_id,
      })),
      copies: request.copies ?? 1,
    },
  }
}
