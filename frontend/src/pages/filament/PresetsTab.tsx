import { CopyPlusIcon, GitForkIcon, XIcon } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { ApiError } from '../../api/client'
import { listTypes } from '../../api/filament'
import { listPresets, mirrorPreset, type PresetKind, type PresetMirror, type PresetRow, type PresetSource } from '../../api/filamentPresets'
import { ScanQueryBox } from '../../components/filament/ScanQueryBox'
import { fixed, withCurrent } from '../../components/search/fields'
import type { QueryField } from '../../components/search/QueryBox'
import { useQueryText } from '../../components/search/useQueryText'
import { readQueryText, writeQueryText } from '../../lib/queryTokens'
import { filamentLinks } from '../../lib/filamentLinks'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { FromSystemDialog } from './FromSystemDialog'
import { count } from './plural'
import { BEHIND_TONE, behindText, canSendAgain, OUTCOME_TEXT, printerLabel, sendFailure, WRITES_OFF_TEXT } from './presetWrites'

const SOURCES: { id: PresetSource; label: string }[] = [
  { id: '3dfp', label: '3DFP' },
  { id: 'bambuddy', label: 'Bambuddy' },
  { id: 'manual', label: 'Manual' },
]

const SOURCE_LABEL: Record<PresetSource, string> = { '3dfp': '3DFP', bambuddy: 'Bambuddy', manual: 'Manual' }

const MIRROR_LABEL: Record<PresetMirror, string> = { sent: 'Sent', pending: 'Pending', failed: 'Failed', bambuddy_owned: 'In Bambuddy', none: 'Not sent' }

const MIRROR_HINT: Record<PresetMirror, string> = {
  sent: 'Bambuddy has this version.',
  pending: 'Bambuddy has not got this version yet.',
  failed: 'The last send to Bambuddy failed.',
  bambuddy_owned: 'Bambuddy owns this preset.',
  none: 'A process preset stays in ScadBuddy.',
}

const message = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The presets could not be loaded. Try again.')

/** The query box's keys (#9487): the preset's source and its type, by the type's code. A process preset has neither. */
const PRESET_KEYS = new Set(['source', 'type'])
const NO_KEYS = new Set<string>()

/** The first 8 characters of an id: the name of a type whose code is not loaded. */
const shortId = (id: string) => id.slice(0, 8)

/** A process preset's printers, each as its model and nozzle. */
const printersText = (row: PresetRow) => row.compatible_printers.map(printerLabel).join(', ')

const searchDoc = (row: PresetRow) =>
  [row.name, row.ref, row.printer_model, row.filament_type, row.nozzle_diameter, row.kind === 'process' && printersText(row)].filter(Boolean).join(' ').toLowerCase()

/**
 * #9990 — the rows in list order, each fork right under its base when the base is shown (its forks
 * in list order), and a fork whose base is not shown in its own place. `depth` is how far a row
 * sits under a shown base.
 */
function forkTree(rows: PresetRow[]): { row: PresetRow; depth: number }[] {
  const shown = new Set(rows.map((row) => row.id))
  const under = new Map<number, PresetRow[]>()
  for (const row of rows) if (row.base && shown.has(row.base.id)) under.set(row.base.id, [...(under.get(row.base.id) ?? []), row])
  const placed = new Set<number>()
  const tree: { row: PresetRow; depth: number }[] = []
  const place = (row: PresetRow, depth: number) => {
    if (placed.has(row.id)) return
    placed.add(row.id)
    tree.push({ row, depth })
    for (const fork of under.get(row.id) ?? []) place(fork, depth + 1)
  }
  for (const row of rows) if (!row.base || !shown.has(row.base.id)) place(row, 0)
  // Rows whose bases loop back to them have no root above; they keep their place rather than drop out.
  for (const row of rows) place(row, 0)
  return tree
}

/** The mark of a fork: which base it follows, and at which version. */
function ForkMark({ base, pin }: { base: NonNullable<PresetRow['base']>; pin: number | null }) {
  const label = `Fork of ${base.name} at v${pin}`
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 text-muted-foreground">
      <GitForkIcon aria-hidden className="size-3.5" />
    </span>
  )
}

