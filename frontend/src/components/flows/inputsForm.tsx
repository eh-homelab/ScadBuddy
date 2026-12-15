import { useEffect, useId, useRef, useState } from 'react'
import type { AnswerProblem } from '../../api/types'
import { confirmAlone, defaultText, expectedText, initialValues, itemChoices, itemLines, noErrors, toInputs, type InputField, type InputValues } from '../../lib/flowInputs'
import { autoSends } from '../../lib/scanAutoSend'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Choices } from './widgets/Choices'
import { LibraryField } from './widgets/LibraryField'
import { ScanField, type ScanOffer } from './widgets/ScanField'
import { Segmented } from './widgets/Segmented'
import { Stepper } from './widgets/Stepper'
import { UploadField, type AttachSource } from './widgets/UploadField'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'

interface InputsOptions {
  /** #7364 — a prompt's answer, not a run's inputs: see `toInputs`. */
  answer?: boolean
  /** What the server said of the values sent; what this form says of a field comes first. */
  problems?: readonly AnswerProblem[]
  /** #5701 — what each field starts at, by name, in place of its schema's default. */
  values?: Readonly<Record<string, unknown>>
  /** #5701 — false leaves each field's own name out of its label. Default true. */
  names?: boolean
  /** #5701 — called at each edit. */
  onChange?: () => void
  /** #8062 — the task a photo or file is uploaded to; with none, such a field is plain text. */
  taskId?: string
  /** #8062 — the weight the task's context expects, shown beside a weight field. */
  expect?: { weight_g: number; tolerance_g?: number }
  /** #8062 — a code scanned elsewhere, for the scan field of this name. */
  offer?: ScanOffer
  /** #10683 — how many of the schema's fields the form cannot draw (`confirmAlone`). Default 0. */
  undrawn?: number
}

/** A string enum of up to this many options is drawn as buttons, more as a select (spec §6.3). */
const SEGMENTED_MAX = 5

/**
 * Each problem by the field it is shown under, and the rest, which have no field. The server
 * counts an array's items; the person sees lines, so an item is named by its line in `sent`.
 */
function placed(fields: InputField[], sent: InputValues, problems: readonly AnswerProblem[]) {
  const names = new Set(fields.map((field) => field.name))
  const said = noErrors()
  const rest: string[] = []
  for (const { field, message } of problems) {
    const [name = '', item] = field.split('/')
    if (!names.has(name)) {
      rest.push(field ? `${field}: ${message}` : message)
      continue
    }
    const line = item && (itemLines(String(sent[name] ?? ''))[Number(item)]?.line ?? Number(item) + 1)
    const text = line ? `Line ${line}: ${message}` : message
    said[name] = said[name] ? `${said[name]}; ${text}` : text
  }
  return { said, rest }
}

/** #8787 — an answer a matching read sends by itself: `n` counts them, `note` says what was sent ("Sent S-36"). */
interface AutoSend {
  n: number
  note: string
}

/**
 * The form's values and errors, and the inputs once they parse. `parse` takes the fields
 * the browser could not read (a date with no time), which are never sent as blank. `rest`
 * are the problems that are no field's. `auto` is set when a scan or photo that matched its
 * field fills the last required field of an answer (#8787, `lib/scanAutoSend.ts`); the form
 * then sends itself.
 */
