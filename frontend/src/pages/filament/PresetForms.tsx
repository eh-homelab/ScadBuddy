import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  charCount,
  copyPreset,
  deletePreset,
  detachPreset,
  editPreset,
  forkPreset,
  listPresets,
  rebasePreset,
  restorePreset,
  SUBJECT_MAX,
  subjectOf,
  type PresetDeleted,
  type PresetDetach,
  type PresetDetail,
  type PresetEdit,
  type PresetEdited,
  type PresetRebase,
  type PresetRestore,
  type PresetRow,
  type PresetVersion,
} from '../../api/filamentPresets'
import { QueryBox, type QueryField } from '../../components/search/QueryBox'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { deleteFailure, forkFailure, messageOf, messageProblem, NAME_MAX, restoreFailure, writeFailure, type WriteFailure } from './presetWrites'
import { PROCESS_OVERRIDES, PROCESS_PREFIX, processValuesOf, splitsProcessValues } from './processValues'

/** The key filter is free text only: it has no keys to complete. */
const NO_KEYS: QueryField[] = []

type Doc = Record<string, unknown>

/** A value the edit route takes: a text, or a list of texts. Anything else is shown but not edited. */
const editable = (value: unknown): value is string | string[] => typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))

const toText = (value: string | string[]) => (Array.isArray(value) ? value.join('\n') : value)

/** Text back to a value: a list stays a list, and a new text with more than one line becomes one. No text at all is the empty list, a valid value. */
function fromText(was: unknown, text: string): string | string[] {
  if (Array.isArray(was) && text === '') return []
  if (!Array.isArray(was) && !text.includes('\n')) return text
  return text.split('\n').map((line) => line.replace(/\r$/, ''))
}

const hasEmptyItem = (value: string | string[]) => Array.isArray(value) && value.some((item) => item === '')

/** One key for each opened form. A retry after a 503 sends it again, so the server runs the write once. */
const useFormKey = () => useState(() => crypto.randomUUID())[0]

/**
 * The body a form sent when the server answered 503 `preset_write_pending`: the write may still
 * run under the form's key, so the form locks its fields and a retry sends this body again, never
 * a changed one (which the key would refuse as `idempotency_key_reused`).
 */
const useFrozen = <Body,>() => useState<Body | null>(null)

/**
 * A document value: a string as it is, a list as one line for each item, anything else as JSON.
 * Text wraps between words; only a token too long for the line (G-code, a path) breaks inside.
 */
export function Value({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="text-muted-foreground">Not set</span>
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-muted-foreground">Empty list</span>
    return (
      <ul className="flex flex-col">
        {value.map((item, at) => (
          <li key={at} className="[overflow-wrap:anywhere]">
            {typeof item === 'string' ? item : JSON.stringify(item)}
          </li>
        ))}
      </ul>
    )
  }
  return <span className="[overflow-wrap:anywhere]">{typeof value === 'string' ? value : JSON.stringify(value)}</span>
}

/** A form's name and commit message fields: the width of the form, capped at a readable width that still shows a long name whole. */
export const FIELD_WIDTH = 'w-full max-w-2xl'

export function Failure({ failure }: { failure: WriteFailure }) {
  return (
    <p role="alert" className="text-[13px] text-warn">
      {failure.text}
    </p>
  )
}

/** The optional commit message of a write, with the server's rules checked as it is typed. */
export function CommitMessageField({ value, onChange, disabled }: { value: string; onChange: (text: string) => void; disabled?: boolean }) {
  const id = useId()
  const problem = messageProblem(value)
  return (
    <div className={cn('flex flex-col gap-1 text-[13px]', FIELD_WIDTH)}>
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="font-medium">
          Commit message
        </label>
        <span className="text-muted-foreground">Optional</span>
      </div>
      <Textarea
        id={id}
        value={value}
        rows={2}
        disabled={disabled}
        aria-invalid={problem !== null}
        aria-describedby={problem ? `${id}-hint ${id}-problem` : `${id}-hint`}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-14 text-[13px]"
      />
      <p id={`${id}-hint`} className="text-muted-foreground">
        {`The first line is the summary, at most ${SUBJECT_MAX} characters. Leave it empty for the default message.`}
      </p>
      {problem && (
        <p id={`${id}-problem`} role="alert" className="text-warn">
          {problem}
        </p>
      )}
    </div>
  )
}

