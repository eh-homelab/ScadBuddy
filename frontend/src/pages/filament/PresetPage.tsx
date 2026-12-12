import { ChevronLeftIcon, CircleSlashIcon, GitForkIcon, LayersIcon, Trash2Icon } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { api, ApiError } from '../../api/client'
import type { PrintChoices } from '../../api/types'
import { diffPreset, getPreset, mirrorPreset, problemCode, routeMissing, subjectOf, type PresetDeleted, type PresetDetail, type PresetDiff, type PresetEdited, type PresetKeyChange, type PresetMirror, type PresetSource, type PresetVersion } from '../../api/filamentPresets'
import { QueryBox, type QueryField } from '../../components/search/QueryBox'
import { filamentLinks } from '../../lib/filamentLinks'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { ForkForColoursDialog, type ColoursOutcome } from './ForkForColoursDialog'
import { CopyForm, DeleteDialog, DetachDialog, EditForm, ForkForm, RebaseForm, RestoreDialog, Value, type RestoreTarget } from './PresetForms'
import { expandProcessChanges, PROCESS_OVERRIDES, PROCESS_PREFIX, processValuesOf, splitsProcessValues } from './processValues'
import { PullDialog } from './PullDialog'
import { count } from './plural'
import { BEHIND_TONE, canSendAgain, deletedCopyText, inUseText, OUTCOME_TEXT, printerLabel, sendFailure, WRITES_OFF_TEXT, type WriteFailure } from './presetWrites'

/** The key filter is free text only: it has no keys to complete. */
const NO_KEYS: QueryField[] = []

const SOURCE_LABEL: Record<PresetSource, string> = { '3dfp': '3DFP', bambuddy: 'Bambuddy', manual: 'Manual' }
const MIRROR_LABEL: Record<PresetMirror, string> = { sent: 'Sent to Bambuddy', pending: 'Not sent to Bambuddy yet', failed: 'Send to Bambuddy failed', bambuddy_owned: 'Owned by Bambuddy', none: 'Not sent to Bambuddy' }

/** The Presets tab's process view, where a process preset's page goes back to. */
const PROCESS_PRESETS = `${filamentLinks.presets}?kind=process`

/** Whether the page treats the preset as a process preset: it then shows no mirror state, type, use counts, send again or colour forks. */
const isProcess = (preset: Pick<PresetDetail, 'kind'>) => preset.kind === 'process'

/** The Bambu Studio preset a process preset's document inherits, when it names one. */
function inheritsOf(preset: PresetDetail): string | null {
  const inherits = preset.document?.inherits
  return typeof inherits === 'string' && inherits !== '' ? inherits : null
}

/**
 * The choices the drop read sends: the list of dropped presets does not depend on them, so any
 * choices that resolve do (the server's defaults, one 0.4 mm nozzle).
 */
const DROP_READ_CHOICES: PrintChoices = { nozzles: [{ size: '0.4', flow: 'standard' }], tier: 'standard', bed_type: 'Textured PEI Plate' }

/**
 * Why the native slicer does not offer the process preset `ref` (#10020), read once from the
 * process values read, which lists ScadBuddy's process presets the slicer drops. `null` while it
 * is read, for a preset it offers, for no `ref`, and when the read fails or is not served (a
 * Bambuddy slicer lists none: it applies no ScadBuddy process preset).
 */