/** The mirror state of a preset. Its error is shown under it, and kept in the title. */
function MirrorState({ row }: { row: PresetRow }) {
  const title = row.mirror === 'failed' && row.mirror_error ? row.mirror_error : row.mirror_error ? `${MIRROR_HINT[row.mirror]} ${row.mirror_error}` : MIRROR_HINT[row.mirror]
  return (
    <>
      <span title={title} className={cn(row.mirror === 'failed' && 'font-medium text-warn', (row.mirror === 'pending' || row.mirror === 'bambuddy_owned') && 'text-muted-foreground')}>
        {MIRROR_LABEL[row.mirror]}
      </span>
      {row.mirror_error && <p className="mt-0.5 max-w-64 text-[12px] whitespace-normal text-muted-foreground">{row.mirror_error}</p>}
    </>
  )
}

/** The name cell: a fork's mark, the link to the preset's page and how far behind its base it is. */
function NameCell({ row, depth }: { row: PresetRow; depth: number }) {
  const behind = behindText(row)
  return (
    <td className="px-2 py-1.5" style={depth > 0 ? { paddingLeft: `${0.5 + depth * 1.25}rem` } : undefined}>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        {row.base && <ForkMark base={row.base} pin={row.base_version} />}
        <Link to={filamentLinks.preset(row.id)} className="font-medium underline-offset-4 hover:underline">
          {row.name}
        </Link>
        {behind && row.base && (
          <Badge variant="outline" className={cn(BEHIND_TONE, 'font-normal')} title={`${row.base.ref} is at v${row.base.version}. This fork follows v${row.base_version}.`}>
            {behind}
          </Badge>
        )}
      </div>
    </td>
  )
}

const KIND_LABEL: Record<PresetKind, string> = { filament: 'Filament', process: 'Process' }

/**
 * #7204 — the Presets tab: ScadBuddy's own filament presets, from the three sources, with where
 * each stands in Bambuddy. #9991: the switch shows its process presets (`?kind=process`) instead,
 * which are never sent to Bambuddy and have no type, and copies a Bambu process into a new one.
 */
