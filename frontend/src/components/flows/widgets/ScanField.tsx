import { CheckIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../../api/client'
import { getSpool, resolveCode, type Resolved } from '../../../api/filament'
import { Input } from '@/components/ui/input'
import { spoolName } from '../../../lib/filamentColour'
import type { InputField } from '../../../lib/flowInputs'
import { parseRgba } from '../../../lib/rgba'
import { misfit } from '../../../lib/scanMisfit'
import { checkRead, parseRead } from '../../../lib/scanRead'
import { RgbaSwatch } from '../../filament/RgbaSwatch'
import { ScanButton } from './ScanButton'

/** #8062 — a code scanned elsewhere (a station's own field) for the field named `field`; `n` counts the scans. */
export interface ScanOffer {
  field: string
  code: string
  n: number
}

/** What the field says under it: a code it took (with the row's name and a spool's colour once looked up), why it refuses one, or a lookup in flight. */
type Looked = { kind: 'ok'; code: string; name?: string; rgba?: string } | { kind: 'no'; text: string } | { kind: 'busy' } | null

/** A spool's recorded colour as the chip takes it, when it has one. */
const colourOf = (spool: { rgba?: string | null }) => {
  const rgba = parseRgba(spool.rgba ?? '')
  return rgba ? { rgba } : {}
}

const unknownText =(caught: unknown) =>
  caught instanceof ApiError && caught.status === 404 ? 'No thing has this code' : caught instanceof Error ? caught.message : String(caught)

/**
 * #8062, #8550 — a code, typed, scanned by a scanner that types it and presses Enter, or read
 * by the Scan button's camera or NFC. A spool's or place's code (or a label's `/x/<code>`
 * address) is checked against `expects` on the device at once (`lib/scanRead.ts`): the field
 * takes it, or says why not. Then `GET /codes/{code}` names the row under the field, a spool
 * with its colour; a code that names nothing or an archived row is refused then. Any other
 * text is looked up first, as before. The answer is the code the server knows it by; the
 * server checks it again (`tasks/answer_check.py`).
 */
export function ScanField({
  id,
  expects,
  value,
  onChange,
  autoFocus,
  common,
  offer,
}: {
  id?: string
  expects?: InputField['expects']
  value: string
  onChange: (next: string) => void
  autoFocus?: boolean
  common?: Record<string, unknown>
  offer?: ScanOffer
}) {
  const [looked, setLooked] = useState<Looked>(null)
  // What the person typed; the answer is only a code the check accepted.
  const [text, setText] = useState(value)
  // Counts edits and lookups: a result that is not the latest is dropped.
  const latest = useRef(0)
  const input = useRef<HTMLInputElement>(null)

  const refuse = (why: string) => {
    onChange('')
    setLooked({ kind: 'no', text: why })
  }
  const take = (code: string, named: Omit<Extract<Looked, { kind: 'ok' }>, 'kind' | 'code'> = {}) => {
    onChange(code)
    setText(code)
    setLooked({ kind: 'ok', code, ...named })
  }

  /** The row's name (a spool's from its own page, with its colour), once the code is taken. */
  async function name(found: Resolved, mine: number) {
    if (found.archived) return refuse(`${found.code} is archived`)
    if (found.kind !== 'spool') return take(found.code, found.name ? { name: found.name } : {})
    try {
      const spool = await getSpool(found.id)
      if (mine !== latest.current) return
      take(found.code, { name: spoolName({ spool }), ...colourOf(spool) })
    } catch {
      if (mine === latest.current) take(found.code, found.name ? { name: found.name } : {})
    }
  }

  async function look(typed: string) {
    const mine = ++latest.current
    if (!typed.trim()) return setLooked(null)
    const read = parseRead(typed)
    if (read && 'code' in read) {
      setText(read.code)
      const check = checkRead(read, expects)
      if (check.ok === false) return refuse(check.reason)
      take(read.code)
      try {
        const found = await resolveCode(read.code)
        if (mine === latest.current) await name(found, mine)
      } catch (caught) {
        if (mine === latest.current) refuse(unknownText(caught))
      }
      return
    }
    setLooked({ kind: 'busy' })
    if (read) {
      // An old spool label holds the spool's id: its number is the code.
      const check = checkRead(read, expects)
      if (check.ok === false) return refuse(check.reason)
      try {
        const spool = await getSpool(read.id)
        if (mine !== latest.current) return
        const code = `S-${spool.number}`
        setText(code)
        const why = misfit({ kind: 'spool', code }, expects)
        if (why) return refuse(why)
        if (spool.archived_at) return refuse(`${code} is archived`)
        take(code, { name: spoolName({ spool }), ...colourOf(spool) })
      } catch (caught) {
        if (mine === latest.current) refuse(caught instanceof ApiError && caught.status === 404 ? 'No spool has this label' : unknownText(caught))
      }
      return
    }
    try {
      const found = await resolveCode(typed.trim())
      if (mine !== latest.current) return
      const why = misfit(found, expects)
      if (why) return refuse(why)
      await name(found, mine)
    } catch (caught) {
      if (mine === latest.current) refuse(unknownText(caught))
    }
  }

  // A scan made elsewhere fills this field and looks it up as if it was typed here.
  const offered = offer?.n
  useEffect(() => {
    if (!offer || offered === undefined) return
    setText(offer.code)
    input.current?.focus()
    void look(offer.code)
    // Only a new scan (its number) acts; the offer's other parts come with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offered])

  return (
    <div className="flex flex-col gap-1.5">
      <ScanButton
        onRead={(raw) => {
          setText(raw)
          input.current?.focus()
          void look(raw)
        }}
      >
        <Input
          {...common}
          ref={input}
          id={id}
          aria-invalid={looked?.kind === 'no' ? true : common?.['aria-invalid'] ? true : undefined}
          data-widget="scan"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus={autoFocus}
          value={text}
          className="h-11 font-mono text-base"
          onChange={(event) => {
            latest.current++
            setLooked(null)
            setText(event.target.value)
            onChange('')
          }}
          onKeyDown={(event) => {
            // Enter ends a scan; it never submits the form.
            if (event.key !== 'Enter') return
            event.preventDefault()
            void look(text)
          }}
          onBlur={() => {
            if (looked === null && text.trim()) void look(text)
          }}
        />
      </ScanButton>
      {looked?.kind === 'busy' && (
        <p role="status" className="text-[12px] text-muted-foreground">
          Looking up…
        </p>
      )}
      {looked?.kind === 'ok' && (
        <p role="status" className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <CheckIcon aria-label="Fits" className="size-4 shrink-0 text-ok" />
          {looked.rgba && <RgbaSwatch rgba={looked.rgba} size="sm" aria-hidden="true" />}
          <span className="break-words">{looked.name ?? looked.code}</span>
        </p>
      )}
      {looked?.kind === 'no' && (
        <p role="alert" className="text-[12px] break-words text-destructive">
          {looked.text}
        </p>
      )}
    </div>
  )
}