function useDropReason(ref: string | null, version: number): string | null {
  const [reason, setReason] = useState<string | null>(null)
  useEffect(() => {
    setReason(null)
    if (ref === null) return
    let live = true
    api.processValues(DROP_READ_CHOICES).then(
      (answer) => {
        const found = answer.own_process_presets_dropped?.find((row) => row.ref === ref)
        if (live && found) setReason(found.reason)
      },
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [ref, version])
  return reason
}

/** What a write's notice says of the mirror after the new version: nothing for a process preset. */
const mirrorNote = (preset: PresetDetail) => (isProcess(preset) ? '' : ` ${MIRROR_LABEL[preset.mirror]}.`)

/** Why the current version's document is not shown (`document_error` of the detail). */
const DOCUMENT_ERROR: Record<string, string> = {
  document_missing: 'The document of this version is not in the store.',
  document_too_large: 'The document of this version is too large to show.',
  document_unreadable: 'The document of this version cannot be read.',
  store_not_configured: 'The blob store is not set up, so the document cannot be read.',
  store_unavailable: 'The blob store did not answer. Reload to try again.',
}

/**
 * Why a behind fork's base changes are not shown (`changes_error`): the base's documents at the
 * pin and now are read, not the fork's own.
 */
function baseChangesError(code: string | null, pin: number | null, now: number): string {
  const which = `The base's document at v${pin} or v${now}`
  if (code === 'document_missing') return `${which} is not in the store.`
  if (code === 'document_too_large') return `${which} is too large to compare.`
  if (code === 'document_unreadable') return `${which} cannot be read.`
  return DOCUMENT_ERROR[code ?? ''] ?? 'The changes of the base cannot be shown.'
}

/** Why a diff failed (its problem `code`). */
const DIFF_ERROR: Record<string, string> = {
  document_missing: 'The document of one of these versions is not in the store.',
  document_too_large: 'The document of one of these versions is too large to compare.',
  document_unreadable: 'The document of one of these versions cannot be read.',
  version_not_found: 'One of these versions does not exist.',
  store_not_configured: 'The blob store is not set up, so versions cannot be compared.',
  store_unavailable: 'The blob store did not answer. Try again.',
}

const diffMessage = (cause: unknown) => {
  const code = problemCode(cause)
  if (code && DIFF_ERROR[code]) return DIFF_ERROR[code]
  return cause instanceof ApiError ? cause.detail : 'The versions could not be compared. Try again.'
}

const date = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/**
 * One side of a changed key. Below `sm` the table stacks each row, so the cell names its side
 * itself; from `sm` up the column header names it and the label is hidden.
 */
function ChangeSide({ side, value }: { side: 'Before' | 'After'; value: unknown }) {
  return (
    <td className="px-2 py-1.5 max-sm:flex max-sm:gap-3 max-sm:px-0 max-sm:py-0.5">
      <span className="w-12 shrink-0 text-muted-foreground sm:hidden">{side}</span>
      <div className="min-w-0">
        <Value value={value} />
      </div>
    </td>
  )
}

/**
 * The keys that changed between two versions: before and after. Each key in `conflicts` is marked.
 * From `sm` up it is a table of fixed columns; below `sm` each row stacks: the key, then Before
 * and After, each labelled.
 */
function ChangesTable({ label, changes, conflicts = [] }: { label: string; changes: PresetKeyChange[]; conflicts?: string[] }) {
  if (changes.length === 0) return <p className="text-[13px] text-muted-foreground">No key changed.</p>
  return (
    <div className="rounded-md border">
      <table aria-label={label} className="w-full text-left text-[13px] max-sm:block sm:table-fixed">
        <thead className="bg-muted/50 text-muted-foreground max-sm:hidden">
          <tr>
            <th scope="col" className="w-[34%] px-2 py-1.5 font-medium">Key</th>
            <th scope="col" className="px-2 py-1.5 font-medium">Before</th>
            <th scope="col" className="px-2 py-1.5 font-medium">After</th>
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {changes.map((change) => (
            <tr key={change.key} className={cn('border-t align-top max-sm:block max-sm:px-2.5 max-sm:py-2 max-sm:first:border-t-0', conflicts.includes(change.key) && 'bg-primary/5')}>
              <th scope="row" className="px-2 py-1.5 font-mono font-normal max-sm:block max-sm:px-0 max-sm:pt-0 max-sm:pb-1 max-sm:font-medium">
                <span className="[overflow-wrap:anywhere]">{change.key}</span>
                {conflicts.includes(change.key) && (
                  <Badge variant="outline" className={cn(BEHIND_TONE, 'ml-2 font-sans font-normal')} title="You set this key, and the base changed it. The pull asks which value to keep.">
                    Conflict
                  </Badge>
                )}
              </th>
              <ChangeSide side="Before" value={change.before} />
              <ChangeSide side="After" value={change.after} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

type DiffResult = { diff: PresetDiff } | { error: string }

/** Every diff the page asks for, by `from:to`: one request for a pair, whoever asks for it. */
function useDiffCache(id: number) {
  const [results, setResults] = useState<Map<string, DiffResult>>(new Map())
  const asked = useRef(new Set<string>())
  const ask = useCallback(
    (from: number, to: number) => {
      const key = `${from}:${to}`
      if (asked.current.has(key)) return
      asked.current.add(key)
      diffPreset(id, from, to).then(
        (diff) => setResults((was) => new Map(was).set(key, { diff: { ...diff, changes: expandProcessChanges(diff.changes) } })),
        (cause: unknown) => {
          asked.current.delete(key)
          setResults((was) => new Map(was).set(key, { error: diffMessage(cause) }))
        },
      )
    },
    [id],
  )
  /** Ask again for a pair that failed: its message goes, "Loading changes…" shows, and one new request goes out. */
  const retry = useCallback(
    (from: number, to: number) => {
      setResults((was) => {
        const next = new Map(was)
        next.delete(`${from}:${to}`)
        return next
      })
      ask(from, to)
    },
    [ask],
  )
  return { results, ask, retry }
}

type Diffs = ReturnType<typeof useDiffCache>

/**
 * The ref of the base a version followed: the server's `ref` when it is the preset's base now. A
 * version row carries only the id, so a base the preset followed before a re-base is `sb-<id>`.
 */
const baseRefOf = (preset: PresetDetail, baseId: number) => (preset.base?.id === baseId ? preset.base.ref : `sb-${baseId}`)

/** What restoring `version` does to the preset's pin: a restore brings the version's pin back with its settings. */
function restorePinNote(preset: PresetDetail, version: PresetVersion): string | null {
  if (version.base_id === null) return preset.base ? `It no longer follows ${preset.base.ref}.` : null
  if (version.base_id === preset.base?.id && version.base_version === preset.base_version) return null
  return `It follows ${baseRefOf(preset, version.base_id)} at v${version.base_version} again.`
}

/** How many versions show their changed keys at first, and how many more each "Show more" adds. */
const PAGE = 10

/** A short hash after the word that says what it names, the whole hash in the title. */
function ShortHash({ what, hash, digits, title }: { what: string; hash: string; digits: number; title: string }) {
  return (
    <span className="text-muted-foreground">
      {`${what} `}
      <span className="font-mono text-[12px] text-foreground/80" title={title}>
        {hash.slice(0, digits)}
      </span>
    </span>
  )
}

/** A version's commit: its first 7 hex digits as text (there is no commit page to link to), the whole sha in the title. */
function Commit({ commit }: { commit: string | null }) {
  if (commit === null) return <span className="text-muted-foreground">Not committed yet</span>
  return <ShortHash what="commit" hash={commit} digits={7} title={commit} />
}

/** A version's document: the first 8 hex digits of its sha256, named, so it does not read as a second commit. */
function DocumentHash({ sha256 }: { sha256: string }) {
  return <ShortHash what="document" hash={sha256} digits={8} title={`Document sha256 ${sha256}`} />
}

/** A version's commit message: the subject on its own line, then the rest of the message as written. */
function Message({ message }: { message: string }) {
  const subject = subjectOf(message)
  const rest = message.slice(message.indexOf('\n') + 1).replace(/^\s*\n/, '')
  return (
    <div className="mt-1.5 flex flex-col gap-0.5 text-[13px]">
      <p className="break-words">{subject}</p>
      {message.includes('\n') && rest.trim() !== '' && <p className="break-words whitespace-pre-wrap text-muted-foreground">{rest}</p>}
    </div>
  )
}

/**
 * The keys each version changed from the one before it, with its commit and message. A version
 * that cannot be diffed shows why, and the rest still show. `onRestore` is given for a manual
 * preset only, and each version but the current one offers it.
 */
function Versions({ preset, diffs, onRestore, off }: { preset: PresetDetail; diffs: Diffs; onRestore?: (version: PresetVersion) => void; off: boolean }) {
  const [limit, setLimit] = useState(PAGE)
  const versions = useMemo(() => [...preset.versions].sort((a, b) => b.version - a.version), [preset.versions])
  const shown = useMemo(() => versions.slice(0, limit), [versions, limit])
  const { ask } = diffs
  useEffect(() => {
    shown.forEach((one, at) => {
      const before = versions[at + 1]
      if (before) ask(before.version, one.version)
    })
  }, [shown, versions, ask])
  return (
    <section aria-labelledby="preset-versions" className="flex flex-col gap-2">
      <h2 id="preset-versions" className="text-sm font-semibold">Versions</h2>
      <ol aria-label="Versions" className="flex flex-col gap-2">
        {shown.map((one, at) => {
          const before = versions[at + 1]
          const result = before ? diffs.results.get(`${before.version}:${one.version}`) : undefined
          return (
            <li key={one.version} className="rounded-md border p-3">
              <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[13px]">
                    <span className="font-semibold tabular-nums">{`v${one.version}`}</span>
                    {one.version === preset.version && <span className="text-muted-foreground">Current</span>}
                    <span className="text-muted-foreground">{date(one.made_at)}</span>
                    {one.made_by && <span className="text-muted-foreground">{`by ${one.made_by}`}</span>}
                    <Commit commit={one.commit} />
                    <DocumentHash sha256={one.sha256} />
                    {one.base_id !== null && (
                      <span className="inline-flex items-center gap-1 text-muted-foreground" title={`This version follows ${baseRefOf(preset, one.base_id)} at v${one.base_version}`}>
                        <GitForkIcon aria-hidden className="size-3" />
                        {`${baseRefOf(preset, one.base_id)} v${one.base_version}`}
                      </span>
                    )}
                    {one.pulled && <Badge variant="secondary" className="font-normal">pulled</Badge>}
                  </div>
                  {one.message !== null && <Message message={one.message} />}
                </div>
                {onRestore && one.version !== preset.version && (
                  <Button type="button" variant="outline" size="sm" disabled={off} aria-label={`Restore this version, v${one.version}`} onClick={() => onRestore(one)}>
                    Restore this version
                  </Button>
                )}
              </div>
              <div className="mt-2">
                {!before ? (
                  <p className="text-[13px] text-muted-foreground">First version.</p>
                ) : !result ? (
                  <p className="text-[13px] text-muted-foreground">Loading changes…</p>
                ) : 'error' in result ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-[13px] text-warn">{result.error}</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => diffs.retry(before.version, one.version)}>
                      Try again
                    </Button>
                  </div>
                ) : result.diff.changes.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">No key changed.</p>
                ) : (
                  <ul aria-label={`Keys changed in v${one.version}`} className="flex flex-wrap gap-1.5">
                    {result.diff.changes.map((change) => (
                      <li key={change.key} className="rounded border bg-muted/40 px-1.5 py-0.5 font-mono text-[12px]">
                        {change.key}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          )
        })}
      </ol>
      {versions.length > limit && (
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => setLimit(limit + PAGE)}>
            Show more
          </Button>
        </div>
      )}
    </section>
  )
}

function VersionSelect({ label, value, versions, onChange }: { label: string; value: number; versions: number[]; onChange: (version: number) => void }) {
  return (
    <div className="flex items-center gap-2 text-[13px]">
      <span aria-hidden="true">{label}</span>
      <Select value={String(value)} onValueChange={(next) => onChange(Number(next))}>
        <SelectTrigger aria-label={label} className="h-7 w-auto text-[13px] tabular-nums">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {versions.map((n) => (
            <SelectItem key={n} value={String(n)} className="tabular-nums">{`v${n}`}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

function Compare({ preset, diffs }: { preset: PresetDetail; diffs: Diffs }) {
  const numbers = useMemo(() => preset.versions.map((one) => one.version).sort((a, b) => a - b), [preset.versions])
  const [to, setTo] = useState(preset.version)
  // The newest version before the current one: version numbers may have gaps.
  const [from, setFrom] = useState(numbers.filter((n) => n < preset.version).pop() ?? preset.version)
  const key = `${from}:${to}`
  const same = from === to
  const { ask } = diffs

  useEffect(() => {
    if (from !== to) ask(from, to)
  }, [ask, from, to])

  const result = diffs.results.get(key)

  return (
    <section aria-labelledby="preset-compare" className="flex flex-col gap-2">
      <h2 id="preset-compare" className="text-sm font-semibold">Compare versions</h2>
      {numbers.length < 2 ? (
        <p className="text-[13px] text-muted-foreground">This preset has one version. There is nothing to compare.</p>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <VersionSelect label="From" value={from} versions={numbers} onChange={setFrom} />
            <VersionSelect label="To" value={to} versions={numbers} onChange={setTo} />
          </div>
          {same ? (
            <p className="text-[13px] text-muted-foreground">Pick two different versions.</p>
          ) : !result ? (
            <p className="text-[13px] text-muted-foreground">Loading changes…</p>
          ) : 'error' in result ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-[13px] text-warn">{result.error}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => diffs.retry(from, to)}>
                Try again
              </Button>
            </div>
          ) : (
            <ChangesTable label={`Changed keys, v${from} to v${to}`} changes={result.diff.changes} />
          )}
        </div>
      )}
    </section>
  )
}

/** A fork's mark of one key: "own", or the base and version it comes from. `field` is the key as `own_keys` names it. */
function OwnCell({ own, field, inherited }: { own: Set<string>; field: string; inherited: string | null }) {
  return (
    <td className="w-px px-2 py-1.5 text-right whitespace-nowrap">
      {own.has(field) ? <Badge variant="outline" className="font-normal">own</Badge> : <span className="text-muted-foreground">{inherited}</span>}
    </td>
  )
}

/**
 * A filament preset's process values (#9992): one row for each key of `process_overrides`, marked
 * on a fork by its dotted key. The filter of the document narrows them too.
 */
function ProcessValues({ values, query, own, inherited, onAdd }: { values: [string, unknown][]; query: string; own: Set<string> | null; inherited: string | null; onAdd?: () => void }) {
  const needle = query.toLowerCase()
  const shown = needle ? values.filter(([key]) => key.toLowerCase().includes(needle)) : values
  return (
    <div className="flex flex-col gap-1.5 pb-2">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h3 className="text-[13px] font-semibold">Process values</h3>
        {values.length > 0 && <span className="text-[13px] text-muted-foreground tabular-nums">{needle ? `${shown.length} of ${count(values.length, 'value')}` : count(values.length, 'value')}</span>}
      </div>
      <p className="max-w-prose text-[13px] text-muted-foreground">
        Bambu Studio process settings for prints that ScadBuddy slices while the print dialog's “Apply filament process values” is on. A setting a part can take goes on the parts this filament prints. Any other setting applies to the whole plate, which takes the most careful value of its filaments. A value the print dialog or the template sets wins.
      </p>
      {values.length === 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <p className="text-[13px] text-muted-foreground">This preset sets no process values.</p>
          {onAdd && (
            <Button type="button" variant="outline" size="sm" onClick={onAdd}>
              Add a process value
            </Button>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table aria-label="Process values" className="w-full text-left text-[13px]">
            <tbody>
              {shown.map(([key, value]) => (
                <tr key={key} className="border-t first:border-t-0 align-top">
                  <th scope="row" className="w-1/3 px-2 py-1.5 font-mono font-normal break-all">{key}</th>
                  <td className="px-2 py-1.5"><Value value={value} /></td>
                  {own && <OwnCell own={own} field={PROCESS_PREFIX + key} inherited={inherited} />}
                </tr>
              ))}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={own ? 3 : 2} className="px-2 py-3 text-muted-foreground">{`No process value matches “${query}”.`}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** `onAddProcess` opens the edit at an empty process value row: unset when the preset cannot be edited or writes are off. */
function Document({ preset, onAddProcess }: { preset: PresetDetail; onAddProcess?: () => void }) {
  const [filter, setFilter] = useState('')
  const own = useMemo(() => (preset.own_keys === null ? null : new Set(preset.own_keys)), [preset.own_keys])
  const inherited = preset.base && `from ${preset.base.ref} v${preset.base_version}`
  const split = preset.document !== null && splitsProcessValues(preset, preset.document)
  const entries = useMemo(
    () => Object.entries(preset.document ?? {}).filter(([key]) => !(split && key === PROCESS_OVERRIDES)).sort(([a], [b]) => a.localeCompare(b)),
    [preset.document, split],
  )
  const processValues = useMemo(() => (split ? processValuesOf(preset.document!) : []), [preset.document, split])
  const needle = filter.trim().toLowerCase()
  const shown = needle ? entries.filter(([key]) => key.toLowerCase().includes(needle)) : entries
  const processMatches = needle !== '' && processValues.some(([key]) => key.toLowerCase().includes(needle))
  const parent = isProcess(preset) ? inheritsOf(preset) : null
  return (
    <section aria-label="Document" className="flex flex-col gap-2">
      <h2 className="text-sm font-semibold">{`Document, v${preset.version}`}</h2>
      {parent && preset.document !== null && (
        <p className="text-[13px] text-muted-foreground">{`The slice reads each key this document does not set from ${parent} and the Bambu presets it inherits. The print dialog's “Slicer settings” lists every value.`}</p>
      )}
      {preset.document === null ? (
        <p className="text-[13px] text-warn">{DOCUMENT_ERROR[preset.document_error ?? ''] ?? 'The document cannot be shown.'}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <div className="w-full sm:w-72">
              <QueryBox label="Filter keys" placeholder="Filter keys" value={filter} fields={NO_KEYS} onChange={(text) => setFilter(text)} />
            </div>
            <span className="text-[13px] text-muted-foreground tabular-nums">{needle ? `${shown.length} of ${entries.length} keys` : `${entries.length} keys`}</span>
          </div>
          {split && <ProcessValues values={processValues} query={filter.trim()} own={own} inherited={inherited} onAdd={onAddProcess} />}
          {split && <h3 className="text-[13px] font-semibold">Bambu Studio keys</h3>}
          <div className="overflow-x-auto rounded-md border">
            <table aria-label="Document keys" className="w-full text-left text-[13px]">
              <tbody>
                {shown.map(([key, value]) => (
                  <tr key={key} className="border-t first:border-t-0 align-top">
                    <th scope="row" className="w-1/3 px-2 py-1.5 font-mono font-normal break-all">{key}</th>
                    <td className="px-2 py-1.5"><Value value={value} /></td>
                    {own && <OwnCell own={own} field={key} inherited={inherited} />}
                  </tr>
                ))}
                {shown.length === 0 && !processMatches && (
                  <tr>
                    <td colSpan={own ? 3 : 2} className="px-2 py-3 text-muted-foreground">{entries.length === 0 ? 'The document has no keys.' : `No key matches “${filter.trim()}”.`}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  )
}

/** A fork that is behind: what changed in its base since the pin, its conflicts marked, and the pull. */
function BaseChanges({ preset, off, onPull }: { preset: PresetDetail; off: boolean; onPull: () => void }) {
  const base = preset.base!
  return (
    <section aria-labelledby="preset-base-changes" className="flex flex-col gap-2 rounded-md border border-primary/30 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="preset-base-changes" className="text-sm font-semibold">Base changes</h2>
        <span className="text-[13px] text-muted-foreground tabular-nums">{`${base.ref} is at v${base.version}. This fork follows v${preset.base_version}.`}</span>
      </div>
      {preset.changes === null ? (
        <p className="text-[13px] text-warn">{baseChangesError(preset.changes_error, preset.base_version, base.version)}</p>
      ) : (
        <ChangesTable label={`Changes in ${base.ref} since v${preset.base_version}`} changes={preset.changes} conflicts={preset.conflicts ?? []} />
      )}
      <div>
        <Button type="button" size="sm" disabled={off || preset.source !== 'manual'} onClick={onPull}>
          {`Pull v${base.version}`}
        </Button>
      </div>
    </section>
  )
}

/** The forks that follow this preset, each linked, with the ones behind marked. */
function Forks({ preset }: { preset: PresetDetail }) {
  return (
    <section aria-labelledby="preset-forks" className="flex flex-col gap-2">
      <h2 id="preset-forks" className="text-sm font-semibold">Forks</h2>
      <ul className="flex flex-col gap-1 text-[13px]">
        {preset.forks.map((fork) => (
          <li key={fork.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <GitForkIcon aria-hidden className="size-3.5 text-muted-foreground" />
            <Link to={filamentLinks.preset(fork.id)} className="font-medium underline-offset-4 hover:underline">
              {fork.name}
            </Link>
            <span className="font-mono text-[12px] text-muted-foreground">{fork.ref}</span>
            <span className="text-muted-foreground tabular-nums">{`follows v${fork.base_version}`}</span>
            {fork.behind && (
              <Badge variant="outline" className={cn(BEHIND_TONE, 'font-normal')} title={`This preset is at v${preset.version}. The fork follows v${fork.base_version}.`}>
                Behind
              </Badge>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** The page around a preset. `process` sends the back link to the process presets. */
function Shell({ process = false, children }: { process?: boolean; children: React.ReactNode }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <Link to={process ? PROCESS_PRESETS : filamentLinks.presets} className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> {process ? 'Process presets' : 'Presets'}
        </Link>
        {children}
      </div>
    </div>
  )
}

type Load =
  | { state: 'loading' }
  | { state: 'off' }
  | { state: 'missing' }
  | { state: 'error'; message: string }
  | { state: 'ready'; preset: PresetDetail }
  | { state: 'deleted'; preset: PresetDetail; deleted: PresetDeleted }

type Notice = { text: string; tone: 'ok' | 'warn' }

/** Copy, edit, restore, send again and delete. Each says what happened in the notice below the buttons. */
function Actions({
  preset,
  onPreset,
  onDeleted,
  reload,
  off,
  onOff,
  restoring,
  onRestoreClose,
  pulling,
  onPullClose,
  panel,
  setPanel,
  focusProcess,
}: {
  preset: PresetDetail
  onPreset: (next: PresetDetail) => void
  /** #10123: the delete landed, and the page says so in place of the preset. */
  onDeleted: (deleted: PresetDeleted) => void
  reload: () => void
  off: boolean
  onOff: () => void
  /** The open form; the page holds it so the document's "Add a process value" can open the edit. */
  panel: Panel
  setPanel: (next: Panel) => void
  /** Passed to the edit form: each new value focuses its empty process value row. */
  focusProcess: number
  /** The version a person chose to restore: the confirm is open while it is set. */
  restoring: RestoreTarget | null
  onRestoreClose: () => void
  /** The pull dialog is open. */
  pulling: boolean
  onPullClose: () => void
}) {
  const navigate = useNavigate()
  const [dialog, setDialog] = useState<'detach' | 'rebase' | 'colours' | 'delete' | null>(null)
  const inUseId = useId()
  const closeDialog = () => setDialog(null)
  // The base a detach leaves, kept from its opening: a reload after a 503 may show the preset detached.
  const detachFrom = useRef('')
  // What "Fork for colours" reported as it closed, kept in the notice when writes go off mid-run.
  const coloursReport = useRef<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [sending, setSending] = useState(false)
  // A restore closes its confirm, whose opener may be gone with the old version list: the
  // focus goes to the notice that says what the restore did.
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const [focusNotice, setFocusNotice] = useState(0)
  useEffect(() => {
    if (focusNotice > 0) noticeRef.current?.focus()
  }, [focusNotice])

  const writesOff = () => {
    onOff()
    setPanel(null)
    setDialog(null)
    onRestoreClose()
    onPullClose()
    setNotice({ text: WRITES_OFF_TEXT, tone: 'warn' })
  }

  const sendAgain = async () => {
    setSending(true)
    setNotice(null)
    try {
      const result = await mirrorPreset(preset.id)
      if (result.preset.version !== preset.version) reload()
      else onPreset({ ...preset, ...result.preset })
      setNotice({ text: OUTCOME_TEXT[result.outcome], tone: result.outcome === 'failed' ? 'warn' : 'ok' })
    } catch (cause) {
      const failure = sendFailure(cause)
      if (failure.off) writesOff()
      else setNotice({ text: failure.text, tone: 'warn' })
    } finally {
      setSending(false)
    }
  }

  /** A write a confirm made: the page shows the new preset and says what changed, with the focus on the notice. */
  const landed = (edited: PresetEdited, text: string) => {
    closeDialog()
    onPreset(edited.preset)
    setNotice({ text: edited.changed ? `${text} as v${edited.preset.version}.${mirrorNote(edited.preset)}` : 'Nothing changed. No new version was made.', tone: 'ok' })
    setFocusNotice((was) => was + 1)
  }
  const confirmMoved = (failure: WriteFailure) => {
    closeDialog()
    setNotice({ text: failure.text, tone: 'warn' })
    setFocusNotice((was) => was + 1)
    reload()
  }

  /** What "Fork for colours" made and which types it did not bind; nothing when it did neither. */
  const coloursNotice = ({ forks, unbound }: ColoursOutcome): string | null => {
    if (forks.length === 0 && unbound.length === 0) return null
    const made = `Made ${count(forks.length, 'fork')}.`
    if (unbound.length === 0) return `${made} Each type slices with its own fork on the ${preset.printer_model} with the ${preset.nozzle_diameter} mm nozzle.`
    return `${made} ${unbound.length === 1 ? 'This type is' : 'These types are'} not bound to a fork: ${unbound.join(', ')}.`
  }

  const manual = preset.source === 'manual'
  // #10123: a preset something uses cannot be deleted; the button says what uses it.
  const inUse = inUseText(preset)
  // A colour fork binds a spool type, which a process preset never is.
  const coloursOffered = !isProcess(preset) && preset.printer_model !== null && preset.nozzle_diameter !== null
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={off} aria-expanded={panel === 'copy'} onClick={() => setPanel(panel === 'copy' ? null : 'copy')}>
          Make a copy
        </Button>
        {manual && (
          <Button type="button" variant="outline" size="sm" disabled={off || preset.document === null} aria-expanded={panel === 'edit'} onClick={() => setPanel(panel === 'edit' ? null : 'edit')}>
            Edit
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" disabled={off} aria-expanded={panel === 'fork'} onClick={() => setPanel(panel === 'fork' ? null : 'fork')}>
          <GitForkIcon aria-hidden className="size-3.5" />
          Fork
        </Button>
        {coloursOffered && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={off}
            onClick={() => {
              coloursReport.current = null
              setPanel(null)
              setDialog('colours')
            }}
          >
            Fork for colours…
          </Button>
        )}
        {manual && (
          <Button type="button" variant="outline" size="sm" disabled={off} onClick={() => {
              setPanel(null)
              setDialog('rebase')
            }}>
            Re-base…
          </Button>
        )}
        {manual && preset.base && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={off}
            onClick={() => {
              detachFrom.current = preset.base?.ref ?? ''
              setDialog('detach')
            }}
          >
            Detach
          </Button>
        )}
        {!isProcess(preset) && canSendAgain(preset) && (
          <Button type="button" variant="outline" size="sm" disabled={off || sending} onClick={sendAgain}>
            Send again
          </Button>
        )}
        {!manual && <span className="text-[13px] text-muted-foreground">Only a manual preset can be edited. Make a copy first.</span>}
        {manual && preset.document === null && <span className="text-[13px] text-muted-foreground">The document is not in the store, so this preset cannot be edited.</span>}
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="ml-auto"
          disabled={off || inUse !== null}
          aria-describedby={inUse ? inUseId : undefined}
          onClick={() => {
            setPanel(null)
            setDialog('delete')
          }}
        >
          <Trash2Icon aria-hidden className="size-3.5" />
          Delete…
        </Button>
      </div>
      {inUse && (
        <p id={inUseId} className="ml-auto max-w-[60ch] text-right text-pretty text-[13px] text-muted-foreground">
          {inUse}
        </p>
      )}
      {notice && (
        <p ref={noticeRef} tabIndex={-1} role={notice.tone === 'warn' ? 'alert' : 'status'} className={cn('text-[13px] outline-none', notice.tone === 'warn' ? 'text-warn' : 'text-muted-foreground')}>
          {notice.text}
        </p>
      )}
      {panel === 'copy' && (
        <CopyForm
          key="copy"
          preset={preset}
          onClose={() => setPanel(null)}
          onOff={writesOff}
          onMade={(copy) => navigate(filamentLinks.preset(copy.id))}
        />
      )}
      {panel === 'fork' && <ForkForm key="fork" preset={preset} onClose={() => setPanel(null)} onOff={writesOff} onMade={(fork) => navigate(filamentLinks.preset(fork.id))} />}
      {dialog === 'delete' && (
        <DeleteDialog
          preset={preset}
          onClose={closeDialog}
          onOff={writesOff}
          onPending={reload}
          onMoved={confirmMoved}
          onDeleted={(deleted) => {
            closeDialog()
            onDeleted(deleted)
          }}
        />
      )}
      {dialog === 'detach' && (
        <DetachDialog preset={preset} onClose={closeDialog} onOff={writesOff} onPending={reload} onMoved={confirmMoved} onDone={(done) => landed(done, `Detached from ${detachFrom.current}`)} />
      )}
      {dialog === 'rebase' && (
        <RebaseForm
          preset={preset}
          onClose={closeDialog}
          onOff={writesOff}
          onPending={reload}
          onMoved={confirmMoved}
          onDone={(done) => landed(done, `Re-based onto ${done.preset.base?.ref} v${done.preset.base_version}`)}
        />
      )}
      {dialog === 'colours' && (
        <ForkForColoursDialog
          preset={preset}
          onOff={() => {
            const before = coloursReport.current
            writesOff()
            if (before) setNotice({ text: `${before} ${WRITES_OFF_TEXT}`, tone: 'warn' })
          }}
          onClose={(outcome) => {
            closeDialog()
            const text = coloursNotice(outcome)
            coloursReport.current = text
            if (text) {
              setNotice({ text, tone: outcome.unbound.length > 0 ? 'warn' : 'ok' })
              setFocusNotice((was) => was + 1)
            }
            reload()
          }}
          onDone={(forks) => {
            closeDialog()
            setNotice({ text: coloursNotice({ forks, unbound: [] })!, tone: 'ok' })
            setFocusNotice((was) => was + 1)
            reload()
          }}
        />
      )}
      {panel === 'edit' && (
        <EditForm
          key="edit"
          preset={preset}
          focusProcess={focusProcess}
          onClose={() => setPanel(null)}
          onOff={writesOff}
          onMoved={(failure) => {
            setPanel(null)
            setNotice({ text: failure.text, tone: 'warn' })
            reload()
          }}
          onSaved={(edited) => {
            setPanel(null)
            onPreset(edited.preset)
            setNotice({ text: edited.changed ? `Saved as v${edited.preset.version}.${mirrorNote(edited.preset)}` : 'Nothing changed. No new version was made.', tone: 'ok' })
          }}
        />
      )}
      {restoring && (
        <RestoreDialog
          key={`restore-${restoring.version.version}-${restoring.expected}`}
          presetId={preset.id}
          target={restoring}
          onClose={onRestoreClose}
          onOff={writesOff}
          onPending={reload}
          onMoved={(failure) => {
            onRestoreClose()
            setNotice({ text: failure.text, tone: 'warn' })
            reload()
          }}
          onRestored={(restored) => {
            onRestoreClose()
            onPreset(restored.preset)
            setNotice({
              text: restored.changed
                ? `Restored v${restoring.version.version} as v${restored.preset.version}.${mirrorNote(restored.preset)}`
                : 'That version is the same as the current one. No new version was made.',
              tone: 'ok',
            })
            setFocusNotice((was) => was + 1)
          }}
        />
      )}
      {pulling && (
        <PullDialog
          preset={preset}
          onClose={onPullClose}
          onOff={writesOff}
          onPending={reload}
          onMoved={(failure) => {
            onPullClose()
            setNotice({ text: failure.text, tone: 'warn' })
            setFocusNotice((was) => was + 1)
            reload()
          }}
          onPulled={(pulled) => {
            onPullClose()
            onPreset(pulled.preset)
            setNotice({
              text: pulled.changed
                ? `Pulled ${pulled.preset.base?.ref} v${pulled.preset.base_version} as v${pulled.preset.version}.${mirrorNote(pulled.preset)}`
                : 'Nothing changed. No new version was made.',
              tone: 'ok',
            })
            setFocusNotice((was) => was + 1)
          }}
        />
      )}
    </div>
  )
}

type Panel = 'copy' | 'edit' | 'fork' | null

function Loaded({
  preset,
  onPreset,
  onDeleted,
  reload,
}: {
  preset: PresetDetail
  onPreset: (next: PresetDetail) => void
  onDeleted: (deleted: PresetDeleted) => void
  reload: () => void
}) {
  const diffs = useDiffCache(preset.id)
  const [panel, setPanel] = useState<Panel>(null)
  // Bumped by the document's "Add a process value": the edit form focuses an empty process value row.
  const [focusProcess, setFocusProcess] = useState(0)
  // The server has no writes (503 `writes_not_configured`): every write button is off.
  const [off, setOff] = useState(false)
  const [restoring, setRestoring] = useState<RestoreTarget | null>(null)
  const closeRestore = useCallback(() => setRestoring(null), [])
  const [pulling, setPulling] = useState(false)
  const closePull = useCallback(() => setPulling(false), [])
  const manual = preset.source === 'manual'
  const process = isProcess(preset)
  const where = process
    ? preset.compatible_printers.map(printerLabel).join(', ')
    : [preset.printer_model, preset.nozzle_diameter && `${preset.nozzle_diameter} mm`, preset.filament_type].filter(Boolean).join(', ')
  const parent = process ? inheritsOf(preset) : null
  const dropped = useDropReason(process ? preset.ref : null, preset.version)
  return (
    <Shell process={process}>
      <header className="mb-4 flex flex-col gap-1">
        <h1 className="text-lg font-semibold tracking-tight">{preset.name}</h1>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[13px] text-muted-foreground">
          {process ? <span className="font-medium text-foreground">Process preset</span> : <span>{SOURCE_LABEL[preset.source]}</span>}
          <span className="tabular-nums">{`v${preset.version}`}</span>
          <span className="font-mono">{preset.ref}</span>
          {where && <span>{where}</span>}
          {!process && preset.type_id && (
            <Link to={filamentLinks.type(preset.type_id)} className="underline-offset-4 hover:underline">
              Type
            </Link>
          )}
          {!process && <span className={cn(preset.mirror === 'failed' && 'font-medium text-warn')}>{MIRROR_LABEL[preset.mirror]}</span>}
          {!process && (
            <span className="tabular-nums">{`Used by ${count(preset.used_by_types, 'type')}, ${count(preset.used_by_spools, 'spool')}${preset.used_by_slots > 0 ? `, ${count(preset.used_by_slots, 'AMS slot')}` : ''}`}</span>
          )}
        </p>
        {preset.base && (
          <p className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground">
            <GitForkIcon aria-hidden className="size-3.5" />
            <span>
              {'Fork of '}
              <Link to={filamentLinks.preset(preset.base.id)} className="font-medium text-foreground underline-offset-4 hover:underline">
                {preset.base.name}
              </Link>
              <span className="tabular-nums">{` at v${preset.base_version}`}</span>
            </span>
          </p>
        )}
        {parent && (
          <p className="flex flex-wrap items-center gap-x-1.5 text-[13px] text-muted-foreground" title="A Bambu Studio process preset. The slice takes each key this preset does not set from it.">
            <LayersIcon aria-hidden className="size-3.5" />
            <span>
              {'Inherits '}
              <span className="font-medium text-foreground">{parent}</span>
            </span>
          </p>
        )}
        {dropped && (
          <p className="flex items-start gap-x-1.5 text-[13px] text-muted-foreground" title="The print dialog does not list it while ScadBuddy's slicer cannot read it.">
            <CircleSlashIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warn" />
            <span>
              <span className="font-medium text-warn">Not offered when ScadBuddy slices:</span> {dropped}
            </span>
          </p>
        )}
        {!process && preset.mirror_error &&<p className="text-[13px] text-muted-foreground">{preset.mirror_error}</p>}
      </header>
      <div className="mb-6">
        <Actions
          preset={preset}
          onPreset={onPreset}
          onDeleted={onDeleted}
          reload={reload}
          off={off}
          onOff={() => setOff(true)}
          restoring={restoring}
          onRestoreClose={closeRestore}
          pulling={pulling}
          onPullClose={closePull}
          panel={panel}
          setPanel={(next) => {
            setPanel(next)
            setFocusProcess(0)
          }}
          focusProcess={focusProcess}
        />
      </div>
      <div className="flex flex-col gap-6">
        {preset.base && preset.behind && <BaseChanges preset={preset} off={off} onPull={() => setPulling(true)} />}
        {preset.forks.length > 0 && <Forks preset={preset} />}
        <Versions
          key={`versions-${preset.version}`}
          preset={preset}
          diffs={diffs}
          off={off}
          onRestore={manual ? (version) => setRestoring({ version, expected: preset.version, pinNote: restorePinNote(preset, version) }) : undefined}
        />
        <Compare key={`compare-${preset.version}`} preset={preset} diffs={diffs} />
        <Document
          key={`document-${preset.version}`}
          preset={preset}
          onAddProcess={
            manual && !off
              ? () => {
                  setPanel('edit')
                  setFocusProcess((was) => was + 1)
                }
              : undefined
          }
        />
      </div>
    </Shell>
  )
}

/** #10123: what the page says once its preset is deleted, with the focus on its heading. */
function Deleted({ preset, deleted }: { preset: PresetDetail; deleted: PresetDeleted }) {
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  const copy = deletedCopyText(deleted.bambuddy)
  return (
    <Shell process={isProcess(preset)}>
      <h1 ref={heading} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">{`Deleted ${preset.name}`}</h1>
      <p role="status" className="mt-1 max-w-prose text-[13px] text-muted-foreground">
        {`${deleted.ref} is gone from every list and the print dialog. Its ${count(deleted.version, 'version')} and history are kept.${copy ? ` ${copy}` : ''}`}
      </p>
    </Shell>
  )
}

/**
 * One preset, filament or process: its versions with the keys each changed, a compare of any
 * two, the current document, and copy, edit, restore, send again and delete. A fork shows its base and
 * the base's changes since the pin, with the pull; a base lists its forks. A process preset
 * shows its kind and the Bambu preset it inherits, with no mirror state, type, use counts, send
 * again or "Fork for colours".
 */
export function PresetPage() {
  const { id } = useParams()
  const [load, setLoad] = useState<{ id: string | undefined; value: Load }>({ id, value: { state: 'loading' } })

  // Bumped to read the preset again (another edit came first, or a send moved its version).
  const [reads, setReads] = useState(0)
  const reload = useCallback(() => setReads((n) => n + 1), [])

  useEffect(() => {
    const number = Number(id)
    let live = true
    const done = (value: Load) => live && setLoad({ id, value })
    if (!Number.isInteger(number) || number < 1) {
      done({ state: 'missing' })
      return
    }
    getPreset(number).then(
      (preset) => done({ state: 'ready', preset }),
      (cause: unknown) => {
        if (routeMissing(cause)) done({ state: 'off' })
        else if (problemCode(cause) === 'preset_not_found') done({ state: 'missing' })
        else done({ state: 'error', message: cause instanceof ApiError ? cause.detail : 'The preset could not be loaded. Try again.' })
      },
    )
    return () => {
      live = false
    }
  }, [id, reads])

  const value: Load = load.id === id ? load.value : { state: 'loading' }
  if (value.state === 'loading')
    return (
      <Shell>
        <p className="text-[13px] text-muted-foreground">Loading preset…</p>
      </Shell>
    )
  if (value.state === 'off')
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">Presets</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">Presets are not on yet on this server.</p>
      </Shell>
    )
  if (value.state === 'missing')
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">No such preset</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">There is no such preset.</p>
      </Shell>
    )
  if (value.state === 'error')
    return (
      <Shell>
        <p role="alert" className="text-[13px] text-warn">{value.message}</p>
      </Shell>
    )
  if (value.state === 'deleted') return <Deleted preset={value.preset} deleted={value.deleted} />

  return (
    <Loaded
      key={value.preset.id}
      preset={value.preset}
      onPreset={(preset) => setLoad({ id, value: { state: 'ready', preset } })}
      onDeleted={(deleted) => setLoad({ id, value: { state: 'deleted', preset: value.preset, deleted } })}
      reload={reload}
    />
  )
}