interface CopyBody {
  name: string
  message: string | undefined
}

interface NewPresetProps {
  preset: PresetDetail
  onMade: (made: PresetDetail) => void
  onClose: () => void
  onOff: () => void
}

/**
 * A form that makes a new preset from another with `send`: a name, which the server limits to
 * `NAME_MAX` code points, and an optional commit message. One key for the opened form, and the
 * body fixed after a 503, so a retry runs the write once.
 */
function NewPresetForm({
  onMade,
  onClose,
  onOff,
  label,
  intro,
  defaultName,
  submit: submitLabel,
  send,
  failureOf,
}: Omit<NewPresetProps, 'preset'> & {
  label: string
  intro: string
  defaultName: string
  submit: string
  send: (body: CopyBody, key: string) => Promise<PresetDetail>
  failureOf: (cause: unknown) => WriteFailure
}) {
  const key = useFormKey()
  const nameId = useId()
  const [name, setName] = useState(defaultName)
  const [message, setMessage] = useState('')
  const [frozen, setFrozen] = useFrozen<CopyBody>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const locked = busy || frozen !== null
  const tooLong = charCount(name.trim()) > NAME_MAX

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const body = frozen ?? { name: name.trim(), message: messageOf(message) }
    setBusy(true)
    setFailure(null)
    try {
      onMade(await send(body, key))
    } catch (cause) {
      const next = failureOf(cause)
      if (next.off) onOff()
      else {
        setFailure(next)
        if (next.pending) setFrozen(body)
      }
      setBusy(false)
    }
  }

  return (
    <form aria-label={label} onSubmit={submit} className="flex flex-col gap-2 rounded-md border p-3">
      <p className="text-[13px] text-muted-foreground">{intro}</p>
      <div className={FIELD_WIDTH}>
        <div className="flex flex-col gap-1 text-[13px]">
          <label htmlFor={nameId} className="font-medium">
            Name
          </label>
          <Input id={nameId} value={name} onChange={(event) => setName(event.target.value)} disabled={locked} aria-invalid={tooLong} />
        </div>
      </div>
      {tooLong && (
        <p role="alert" className="text-[13px] text-warn">
          {`A name is at most ${NAME_MAX} characters.`}
        </p>
      )}
      <CommitMessageField value={message} onChange={setMessage} disabled={locked} />
      {failure && <Failure failure={failure} />}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || (frozen === null && (name.trim() === '' || tooLong || messageProblem(message) !== null))}>
          {submitLabel}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** A manual copy of any preset, with the same settings. It opens the copy when it is made. */
export function CopyForm({ preset, ...calls }: NewPresetProps) {
  return (
    <NewPresetForm
      {...calls}
      label="Make a copy"
      intro="The copy is a manual preset with the same settings. You can edit it."
      defaultName={`${preset.name} copy`}
      submit="Create copy"
      send={(body, key) => copyPreset(preset.id, body.name, key, body.message)}
      failureOf={writeFailure}
    />
  )
}

interface Added {
  id: number
  key: string
  value: string
}

/** The labels of one group of new keys: the settings, or the process values (#9992). */
interface AddedLabels {
  title: string
  key: string
  value: string
  /** The accessible name of a row's Remove button, from the key typed in it. */
  remove: (key: string) => string
  more: string
}

const SETTING_LABELS: AddedLabels = { title: 'Add a setting', key: 'New key', value: 'New value', remove: (key) => `Remove setting ${key || 'new setting'}`, more: 'Add another' }

const PROCESS_LABELS: AddedLabels = {
  title: 'Add a process value',
  key: 'New process key',
  value: 'New process value',
  remove: (key) => `Remove process value ${key || 'new process value'}`,
  more: 'Add another process value',
}