export function PresetsTab() {
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const kind: PresetKind = params.get('kind') === 'process' ? 'process' : 'filament'
  const isProcess = kind === 'process'
  const source = isProcess ? null : (SOURCES.find((one) => one.id === params.get('source'))?.id ?? null)
  const search = params.get('q') ?? ''
  const typeId = isProcess ? null : params.get('type_id')
  const [rows, setRows] = useState<PresetRow[] | null>(null)
  const [served, setServed] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [typeCodes, setTypeCodes] = useState<Map<string, string>>(new Map())
  const [sending, setSending] = useState<number | null>(null)
  const [writesOff, setWritesOff] = useState(false)
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null)
  const [copying, setCopying] = useState(false)

  useEffect(() => {
    let live = true
    // A new filter or kind drops the last answer: the old rows never show under the new label.
    setRows(null)
    setError(null)
    listPresets(isProcess ? { kind: 'process' } : { typeId: typeId ?? undefined }).then(
      (list) => {
        if (!live) return
        setRows(list.rows)
        setServed(list.served)
        setError(null)
      },
      (cause: unknown) => {
        if (live) setError(message(cause))
      },
    )
    // The type codes, beside the list: a type that cannot be read shows by its place in the list only.
    if (!isProcess) {
      listTypes({ includeArchived: true }).then(
        (types) => {
          if (live) setTypeCodes(new Map(types.map((type) => [type.id, type.code])))
        },
        () => {},
      )
    }
    return () => {
      live = false
    }
  }, [typeId, isProcess])

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }

  // The type is named by its code in the box, by its id while the codes are not loaded.
  const typeText = typeId ? (typeCodes.get(typeId) ?? typeId) : ''
  const keys = isProcess ? NO_KEYS : PRESET_KEYS
  const box = useQueryText(params.toString(), writeQueryText(isProcess ? [] : [['source', source ?? ''], ['type', typeText]], search, keys))
  // Memoized: the box re-reads an open list when its fields change identity.
  const fields = useMemo<QueryField[]>(
    () =>
      isProcess
        ? []
        : [
            { key: 'source', label: 'Source', values: fixed(SOURCES.map((one) => ({ value: one.id, label: one.label }))) },
            { key: 'type', label: 'Type', values: fixed(withCurrent([...typeCodes.values()].map((code) => ({ value: code, label: code })), typeText)) },
          ],
    [isProcess, typeCodes, typeText],
  )
  /** The box's text as the URL's `q`, `source` and `type_id`; a value it does not know (a half-typed one) filters nothing. */
  const onText = (text: string) => {
    const { values, free } = readQueryText(text, keys)
    const typedSource = values.get('source')?.at(-1) ?? ''
    const typedType = values.get('type')?.at(-1) ?? ''
    const next = new URLSearchParams(params)
    const put = (key: string, value: string) => (value ? next.set(key, value) : next.delete(key))
    put('q', free.trim())
    if (isProcess) {
      box.typed(text, next.toString())
      setParams(next, { replace: true })
      return
    }
    put('source', SOURCES.some((one) => one.id === typedSource) ? typedSource : '')
    const typed = typedType === typeText ? typeId : ([...typeCodes].find(([, code]) => code === typedType)?.[0] ?? (typeCodes.has(typedType) ? typedType : ''))
    put('type_id', typed ?? '')
    box.typed(text, next.toString())
    setParams(next, { replace: true })
  }

  /** The switch: the other kind's list, with no source or type filter (a process preset has neither). */
  const switchKind = (next: PresetKind) => {
    if (next === kind) return
    const changed = new URLSearchParams(params)
    if (next === 'process') changed.set('kind', 'process')
    else changed.delete('kind')
    changed.delete('source')
    changed.delete('type_id')
    setParams(changed, { replace: true })
  }

  const sendAgain = async (row: PresetRow) => {
    setSending(row.id)
    setNotice(null)
    try {
      const result = await mirrorPreset(row.id)
      setRows((was) => was && was.map((one) => (one.id === row.id ? result.preset : one)))
      setNotice({ text: `${row.name}: ${OUTCOME_TEXT[result.outcome]}`, warn: result.outcome === 'failed' })
    } catch (cause) {
      const failure = sendFailure(cause)
      if (failure.off) setWritesOff(true)
      setNotice({ text: failure.off ? WRITES_OFF_TEXT : `${row.name}: ${failure.text}`, warn: true })
    } finally {
      setSending(null)
    }
  }

  const typeChip = typeId && (
    <Button type="button" variant="outline" size="sm" aria-label={`Clear the type filter (Type: ${typeCodes.get(typeId) ?? shortId(typeId)})`} onClick={() => setParam('type_id', null)}>
      {`Type: ${typeCodes.get(typeId) ?? shortId(typeId)}`}
      <XIcon />
    </Button>
  )

  const kindSwitch = (
    <ToggleGroup type="single" variant="outline" size="sm" spacing={0} value={kind} onValueChange={(value) => value && switchKind(value as PresetKind)} aria-label="Kind of preset">
      {(['filament', 'process'] as const).map((one) => (
        <ToggleGroupItem key={one} value={one} className="px-3">
          {KIND_LABEL[one]}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )

  if (error) {
    // The type chip and the switch stay: a type id or a kind the server refuses must not leave the URL as the only way out.
    return (
      <div className="flex flex-col items-start gap-2">
        {kindSwitch}
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
        {typeChip}
      </div>
    )
  }
  // The box stays in its place while a new type's list loads, so a pick in it keeps the caret.
  const searchRow = (
    <div className="flex flex-wrap items-center gap-3">
      {kindSwitch}
      <ScanQueryBox
        label="Search presets"
        placeholder={isProcess ? 'Search: name or printer' : 'Search: name, printer, material, or key:value'}
        value={box.text}
        fields={fields}
        onChange={onText}
        className="w-full sm:w-96"
      />
      {isProcess && served && (
        <Button type="button" variant="outline" size="sm" className="sm:ml-auto" onClick={() => setCopying(true)}>
          <CopyPlusIcon />
          New from a Bambu process
        </Button>
      )}
      {copying && <FromSystemDialog onMade={(made) => navigate(filamentLinks.preset(made.id))} onClose={() => setCopying(false)} />}
    </div>
  )
  if (!rows)
    return (
      <section aria-label="Presets" className="flex flex-col gap-2">
        {searchRow}
        <p className="text-[13px] text-muted-foreground">Loading presets…</p>
      </section>
    )
  if (!served) return <p className="text-[13px] text-muted-foreground">Presets are not on yet on this server.</p>

  const needle = search.trim().toLowerCase()
  // A server that does not know kinds answers filament presets, with no `kind`, whatever the switch asks for.
  const shown = rows.filter((row) => (row.kind ?? 'filament') === kind && (!source || row.source === source) && (!needle || searchDoc(row).includes(needle)))
  if (isProcess)
    return (
      <section aria-label="Presets" className="flex flex-col gap-2">
        {searchRow}
        <div className="relative overflow-x-auto rounded-md border">
          <table aria-label="Presets" className="w-full text-left text-[13px]">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th scope="col" className="px-2 py-1.5 font-medium">Name</th>
                <th scope="col" className="px-2 py-1.5 font-medium">Printers</th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">Version</th>
              </tr>
            </thead>
            <tbody>
              {forkTree(shown).map(({ row, depth }) => (
                <tr key={row.id} data-preset={row.id} data-depth={depth} className="border-t">
                  <NameCell row={row} depth={depth} />
                  <td className="px-2 py-1.5">{printersText(row) || <span className="text-muted-foreground">None named</span>}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{`v${row.version}`}</td>
                </tr>
              ))}
              {shown.length === 0 && (
                <tr className="border-t">
                  <td colSpan={3} className="px-2 py-3 text-muted-foreground">
                    {needle ? `No preset matches “${search}”.` : 'No process presets yet. Copy a Bambu process to make one.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    )
  return (
    <section aria-label="Presets" className="flex flex-col gap-2">
      {searchRow}
      {notice && (
        <p role={notice.warn ? 'alert' : 'status'} className={cn('text-[13px]', notice.warn ? 'text-warn' : 'text-muted-foreground')}>
          {notice.text}
        </p>
      )}
      <div className="relative overflow-x-auto rounded-md border">
        <table aria-label="Presets" className="w-full text-left text-[13px]">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th scope="col" className="px-2 py-1.5 font-medium">Name</th>
              <th scope="col" className="px-2 py-1.5 font-medium">Source</th>
              <th scope="col" className="px-2 py-1.5 font-medium">Type</th>
              <th scope="col" className="px-2 py-1.5 font-medium">Printer</th>
              <th scope="col" className="px-2 py-1.5 text-right font-medium">Version</th>
              <th scope="col" className="px-2 py-1.5 font-medium">Bambuddy</th>
              <th scope="col" className="px-2 py-1.5 text-right font-medium">Bambuddy id</th>
              <th scope="col" className="px-2 py-1.5 text-right font-medium">Used by</th>
            </tr>
          </thead>
          <tbody>
            {forkTree(shown).map(({ row, depth }) => (
              <tr key={row.id} data-preset={row.id} data-depth={depth} className="border-t">
                <NameCell row={row} depth={depth} />
                <td className="px-2 py-1.5">{SOURCE_LABEL[row.source]}</td>
                <td className="px-2 py-1.5">
                  {row.type_id ? (
                    <Link to={filamentLinks.type(row.type_id)} aria-label={typeCodes.get(row.type_id) ?? `Type ${row.type_id}`} className="underline-offset-4 hover:underline">
                      {typeCodes.get(row.type_id) ?? shortId(row.type_id)}
                    </Link>
                  ) : (
                    <span className="text-muted-foreground" aria-label="No type">—</span>
                  )}
                </td>
                <td className="px-2 py-1.5">{[row.printer_model, row.nozzle_diameter && `${row.nozzle_diameter} mm`].filter(Boolean).join(', ')}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{`v${row.version}`}</td>
                <td className="px-2 py-1.5">
                  <MirrorState row={row} />
                  {canSendAgain(row) && !writesOff && (
                    <Button type="button" variant="outline" size="sm" className="mt-1" disabled={sending !== null} onClick={() => sendAgain(row)}>
                      Send again
                    </Button>
                  )}
                </td>
                <td className="px-2 py-1.5 text-right tabular-nums">{row.bb_preset_id ?? <span className="text-muted-foreground">None</span>}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{`${count(row.used_by_types, 'type')}, ${count(row.used_by_spools, 'spool')}`}</td>
              </tr>
            ))}
            {shown.length === 0 && (
              <tr className="border-t">
                <td colSpan={8} className="px-2 py-3 text-muted-foreground">
                  {rows.length === 0 ? (typeId ? 'No preset has this type.' : 'No presets yet. Fetch a profile on a type, or pull from Bambuddy.') : needle ? `No preset matches “${search}”.` : 'No preset has this source.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  )
}
