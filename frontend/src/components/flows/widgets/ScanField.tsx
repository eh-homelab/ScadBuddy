import { ArrowLeftIcon, CheckIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../../api/client'
import { getSpool, resolveCode, type Resolved, type Spool } from '../../../api/filament'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { spoolName } from '../../../lib/filamentColour'
import type { InputField } from '../../../lib/flowInputs'
import { spoolCode } from '../../../lib/homeReturns'
import { parseRgba } from '../../../lib/rgba'
import { pickerSearch, takesSpools } from '../../../lib/scanAutoSend'
import { misfit } from '../../../lib/scanMisfit'
import { checkRead, parseRead } from '../../../lib/scanRead'
import { HandWay } from '../../filament/IdentifySpool'
import { reasonOf, withDetail } from '../../filament/identify/reason'
import { postTap } from '../../filament/identify/tapRead'
import type { Reading } from '../../../lib/webNfc'
import { RgbaSwatch } from '../../filament/RgbaSwatch'
import { ScanButton } from './ScanButton'

/** #8062 — a code scanned elsewhere (a station's own field) for the field named `field`; `n` counts the scans. */
export interface ScanOffer {
  field: string
  code: string
  n: number
  /** #8787 — false: fill the field and look it up, but never send by itself or open the picker (a code from an address, not a read on this page). */
  send?: boolean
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
 *
 * #8787 — a scan (the Scan button, a scanner's Enter, or a station's offer; not a field left
 * with Tab) that names a row the field takes calls `onMatch`, and the form may then send the
 * answer by itself. A scan with no match, in a field that takes spools, opens the spool picker
 * (`IdentifySpool`'s "Pick by hand") with the read in its search. A pick fills the field and
 * calls `onMatch`; "Back to the scan" closes the picker and sends nothing.
 *
 * A tag that holds no code (a bare UID, or a Bambu tag) is looked up through `postTap`
 * (`POST /filament/tags/reads`), and the code of the spool or place it names goes the way of a scan.
 * A tag on no spool, in a field that takes spools, opens the spool picker with its UID in the search.
 */
export function ScanField({
  id,
  expects,
  value,
  onChange,
  onMatch,
  onPending,
  onRefused,
  onId,
  autoFocus,
  common,
  offer,
}: {
  id?: string
  expects?: InputField['expects']
  value: string
  onChange: (next: string) => void
  /** #8787 — a scan named a row the field takes, by this code. */
  onMatch?: (code: string) => void
  /** #8787 — whether the field holds typed text that is not its answer yet and not refused, so another field's read must not send the form without it. */
  onPending?: (pending: boolean) => void
  /** Whether the field holds text it looked up and refused; its answer is then empty. */
  onRefused?: (refused: boolean) => void
  /** The id of the row the answer names, once a lookup has read it; null while there is none. */
  onId?: (id: string | null) => void
  autoFocus?: boolean
  common?: Record<string, unknown>
  offer?: ScanOffer
}) {
  const [looked, setLooked] = useState<Looked>(null)
  // What the person typed; the answer is only a code the check accepted.
  const [text, setText] = useState(value)
  /** #8787 — the spool picker's search, while it is open for a scan with no match. */
  const [picking, setPicking] = useState<ReturnType<typeof pickerSearch> | null>(null)
  // Counts edits and lookups: a result that is not the latest is dropped.
  const latest = useRef(0)
  // A lookup that answers after the field is gone drops its result: it must not set the form's answer.
  useEffect(
    () => () => {
      latest.current++
    },
    [],
  )
  const input = useRef<HTMLInputElement>(null)
  const spools = takesSpools(expects)
  // #8828 — a code the field looked up and refused is no answer that is on its way: it does not hold another field's send.
  const pending = text.trim() !== '' && text.trim() !== value && looked?.kind !== 'no'
  useEffect(() => {
    onPending?.(pending)
    // Only the flag's change matters; the callback is new on every draw.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending])
  const refused = looked?.kind === 'no'
  useEffect(() => {
    onRefused?.(refused)
    // Only the flag's change matters; the callback is new on every draw.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refused])

  const refuse = (why: string) => {
    onChange('')
    onId?.(null)
    setLooked({ kind: 'no', text: why })
  }
  const take = (code: string, named: Omit<Extract<Looked, { kind: 'ok' }>, 'kind' | 'code'> = {}, id?: string) => {
    onChange(code)
    onId?.(id ?? null)
    setText(code)
    setLooked({ kind: 'ok', code, ...named })
  }

  /** What a read ends in: the field takes its code (a scan may then send it), or refuses it (a scan may then open the picker). */
  function ends(typed: string, scanned: boolean) {
    return {
      took: (code: string, named: Omit<Extract<Looked, { kind: 'ok' }>, 'kind' | 'code'>, id: string) => {
        take(code, named, id)
        if (scanned) onMatch?.(code)
      },
      missed: (why: string) => {
        refuse(why)
        if (scanned && spools) setPicking(pickerSearch(typed))
      },
    }
  }

  /** The row's name (a spool's from its own page, with its colour), once the code is taken. */
  async function name(found: Resolved, mine: number, end: ReturnType<typeof ends>) {
    if (found.archived) return end.missed(`${found.code} is archived`)
    if (found.kind !== 'spool') return end.took(found.code, found.name ? { name: found.name } : {}, found.id)
    try {
      const spool = await getSpool(found.id)
      if (mine !== latest.current) return
      end.took(found.code, { name: spoolName({ spool }), ...colourOf(spool) }, found.id)
    } catch {
      if (mine === latest.current) end.took(found.code, found.name ? { name: found.name } : {}, found.id)
    }
  }

  async function look(typed: string, scanned = false) {
    const mine = ++latest.current
    setPicking(null)
    if (!typed.trim()) return setLooked(null)
    const end = ends(typed, scanned)
    const read = parseRead(typed)
    if (read && 'code' in read) {
      setText(read.code)
      const check = checkRead(read, expects)
      if (check.ok === false) return end.missed(check.reason)
      take(read.code)
      try {
        const found = await resolveCode(read.code)
        if (mine === latest.current) await name(found, mine, end)
      } catch (caught) {
        if (mine === latest.current) end.missed(unknownText(caught))
      }
      return
    }
    setLooked({ kind: 'busy' })
    if (read) {
      // An old spool label holds the spool's id: its number is the code.
      const check = checkRead(read, expects)
      if (check.ok === false) return end.missed(check.reason)
      try {
        const spool = await getSpool(read.id)
        if (mine !== latest.current) return
        const code = `S-${spool.number}`
        setText(code)
        const why = misfit({ kind: 'spool', code }, expects)
        if (why) return end.missed(why)
        if (spool.archived_at) return end.missed(`${code} is archived`)
        end.took(code, { name: spoolName({ spool }), ...colourOf(spool) }, spool.id)
      } catch (caught) {
        if (mine === latest.current) end.missed(caught instanceof ApiError && caught.status === 404 ? 'No spool has this label' : unknownText(caught))
      }
      return
    }
    try {
      const found = await resolveCode(typed.trim())
      if (mine !== latest.current) return
      const why = misfit(found, expects)
      if (why) return end.missed(why)
      await name(found, mine, end)
    } catch (caught) {
      if (mine === latest.current) end.missed(unknownText(caught))
    }
  }

  /** A tag with no code: the server names the spool it is on, or the thing its records name. */
  async function tagRead({ uid, records }: Reading) {
    const mine = ++latest.current
    setPicking(null)
    setLooked({ kind: 'busy' })
    let code: string | undefined
    try {
      const { result } = await postTap(uid, records)
      code = result.next === 'open_spool' && result.spool ? spoolCode(result.spool) : result.next === 'open_code' ? result.resolved?.code : undefined
    } catch (cause) {
      if (mine === latest.current) refuse(withDetail('ScadBuddy could not look up the tag', reasonOf(cause, 'try the tag again')))
      return
    }
    if (mine !== latest.current) return
    if (code === undefined) {
      refuse('This tag is on no spool and names no place. Scan the label, or type the code.')
      // As a scan with no match: the Spools search matches a tag's UID.
      if (spools) setPicking(pickerSearch(uid))
      return
    }
    setText(code)
    input.current?.focus()
    void look(code, true)
  }

  /** A spool picked in the picker fills the field as a matching scan does. */
  function picked(spool: Spool | null) {
    if (!spool) return
    latest.current++
    const code = spoolCode(spool)
    const why = misfit({ kind: 'spool', code }, expects)
    if (why) {
      setPicking(null)
      return refuse(why)
    }
    setPicking(null)
    take(code, { name: spoolName({ spool }), ...colourOf(spool) }, spool.id)
    onMatch?.(code)
  }

  function back() {
    setPicking(null)
    input.current?.focus()
  }

  // A scan made elsewhere fills this field and looks it up as if it was scanned here.
  const offered = offer?.n
  useEffect(() => {
    if (!offer || offered === undefined) return
    setText(offer.code)
    input.current?.focus()
    void look(offer.code, offer.send !== false)
    // Only a new scan (its number) acts; the offer's other parts come with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offered])

  return (
    <div className="flex flex-col gap-1.5">
      <ScanButton
        onRead={(raw) => {
          setText(raw)
          input.current?.focus()
          void look(raw, true)
        }}
        onTag={(reading) => void tagRead(reading)}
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
            setPicking(null)
            setText(event.target.value)
            onChange('')
            onId?.(null)
          }}
          onKeyDown={(event) => {
            // Enter ends a scan; it never submits the form.
            if (event.key !== 'Enter') return
            event.preventDefault()
            void look(text, true)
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
      {picking && (
        <div
          role="group"
          aria-label="Pick the spool"
          className="flex flex-col gap-2 rounded-xl border border-border bg-muted/40 p-3 text-sm"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              // The picker's own Escape: a dialog around the form stays open.
              event.stopPropagation()
              back()
            }
            // Enter in the picker's search never sends the form.
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium">No match. Pick the spool from the list.</p>
            <Button type="button" variant="ghost" size="sm" onClick={back}>
              <ArrowLeftIcon /> Back to the scan
            </Button>
          </div>
          <HandWay onIdentified={picked} initialSearch={picking.search} fromScan={picking.alone} />
        </div>
      )}
    </div>
  )
}