/**
 * A setting's value: a one-line box with no resize grip, which takes a line for each item once it
 * holds a list (one item on each line).
 */
function ValueBox({ value, className, ...props }: Omit<React.ComponentProps<typeof Textarea>, 'value' | 'rows'> & { value: string }) {
  const lines = value.split('\n').length
  return <Textarea {...props} value={value} rows={lines} className={cn('min-h-8 w-full py-1 font-mono text-[13px]', lines === 1 && 'resize-none', className)} />
}

/** Rows of new keys and their values, each with its Remove button, and a button for one more row. */
function AddedRows({ rows, onChange, labels, locked, keyPlaceholder }: { rows: Added[]; onChange: (next: Added[]) => void; labels: AddedLabels; locked: boolean; keyPlaceholder: string }) {
  const nextId = useRef(Math.max(0, ...rows.map((row) => row.id)) + 1)
  const setRow = (id: number, patch: Partial<Added>) => onChange(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  return (
    <div className="flex flex-col gap-2">
      <span className="text-[13px] font-medium">{labels.title}</span>
      {rows.map((row) => (
        <div key={row.id} className="flex flex-wrap items-start gap-2">
          <Input aria-label={labels.key} placeholder={keyPlaceholder} value={row.key} disabled={locked} onChange={(event) => setRow(row.id, { key: event.target.value })} className="w-full font-mono sm:w-64" />
          <ValueBox aria-label={labels.value} placeholder="Value" value={row.value} disabled={locked} onChange={(event) => setRow(row.id, { value: event.target.value })} className="sm:w-64" />
          <Button type="button" variant="outline" size="sm" disabled={locked} aria-label={labels.remove(row.key.trim())} onClick={() => onChange(rows.filter((one) => one.id !== row.id))}>
            Remove
          </Button>
        </div>
      ))}
      <div>
        <Button type="button" variant="outline" size="sm" disabled={locked} onClick={() => onChange([...rows, { id: nextId.current++, key: '', value: '' }])}>
          {labels.more}
        </Button>
      </div>
    </div>
  )
}

/**
 * The edit of a manual preset: the name, the value of each key, keys to remove and keys to add.
 * On a fork, a key it sets itself can go back to the base's value, and a key it takes from the
 * base has no remove (the server refuses that unset as `key_inherited`). A filament preset's
 * process values (#9992) are rows of their own, which set and unset `process_overrides.<key>`.
 */
export function EditForm({
  preset,
  onSaved,
  onMoved,
  onClose,
  onOff,
  focusProcess = 0,
}: {
  preset: PresetDetail
  onSaved: (edited: PresetEdited) => void
  onMoved: (failure: WriteFailure) => void
  onClose: () => void
  onOff: () => void
  /** Each new value puts the focus in the first empty process value row, or on its add button when there is none. */
  focusProcess?: number
}) {
  const key = useFormKey()
  const processBlock = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focusProcess === 0) return
    const block = processBlock.current
    if (!block) return
    const empty = [...block.querySelectorAll<HTMLInputElement>(`input[aria-label="${PROCESS_LABELS.key}"]`)].find((input) => input.value === '')
    const target = empty ?? [...block.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === PROCESS_LABELS.more)
    target?.focus()
    target?.scrollIntoView?.({ block: 'center' })
  }, [focusProcess])
  const document = useMemo<Doc>(() => preset.document ?? {}, [preset.document])
  const split = splitsProcessValues(preset, document)
  const entries = useMemo(() => Object.entries(document).filter(([field]) => !(split && field === PROCESS_OVERRIDES)).sort(([a], [b]) => a.localeCompare(b)), [document, split])
  // Each process value by the key the edit sends for it, `process_overrides.<key>`.
  const processEntries = useMemo<[string, unknown][]>(() => (split ? processValuesOf(document).map(([key, value]) => [PROCESS_PREFIX + key, value]) : []), [document, split])
  const [name, setName] = useState(preset.name)
  // Keyed by the key the edit sends: a process value by its dotted key.
  const [values, setValues] = useState<Record<string, string>>({})
  const [removed, setRemoved] = useState<Set<string>>(new Set())
  const [added, setAdded] = useState<Added[]>([{ id: 0, key: '', value: '' }])
  const [addedProcess, setAddedProcess] = useState<Added[]>([{ id: 0, key: '', value: '' }])
  const [filter, setFilter] = useState('')
  const [message, setMessage] = useState('')
  const [frozen, setFrozen] = useFrozen<PresetEdit>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const locked = frozen !== null
  const own = useMemo(() => (preset.own_keys === null ? null : new Set(preset.own_keys)), [preset.own_keys])

  // Every key a row shows, by the key the edit sends.
  const current = useMemo<Doc>(() => Object.fromEntries([...entries, ...processEntries]), [entries, processEntries])

  const body = useMemo<PresetEdit>(() => {
    const set: Record<string, string | string[]> = {}
    for (const [field, text] of Object.entries(values)) {
      const was = current[field]
      if (removed.has(field) || !editable(was) || text === toText(was)) continue
      set[field] = fromText(was, text)
    }
    for (const [rows, prefix] of [[added, ''], [addedProcess, PROCESS_PREFIX]] as const) {
      for (const row of rows) {
        const field = row.key.trim()
        if (field && row.value !== '') set[prefix + field] = fromText(undefined, row.value)
      }
    }
    const edit: PresetEdit = { expected_version: preset.version }
    if (name.trim() !== preset.name) edit.name = name.trim()
    if (Object.keys(set).length > 0) edit.set = set
    if (removed.size > 0) edit.unset = [...removed].sort()
    const sent = messageOf(message)
    if (sent !== undefined) edit.message = sent
    return edit
  }, [values, removed, added, addedProcess, name, message, current, preset.name, preset.version])

  const nothing = body.name === undefined && !body.set && !body.unset
  const badMessage = messageProblem(message) !== null
  const emptyItems = Object.entries(body.set ?? {}).filter(([, value]) => hasEmptyItem(value)).map(([field]) => field)
  const needle = filter.trim().toLowerCase()
  const shown = needle ? entries.filter(([field]) => field.toLowerCase().includes(needle)) : entries
  const shownProcess = needle ? processEntries.filter(([field]) => field.slice(PROCESS_PREFIX.length).toLowerCase().includes(needle)) : processEntries

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const sent = frozen ?? body
    setBusy(true)
    setFailure(null)
    try {
      onSaved(await editPreset(preset.id, sent, key))
    } catch (cause) {
      const next = (own === null ? writeFailure : forkFailure)(cause)
      if (next.off) onOff()
      else if (next.moved) onMoved(next)
      else {
        setFailure(next)
        if (next.pending) setFrozen(sent)
      }
      setBusy(false)
    }
  }

  const toggle = (field: string, on: boolean) =>
    setRemoved((was) => {
      const next = new Set(was)
      if (on) next.add(field)
      else next.delete(field)
      return next
    })

  /** One key's row: `field` is the key the edit sends, `label` the key shown, `named` its name in the controls' labels. */
  const settingRow = (field: string, value: unknown, label: string, named: string) => {
    const gone = removed.has(field)
    return (
      <tr key={field} className="border-t align-top first:border-t-0">
        <th scope="row" className="w-1/3 px-2 py-1.5 font-mono font-normal break-all">
          {label}
        </th>
        <td className="px-2 py-1.5">
          {editable(value) ? (
            <ValueBox
              aria-label={`Value of ${named}`}
              value={values[field] ?? toText(value)}
              disabled={gone || locked}
              onChange={(event) => setValues((was) => ({ ...was, [field]: event.target.value }))}
            />
          ) : (
            <span className="text-muted-foreground">This value is not text. Edit it in Bambu Studio.</span>
          )}
        </td>
        <td className="px-2 py-1.5">
          {own === null ? (
            <label className="flex items-center gap-1.5 whitespace-nowrap">
              <Checkbox aria-label={`Remove ${named}`} checked={gone} disabled={locked} onCheckedChange={(on) => toggle(field, on === true)} />
              Remove
            </label>
          ) : field === 'name' ? null : own.has(field) ? (
            <label className="flex items-center gap-1.5 whitespace-nowrap">
              <Checkbox aria-label={`Use the base's value for ${named}`} checked={gone} disabled={locked} onCheckedChange={(on) => toggle(field, on === true)} />
              Use the base&apos;s value
            </label>
          ) : (
            <span className="whitespace-nowrap text-muted-foreground">{`From ${preset.base?.ref ?? 'the base'}`}</span>
          )}
        </td>
      </tr>
    )
  }

  return (
    <form aria-label="Edit preset" onSubmit={submit} className="flex flex-col gap-3 rounded-md border p-3">
      <p className="text-[13px] text-muted-foreground">
        {own && preset.base
          ? `A saved edit makes a new version. A key you change becomes your own, and the others follow ${preset.base.ref}. Put one item on each line to set a list.`
          : 'A saved edit makes a new version. Put one item on each line to set a list.'}
      </p>
      <label className="flex flex-col gap-1 text-[13px]">
        <span className="font-medium">Name</span>
        <Input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} maxLength={200} disabled={locked} className={FIELD_WIDTH} />
      </label>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[13px] font-medium">Settings</span>
          <div className="w-full sm:w-72">
            <QueryBox label="Filter keys to edit" placeholder="Filter keys" value={filter} fields={NO_KEYS} onChange={(text) => setFilter(text)} />
          </div>
        </div>
        <div className="max-h-96 overflow-y-auto rounded-md border">
          <table aria-label="Settings to edit" className="w-full text-left text-[13px]">
            <tbody>
              {shown.map(([field, value]) => settingRow(field, value, field, field))}
              {shown.length === 0 && shownProcess.length === 0 && (
                <tr>
                  <td className="px-2 py-3 text-muted-foreground">{entries.length === 0 ? 'The document has no keys.' : `No key matches “${filter.trim()}”.`}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      <AddedRows rows={added} onChange={setAdded} labels={SETTING_LABELS} locked={locked} keyPlaceholder="Key" />
      {split && (
        <div ref={processBlock} className="flex flex-col gap-2 border-t pt-3">
          <div className="flex flex-col gap-0.5">
            <span className="text-[13px] font-medium">Process values</span>
            <p className="text-[13px] text-muted-foreground">Applied to prints that ScadBuddy slices while the print dialog's “Apply filament process values” is on. A setting a part can take goes on the parts this filament prints; any other applies to the whole plate. Name a key as Bambu Studio does, such as outer_wall_speed.</p>
          </div>
          {processEntries.length > 0 && (
            <div className="max-h-72 overflow-y-auto rounded-md border">
              <table aria-label="Process values to edit" className="w-full text-left text-[13px]">
                <tbody>
                  {shownProcess.map(([field, value]) => {
                    const key = field.slice(PROCESS_PREFIX.length)
                    return settingRow(field, value, key, `process value ${key}`)
                  })}
                  {shownProcess.length === 0 && (
                    <tr>
                      <td className="px-2 py-3 text-muted-foreground">{`No process value matches “${filter.trim()}”.`}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
          <AddedRows rows={addedProcess} onChange={setAddedProcess} labels={PROCESS_LABELS} locked={locked} keyPlaceholder="outer_wall_speed" />
        </div>
      )}
      {emptyItems.map((field) => (
        <p key={field} role="alert" className="text-[13px] text-warn">
          {field}: a list item is empty. Fill it in or delete the line.
        </p>
      ))}
      <CommitMessageField value={message} onChange={setMessage} disabled={locked} />
      {failure && <Failure failure={failure} />}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || (!locked && (nothing || badMessage || name.trim() === '' || emptyItems.length > 0))}>
          Save edit
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

/** The version a restore brings back, and the preset's version when the person chose it: the restore sends that as `expected_version`. */
export interface RestoreTarget {
  version: PresetVersion
  expected: number
  /** What the restore does to the fork's pin, for the confirm: null when the pin stays as it is. */
  pinNote: string | null
}

/**
 * The confirm of a restore, with an optional commit message. One key for each opened dialog, and
 * its target fixed when it opens; after a 503 the message is locked too (`useFrozen`), so a retry
 * is the same write and runs once. A restore that lands leaves the focus to the page's notice.
 */
export function RestoreDialog({
  presetId,
  target,
  onRestored,
  onMoved,
  onPending,
  onOff,
  onClose,
}: {
  presetId: number
  target: RestoreTarget
  onRestored: (restored: PresetEdited) => void
  onMoved: (failure: WriteFailure) => void
  /** 503 `preset_write_pending`: the restore may still run, so the page reads the preset again. */
  onPending: () => void
  onOff: () => void
  onClose: () => void
}) {
  const key = useFormKey()
  const [message, setMessage] = useState('')
  const [frozen, setFrozen] = useFrozen<PresetRestore>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const restored = useRef(false)
  const old = target.version
  const summary = old.message === null ? null : subjectOf(old.message)

  const restore = async () => {
    const typed = messageOf(message)
    const body = frozen ?? { version: old.version, expected_version: target.expected, ...(typed === undefined ? {} : { message: typed }) }
    setBusy(true)
    setFailure(null)
    try {
      const done = await restorePreset(presetId, body, key)
      restored.current = true
      onRestored(done)
    } catch (cause) {
      const next = restoreFailure(cause)
      if (next.off) onOff()
      else if (next.moved) onMoved(next)
      else {
        setFailure(next)
        if (next.pending) {
          setFrozen(body)
          onPending()
        }
      }
      setBusy(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-md"
        onCloseAutoFocus={(event) => {
          if (restored.current) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{`Restore v${old.version}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {`The settings of v${old.version} come back as a new version after v${target.expected}. Nothing is lost: v${target.expected} stays in the history.${target.pinNote ? ` ${target.pinNote}` : ''}`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {summary && <p className="border-l-2 pl-2 text-[13px] text-muted-foreground">{summary}</p>}
        <CommitMessageField value={message} onChange={setMessage} disabled={busy || frozen !== null} />
        {failure && <Failure failure={failure} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button type="button" disabled={busy || (frozen === null && messageProblem(message) !== null)} onClick={restore}>
            Restore
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** A fork of any preset: a manual preset that follows it and sets only its name. It opens the fork when it is made. */
export function ForkForm({ preset, ...calls }: NewPresetProps) {
  return (
    <NewPresetForm
      {...calls}
      label="Fork this preset"
      intro={`The fork is a manual preset that follows ${preset.ref}. It sets only its name and takes every other value from ${preset.name} until you change it.`}
      defaultName=""
      submit="Create fork"
      send={(body, key) => forkPreset(preset.id, body.name, key, body.message)}
      failureOf={forkFailure}
    />
  )
}

/** What a write confirm tells the page: the write landed, the preset moved, the write may still run, or writes are off. */
interface ConfirmCalls {
  onDone: (done: PresetEdited) => void
  onMoved: (failure: WriteFailure) => void
  /** 503 `preset_write_pending`: the write may still run, so the page reads the preset again. */
  onPending: () => void
  onOff: () => void
}

interface ConfirmProps extends ConfirmCalls {
  preset: PresetDetail
  onClose: () => void
}

/**
 * One write confirm: a key for the dialog's life, and the body fixed after a 503, so a retry is
 * the same write and runs once. `done` lets the dialog leave the focus to the page's notice.
 */
function useConfirmWrite<Body>(send: (body: Body, key: string) => Promise<PresetEdited>, { onDone, onMoved, onPending, onOff }: ConfirmCalls) {
  const key = useFormKey()
  const [frozen, setFrozen] = useFrozen<Body>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const done = useRef(false)
  const run = async (body: Body) => {
    const sent = frozen ?? body
    setBusy(true)
    setFailure(null)
    try {
      const result = await send(sent, key)
      done.current = true
      onDone(result)
    } catch (cause) {
      const next = forkFailure(cause)
      if (next.off) onOff()
      else if (next.moved) {
        done.current = true
        onMoved(next)
      } else {
        setFailure(next)
        if (next.pending) {
          setFrozen(sent)
          onPending()
        }
      }
      setBusy(false)
    }
  }
  return { run, busy, failure, locked: busy || frozen !== null, frozen: frozen !== null, done }
}

/** The confirm of a detach: the fork keeps its values as a whole preset that follows no base. */
export function DetachDialog({ preset, onClose, ...calls }: ConfirmProps) {
  const [opened] = useState(preset)
  const [message, setMessage] = useState('')
  const write = useConfirmWrite<PresetDetach>((body, key) => detachPreset(opened.id, body, key), calls)
  const base = opened.base!
  const detach = () => {
    const typed = messageOf(message)
    write.run({ expected_version: opened.version, ...(typed === undefined ? {} : { message: typed }) })
  }
  return (
    <AlertDialog open onOpenChange={(open) => !open && !write.busy && onClose()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-md"
        onCloseAutoFocus={(event) => {
          if (write.done.current) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{`Detach from ${base.ref}?`}</AlertDialogTitle>
          <AlertDialogDescription>{`It keeps its values and no longer follows ${base.ref}. A later change to ${base.name} does not reach it.`}</AlertDialogDescription>
        </AlertDialogHeader>
        <CommitMessageField value={message} onChange={setMessage} disabled={write.locked} />
        {write.failure && <Failure failure={write.failure} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={write.busy}>Cancel</AlertDialogCancel>
          <Button type="button" disabled={write.busy || (!write.frozen && messageProblem(message) !== null)} onClick={detach}>
            Detach
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * #10123 — the confirm of a delete, at the version the page shows. A 503 `preset_write_pending`
 * keeps the dialog's key and sends the same delete again; a preset something uses now, or one
 * another change moved, closes it (`onMoved`).
 */
export function DeleteDialog({
  preset,
  onClose,
  onDeleted,
  onMoved,
  onPending,
  onOff,
}: {
  preset: PresetDetail
  onClose: () => void
  onDeleted: (deleted: PresetDeleted) => void
  onMoved: (failure: WriteFailure) => void
  onPending: () => void
  onOff: () => void
}) {
  const [opened] = useState(preset)
  const key = useFormKey()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const remove = async () => {
    setBusy(true)
    setFailure(null)
    try {
      onDeleted(await deletePreset(opened.id, opened.version, key))
    } catch (cause) {
      const next = deleteFailure(cause)
      setBusy(false)
      if (next.off) onOff()
      else if (next.moved) onMoved(next)
      else {
        setFailure(next)
        if (next.pending) onPending()
      }
    }
  }
  const copy = opened.bb_preset_id !== null ? ' Its copy in Bambuddy is deleted too.' : ''
  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent className="data-[size=default]:sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${opened.name}?`}</AlertDialogTitle>
          <AlertDialogDescription>{`${opened.ref} leaves every list and the print dialog. Its versions and history are kept.${copy}`}</AlertDialogDescription>
        </AlertDialogHeader>
        {failure && <Failure failure={failure} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button type="button" variant="destructive" disabled={busy} onClick={remove}>
            Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The rows below `id` in the list's fork chains: each row whose chain of bases reaches it. */
function forksBelow(id: number, rows: PresetRow[]): Set<number> {
  const baseOf = new Map(rows.map((row) => [row.id, row.base?.id ?? null]))
  const below = new Set<number>()
  for (const row of rows) {
    const seen = new Set<number>()
    for (let at = baseOf.get(row.id) ?? null; at !== null && !seen.has(at); at = baseOf.get(at) ?? null) {
      if (at === id) {
        below.add(row.id)
        break
      }
      seen.add(at)
    }
  }
  return below
}

type BaseChoices = { state: 'loading' } | { state: 'error' } | { state: 'ready'; rows: PresetRow[] }

/**
 * The re-base of a manual preset onto another base. The choices are the listed presets less
 * itself, its forks (and theirs), which the server refuses as a cycle, and the base it follows
 * now, which it refuses as `same_base`. The preset keeps each value that differs from the new base.
 * It lists the presets of the preset's own kind, as the server refuses a base of another kind
 * (`kind_mismatch`).
 */
export function RebaseForm({ preset, onClose, ...calls }: ConfirmProps) {
  const [opened] = useState(preset)
  const [choices, setChoices] = useState<BaseChoices>({ state: 'loading' })
  const [picked, setPicked] = useState('')
  const [message, setMessage] = useState('')
  const write = useConfirmWrite<PresetRebase>((body, key) => rebasePreset(opened.id, body, key), calls)
  const nowBase = opened.base?.id
  // A server that does not know kinds answers filament presets, with no `kind`.
  const kind = opened.kind ?? 'filament'

  useEffect(() => {
    let live = true
    listPresets(kind === 'process' ? { kind } : {}).then(
      ({ rows }) => {
        if (!live) return
        const below = forksBelow(opened.id, rows)
        const offered = rows
          .filter((row) => (row.kind ?? 'filament') === kind && row.id !== opened.id && row.id !== nowBase && !below.has(row.id))
          .sort((a, b) => a.name.localeCompare(b.name))
        setChoices({ state: 'ready', rows: offered })
      },
      () => live && setChoices({ state: 'error' }),
    )
    return () => {
      live = false
    }
  }, [opened.id, nowBase, kind])

  const base = choices.state === 'ready' ? choices.rows.find((row) => String(row.id) === picked) : undefined
  const rebase = () => {
    if (!base) return
    const typed = messageOf(message)
    write.run({ base_id: base.id, expected_version: opened.version, ...(typed === undefined ? {} : { message: typed }) })
  }
  return (
    <AlertDialog open onOpenChange={(open) => !open && !write.busy && onClose()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (write.done.current) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{`Re-base ${opened.name}`}</AlertDialogTitle>
          <AlertDialogDescription>{opened.base ? `It follows ${opened.base.ref} now. Pick the preset it follows from now on.` : 'Pick the preset it follows from now on.'}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-1 text-[13px]">
          <span aria-hidden="true" className="font-medium">
            New base
          </span>
          <Select value={picked} onValueChange={setPicked} disabled={write.locked || choices.state !== 'ready' || choices.rows.length === 0}>
            <SelectTrigger aria-label="New base" className="w-full text-[13px]">
              <SelectValue placeholder={choices.state === 'loading' ? 'Loading presets…' : 'Pick a preset'} />
            </SelectTrigger>
            <SelectContent>
              {choices.state === 'ready' &&
                choices.rows.map((row) => (
                  <SelectItem key={row.id} value={String(row.id)} className="text-[13px]">
                    {row.name}
                    <span className="font-mono text-[12px] text-muted-foreground">{`${row.ref} v${row.version}`}</span>
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          {choices.state === 'error' && (
            <p role="alert" className="text-warn">
              The presets could not be loaded. Close this and try again.
            </p>
          )}
          {choices.state === 'ready' && choices.rows.length === 0 && <p className="text-muted-foreground">No other preset can be its base.</p>}
        </div>
        {base && (
          <p className="border-l-2 border-primary/50 pl-2 text-[13px]">
            {`${opened.ref} follows ${base.name} (${base.ref} v${base.version}) from now on. It keeps each value that differs from that preset and takes the rest from it. The keys only the base has join this preset.`}
          </p>
        )}
        <CommitMessageField value={message} onChange={setMessage} disabled={write.locked} />
        {write.failure && <Failure failure={write.failure} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={write.busy}>Cancel</AlertDialogCancel>
          <Button type="button" disabled={write.busy || (!write.frozen && (!base || messageProblem(message) !== null))} onClick={rebase}>
            Re-base
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