export function useInputs(fields: InputField[], { answer = false, problems = [], values: starts, names = true, onChange, taskId, expect, offer, undrawn = 0 }: InputsOptions = {}) {
  const [values, setValues] = useState<InputValues>(() =>
    initialValues(starts ? fields.map((field) => ({ ...field, default: starts[field.name] })) : fields),
  )
  const [sent, setSent] = useState(values)
  const [errors, setErrors] = useState<Record<string, string>>(noErrors)
  const [auto, setAuto] = useState<AutoSend | null>(null)
  // The values as last drawn: a read's lookup ends after other fields may have changed.
  const current = useRef(values)
  // #8787 — scan fields that hold typed text not yet taken: a read elsewhere waits for them.
  const pending = useRef(new Set<string>())
  useEffect(() => {
    current.current = values
  }, [values])
  const matched = (field: InputField, value: string, note: string) => {
    if ([...pending.current].some((name) => name !== field.name)) return
    if (!answer || !autoSends(fields, { ...current.current, [field.name]: value }, field)) return
    setAuto((was) => ({ n: (was?.n ?? 0) + 1, note }))
  }
  const parse = (unread: readonly string[] = []): Record<string, unknown> | null => {
    const parsed = toInputs(fields, values, { answer, unread })
    setErrors(parsed.errors)
    if (Object.keys(parsed.errors).length > 0) return null
    setSent(values)
    return parsed.inputs
  }
  const { said, rest } = placed(fields, sent, problems)
  const rendered = fields.map((field) => (
    <Field
      key={field.name}
      field={field}
      value={values[field.name] ?? ''}
      error={errors[field.name] ?? said[field.name]}
      answer={answer}
      names={names}
      alone={confirmAlone(fields, undrawn)}
      taskId={taskId}
      expect={expect}
      offer={offer?.field === field.name ? offer : undefined}
      source={attachSource(fields, field, values)}
      onMatch={(next, note) => matched(field, next, note)}
      onPending={(on) => (on ? pending.current.add(field.name) : pending.current.delete(field.name))}
      onChange={(next) => {
        onChange?.()
        setValues((now) => ({ ...now, [field.name]: next }))
      }}
    />
  ))
  return { parse, rendered, errors, rest, auto }
}

/** #9003 — the scan or entity field whose code names the entity `field`'s upload attaches to. */
function attachSource(fields: InputField[], field: InputField, values: InputValues): AttachSource | undefined {
  const name = field.attachTo && 'field' in field.attachTo ? field.attachTo.field : undefined
  const from = name === undefined ? undefined : fields.find((one) => one.name === name)
  if (!from) return undefined
  const kinds = from.widget === 'entity' && (from.kind === 'spool' || from.kind === 'location') ? [from.kind] : undefined
  return { label: from.label, value: String(values[from.name] ?? ''), expects: kinds ? { kinds } : from.expects }
}

/** How an input of each string format is drawn. */
const TYPED = {
  text: { type: 'text' },
  email: { type: 'email', autoComplete: 'email' },
  date: { type: 'date', className: 'w-fit' },
  'date-time': { type: 'datetime-local', className: 'w-fit' },
} as const

/** An optional choice left unset: a select item cannot have the empty value. */
const NONE = '\u0000none'

