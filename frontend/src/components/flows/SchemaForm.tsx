import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react'
import type { AnswerProblem } from '../../api/types'
import { inputFields, undrawnFields } from '../../lib/flowInputs'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Spinner } from '../ui/spinner'
import { useInputs } from './inputsForm'
import type { ScanOffer } from './widgets/ScanField'

/** Why the server refused the form. */
export function FormError({ error }: { error?: string }) {
  return error ? (
    <p role="alert" className="min-w-0 text-[13px] break-words whitespace-pre-wrap text-destructive">
      {error}
    </p>
  ) : null
}

/**
 * #7364 — a form drawn from a JSON schema (`lib/flowInputs.ts`): a flow's inputs, and with
 * `answer` a prompt's answer. `problems` are what the server said of the values sent;
 * `error` is why it refused them as a whole. What the person typed stays through both.
 */
export function SchemaForm({
  schema,
  submitLabel,
  busyLabel = submitLabel,
  busy,
  problems,
  error,
  answer = false,
  taskId,
  expect,
  offer,
  actions,
  onSubmit,
}: {
  schema: unknown
  submitLabel: string
  busyLabel?: string
  busy: boolean
  problems?: readonly AnswerProblem[]
  error?: string
  answer?: boolean
  /** #8062 — the task a photo or file uploads to. */
  taskId?: string
  /** #8062 — the weight the task expects. */
  expect?: { weight_g: number; tolerance_g?: number }
  /** #8062 — a code scanned elsewhere, for the scan field of this name. */
  offer?: ScanOffer
  /** Puts the submit button elsewhere, after the form: a dialog's footer. */
  actions?: (submit: ReactNode) => ReactNode
  /** `sent` is set for an answer a matching read sent by itself (#8787): what it says, "Sent S-36". */
  onSubmit: (values: Record<string, unknown>, sent?: { note: string }) => void
}) {
  const id = useId()
  const form = useRef<HTMLFormElement>(null)
  const fields = inputFields(schema)
  // #8532: an answer's labels are the person's words; a run's inputs show each name too.
  const { parse, rendered, errors, rest, auto } = useInputs(fields, { answer, names: !answer, problems, taskId, expect, offer })
  /** #8787 — the note of the answer a matching read sends, until its submit reads it. */
  const autoNote = useRef<string | null>(null)
  const undrawn = answer ? undrawnFields(schema) : []
  /** #8532 — a form of one confirm field: its own large button sends it. */
  const confirmOnly = fields.length === 1 && undrawn.length === 0 && fields[0]!.type === 'boolean' && fields[0]!.widget === 'confirm'

  // An answer that does not fit moves to its first bad field, whoever found it.
  useEffect(() => {
    if (answer) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
  }, [answer, errors, problems])

  // A matching read filled the last required field: the form sends itself, as a tap on Send.
  useEffect(() => {
    if (!auto) return
    autoNote.current = auto.note
    form.current?.requestSubmit()
    autoNote.current = null
  }, [auto])

  function submit(event: FormEvent) {
    event.preventDefault()
    const note = autoNote.current
    autoNote.current = null
    if (busy) return
    const inputs = form.current?.querySelectorAll<HTMLInputElement>('input[data-field]') ?? []
    const unread = answer ? Array.from(inputs).filter((input) => input.validity.badInput) : []
    const values = parse(unread.map((input) => input.dataset['field']!))
    if (values) {
      if (note) onSubmit(values, { note })
      else onSubmit(values)
    }
  }

  // #8532: an answer's button is the form's main action, as large as its fields.
  const button = (
    <Button
      type="submit"
      form={id}
      size={answer ? 'lg' : 'default'}
      className={cn(answer && 'h-12 w-full text-base')}
      disabled={busy}
      aria-busy={busy}
    >
      {busy && <Spinner />}
      {busy ? busyLabel : submitLabel}
    </Button>
  )
  return (
    <>
      <form ref={form} id={id} noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-4">
        {rendered}
        {undrawn.map((label, i) => (
          <div key={i} className="flex flex-col gap-1.5 text-sm">
            <p className="leading-none font-medium break-words">{label}</p>
            <p className="text-[12px] text-muted-foreground">This field cannot be answered here.</p>
          </div>
        ))}
        <FormError error={[...rest, ...(error ? [error] : [])].join('\n')} />
        {!actions && !(answer && confirmOnly) && <div>{button}</div>}
      </form>
      {actions?.(button)}
    </>
  )
}