function Field({
  field,
  value,
  error,
  answer,
  names,
  alone,
  taskId,
  expect,
  offer,
  source,
  onChange,
  onMatch,
  onPending,
}: {
  /** #8532 — the form's only field, with nothing undrawn: a confirm then sends the form. */
  alone: boolean
  offer?: ScanOffer
  /** #9003 — the field an upload's `attach_to` names. */
  source?: AttachSource
  /** #8787 — a scan or a photo filled the field with `next`; `note` says so. */
  onMatch?: (next: string, note: string) => void
  onPending?: (pending: boolean) => void
  taskId?: string
  expect?: InputsOptions['expect']
  field: InputField
  value: string | boolean
  error?: string
  answer: boolean
  names: boolean
  onChange: (next: string | boolean) => void
}) {
  const id = useId()
  const help = `${id}-help`
  const required = field.required && (answer || field.default === undefined)
  // What a blank field left out of an answer becomes.
  const becomes = answer && !required && typeof value === 'string' && value.trim() === '' ? defaultText(field) : ''
  const choices = itemChoices(field)
  const lines = [
    field.description,
    field.type === 'array' && !choices && 'One per line.',
    becomes && `Left empty, this is ${becomes}.`,
  ].filter(Boolean)
  const described = [lines.length > 0 ? help : '', error ? `${id}-error` : '']
    .filter(Boolean)
    .join(' ')
  const common = {
    id,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': described || undefined,
    'aria-required': required ? true : undefined,
  }
  const label = (
    <span className="min-w-0 break-words">
      {field.label}
      {required && <span className="text-destructive"> *</span>}
      {names && field.label !== field.name && (
        <code className="ml-1.5 font-mono text-[11px] font-normal text-muted-foreground">{field.name}</code>
      )}
    </span>
  )
  // A line each, so a description with no full stop does not run into the next (#8523).
  const hint = lines.length > 0 && (
    <p id={help} className="text-[12px] break-words text-muted-foreground">
      {lines.map((line, i) => (
        <span key={i} className="block">
          {i > 0 && ' '}
          {line}
        </span>
      ))}
    </p>
  )
  const problem = error && (
    <p id={`${id}-error`} className="min-w-0 text-[12px] break-words text-destructive first-letter:uppercase">
      {error}
    </p>
  )

  // #8532: beside other fields, a confirm is a Yes / No pair that sets the value; the form's
  // own button sends it.
  if (field.type === 'boolean' && field.widget === 'confirm' && !alone) {
    return (
      <div className="flex flex-col gap-1.5">
        <Label id={`${id}-label`} className="min-w-0">
          {label}
        </Label>
        <div role="group" aria-labelledby={`${id}-label`} className="grid grid-cols-2 gap-2">
          {([true, false] as const).map((choice) => (
            <Button
              key={String(choice)}
              type="button"
              size="lg"
              variant={value === choice ? 'default' : 'outline'}
              aria-pressed={value === choice}
              aria-describedby={common['aria-describedby']}
              aria-invalid={common['aria-invalid']}
              className="h-12 text-base"
              onClick={() => onChange(choice)}
            >
              {choice ? 'Yes' : 'No'}
            </Button>
          ))}
        </div>
        {hint}
        {problem}
      </div>
    )
  }

  if (field.type === 'boolean' && field.widget === 'confirm') {
    return (
      <div className="flex flex-col gap-1.5">
        <Button
          {...common}
          type="button"
          size="lg"
          className="h-14 w-full text-base"
          onClick={(event) => {
            const form = event.currentTarget.form
            onChange(true)
            // Submits once the form holds the `true`.
            setTimeout(() => form?.requestSubmit())
          }}
        >
          {field.label}
        </Button>
        {hint}
        {problem}
      </div>
    )
  }

  if (field.type === 'boolean') {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex w-fit max-w-full items-center gap-3">
          <Switch {...common} checked={value === true} onCheckedChange={(next) => onChange(next)} />
          <Label htmlFor={id} className="min-w-0">
            {label}
          </Label>
        </div>
        {hint}
        {problem}
      </div>
    )
  }

  const optional = field.default === undefined && !field.required
  const plain = field.type === 'string' && !field.enum
  const scanKinds = field.kind === 'location' || field.kind === 'spool' ? [field.kind] : undefined
  if (field.widget === 'entity' && field.kind !== 'library_file' && !scanKinds) warnOnce(`${field.name}: unknown entity kind ${JSON.stringify(field.kind)}`)

  // The library picker has a label of its own.
  if (plain && field.widget === 'entity' && field.kind === 'library_file') {
    return (
      <div className="flex flex-col gap-1.5">
        <LibraryField label={field.label} onPick={(file) => onChange(file ? String(file.id) : '')} />
        {hint}
        {problem}
      </div>
    )
  }

  let control
  if (plain && (field.widget === 'scan' || scanKinds)) {
    control = <ScanField common={common} id={id} expects={scanKinds ? { kinds: scanKinds } : field.expects} value={String(value)} onChange={onChange} onMatch={(code) => onMatch?.(code, `Sent ${code}`)} onPending={onPending} offer={offer} />
  } else if (plain && taskId && (field.widget === 'photo' || field.widget === 'file')) {
    control = (
      <UploadField
        common={common}
        id={id}
        taskId={taskId}
        accept={field.widget === 'photo' ? 'image/*' : undefined}
        capture={field.widget === 'photo'}
        attachTo={field.attachTo}
        role={field.role}
        source={source}
        onChange={onChange}
        onUploaded={field.widget === 'photo' ? (attachment) => onMatch?.(attachment, 'Sent the photo') : undefined}
      />
    )
  } else if (field.widget === 'weight' && (field.type === 'number' || field.type === 'integer')) {
    control = (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <Input
            {...common}
            data-field={field.name}
            type="number"
            inputMode="decimal"
            step="any"
            min={field.minimum}
            className="h-11 w-36 text-base"
            value={String(value)}
            onChange={(event) => onChange(event.target.value)}
          />
          <span className="text-sm text-muted-foreground">g</span>
        </div>
        {expect && <p className="text-[13px] font-medium">{expectedText(expect)}</p>}
      </div>
    )
  } else if (field.enum && field.type === 'string' && field.enum.length <= SEGMENTED_MAX) {
    control = (
      <Segmented
        labelledBy={`${id}-label`}
        options={field.enum.map(String)}
        value={String(value)}
        clearable={optional}
        invalid={Boolean(error)}
        describedBy={described || undefined}
        onChange={onChange}
      />
    )
  } else if (field.enum) {
    // With no default, nothing is chosen until the person chooses: never the first option shown chosen.
    control = (
      <Select
        value={value === '' && optional ? NONE : String(value)}
        onValueChange={(next) => onChange(next === NONE ? '' : next)}
      >
        <SelectTrigger {...common} className="w-full">
          <SelectValue placeholder="Choose…" />
        </SelectTrigger>
        <SelectContent>
          {optional && <SelectItem value={NONE}>(none)</SelectItem>}
          {field.enum.map((option) => (
            <SelectItem key={String(option)} value={String(option)}>
              {String(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  } else if (choices) {
    control = (
      <Choices
        labelledBy={`${id}-label`}
        options={choices}
        value={String(value)}
        invalid={Boolean(error)}
        describedBy={described || undefined}
        onChange={onChange}
      />
    )
  } else if (field.type === 'array') {
    control = (
      <Textarea {...common} rows={3} className="font-mono" value={String(value)} onChange={(event) => onChange(event.target.value)} />
    )
  } else if (field.type !== 'string' && field.minimum !== undefined && field.maximum !== undefined) {
    control = (
      <Stepper
        common={common}
        id={id}
        field={field.name}
        value={String(value)}
        min={field.minimum}
        max={field.maximum}
        integer={field.type === 'integer'}
        onChange={onChange}
      />
    )
  } else if (field.type === 'integer' || field.type === 'number') {
    control = (
      <Input
        {...common}
        data-field={field.name}
        type="number"
        inputMode={field.type === 'integer' ? 'numeric' : 'decimal'}
        step={field.type === 'integer' ? 1 : 'any'}
        min={field.minimum}
        max={field.maximum}
        value={String(value)}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  } else {
    control = (
      <Input
        {...common}
        data-field={field.name}
        {...TYPED[field.format ?? 'text']}
        value={String(value)}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }
  // A group of buttons or checkboxes is named by the label; no one control is its target.
  const grouped = choices || (field.enum && field.type === 'string' && field.enum.length <= SEGMENTED_MAX)
  return (
    <div className="flex flex-col gap-1.5">
      <Label id={`${id}-label`} htmlFor={grouped ? undefined : id}>
        {label}
      </Label>
      {control}
      {hint}
      {problem}
    </div>
  )
}

const warned = new Set<string>()
function warnOnce(note: string) {
  if (warned.has(note)) return
  warned.add(note)
  console.warn(`${note}; a text field is drawn.`)
}
