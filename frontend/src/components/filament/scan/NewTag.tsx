import { LinkIcon, PlusIcon } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../../api/client'
import { postTagRead, type DecodedSpool, type NdefRecord, type Spool, type TagReadResult } from '../../../api/filament'
import { filamentLinks } from '../../../lib/filamentLinks'
import { spoolCode } from '../../../lib/homeReturns'
import { DefinedFields } from '../../entities/DefinedFields'
import { HandWay } from '../IdentifySpool'
import { RgbaSwatch } from '../RgbaSwatch'
import { BambuFields, type BambuTag } from './BambuFields'
import { OpenPrintTagFields, type OpenPrintTag } from './OpenPrintTagFields'
import { PhotoButtons, type HeldPhotos } from './PhotoButtons'
import { TagCandidates } from './TagCandidates'
import { candidatesOf } from './candidates'
import { useSpoolFromTag } from './useSpoolFromTag'
import { Button } from '@/components/ui/button'

const FORMAT_NAMES: Record<DecodedSpool['format'], string> = { openspool: 'OpenSpool', opentag3d: 'OpenTag3D' }

function range(min: number | null | undefined, max: number | null | undefined): string | null {
  if (min != null && max != null) return min === max ? `${min} °C` : `${min}–${max} °C`
  if (min != null) return `from ${min} °C`
  if (max != null) return `up to ${max} °C`
  return null
}

/** A warning for a field read and then cut, as the backend's `_capped` words it. */
const CUT = / cut to 128 characters$/

/** What the tag's records decode to: only the fields that are set. */
export function DecodedFields({ decoded }: { decoded: DecodedSpool }) {
  const warnings = decoded.warnings ?? []
  const cut = warnings.filter((one) => CUT.test(one)).map((one) => one.replace(CUT, ''))
  const unread = warnings.filter((one) => !CUT.test(one))
  const rows: [string, ReactNode][] = [['Format', `${FORMAT_NAMES[decoded.format]} ${decoded.version}`.trim()]]
  const material = [decoded.material, decoded.subtype].filter(Boolean).join(' ')
  if (material) rows.push(['Material', material])
  if (decoded.brand) rows.push(['Brand', decoded.brand])
  if (decoded.rgba || decoded.colour_name) {
    rows.push([
      'Colour',
      <span key="colour" className="inline-flex items-center gap-2">
        {decoded.rgba && <RgbaSwatch rgba={decoded.rgba} size="sm" />}
        {decoded.colour_name ?? decoded.rgba}
      </span>,
    ])
  }
  const extra = decoded.extra_colours ?? []
  if (extra.length > 0) {
    rows.push([
      'More colours',
      <span key="extra" className="inline-flex flex-wrap items-center gap-2">
        {extra.map((rgba, at) => (
          <span key={at} className="inline-flex items-center gap-1">
            <RgbaSwatch rgba={rgba} size="sm" />
            {rgba}
          </span>
        ))}
      </span>,
    ])
  }
  if (decoded.diameter_mm != null) rows.push(['Diameter', `${Number(decoded.diameter_mm)} mm`])
  const nozzle = range(decoded.nozzle_temp_min, decoded.nozzle_temp_max)
  if (nozzle) rows.push(['Nozzle', nozzle])
  const bed = range(decoded.bed_temp_min, decoded.bed_temp_max)
  if (bed) rows.push(['Bed', bed])
  if (decoded.label_weight_g != null) rows.push(['Weight', `${decoded.label_weight_g} g`])
  // The tag's own keys that ScadBuddy does not use: untrusted, so shown only as text.
  const other = Object.entries(decoded.other_keys ?? {})
  return (
    <section aria-label="On the tag" className="rounded-xl border border-border bg-card p-4">
      <h2 className="mb-2 font-medium">On the tag</h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {other.length > 0 && (
        <section aria-label="Other keys on the tag" className="mt-3 border-t border-border pt-3">
          <h3 className="text-sm font-medium">Other keys on the tag</h3>
          <p className="text-sm text-muted-foreground">ScadBuddy does not use these.</p>
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            {other.map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="break-all text-muted-foreground">{key}</dt>
                <dd className="min-w-0 break-all">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {cut.length > 0 && <p className="mt-2 text-warn">Cut to 128 characters: {cut.join(', ')}.</p>}
      {unread.length > 0 && <p className="mt-2 text-warn">Some fields could not be read: {unread.join(', ')}.</p>}
    </section>
  )
}

const reasonOf = (cause: unknown, fallback: string) => (cause instanceof ApiError ? cause.detail : fallback)

export interface NewTagProps {
  uid: string
  records: NdefRecord[]
  result: TagReadResult
  /** The read again after the bind: it holds the spool now. */
  onBound: (result: TagReadResult) => void
  held?: HeldPhotos
  onHeld?: (held: HeldPhotos) => void
}

/**
 * #7273 screen 3 — a tag no spool holds: first the spools it may belong to, its last spool
 * first (#8633, #8472), then what the tag says (a Bambu tag's fields or the decoded records),
 * the label photos (held until a spool exists), "Create a spool from this tag" from the read's
 * draft, and the shared "Pick by hand" list to bind it to a spool (#8756).
 */
export function NewTag({ uid, records, result, onBound, held, onHeld }: NewTagProps) {
  const headingId = useId()
  const [binding, setBinding] = useState(false)
  const [bindError, setBindError] = useState<string | null>(null)
  // The spool the shared list has picked. An arrow key picks too, so a pick alone binds nothing: "Bind to S-n" does.
  const [picked, setPicked] = useState<Spool | null>(null)
  // #7703 and the kept spool of a failed bind (`made`): the next tap binds it, and makes none.
  const { schema, defined, setDefined, fieldErrors, made, busy: making, error: makeError, create: makeAndBind } = useSpoolFromTag(uid, records, result.draft)
  const busy = binding || making
  // #8633, #8472: the spools core ranks for a tag no spool holds.
  const candidates = useMemo(() => candidatesOf(result), [result])
  const error = bindError ?? makeError

  async function create() {
    setBindError(null)
    const next = await makeAndBind()
    if (next) onBound(next)
  }

  async function choose(spool: Pick<Spool, 'id' | 'number'>) {
    if (busy) return
    setBinding(true)
    setBindError(null)
    try {
      onBound(await postTagRead({ uid, tag_type: null, records, bind_spool_id: spool.id }))
    } catch (cause) {
      setBindError(`ScadBuddy could not bind the tag to spool ${spoolCode(spool)}. ${reasonOf(cause, 'Try again.')}`)
    } finally {
      setBinding(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <p className="font-medium">No spool holds this tag.</p>
      {!made && <TagCandidates candidates={candidates} busy={busy} onChoose={(candidate) => void choose({ id: candidate.spool_id, number: candidate.number })} />}
      {result.bambu && <BambuFields bambu={result.bambu as BambuTag} />}
      {result.openprinttag && <OpenPrintTagFields tag={result.openprinttag as unknown as OpenPrintTag} />}
      {result.decoded ? (
        <DecodedFields decoded={result.decoded} />
      ) : (
        !result.bambu && !result.openprinttag && <p className="text-muted-foreground">The tag holds no spool data ScadBuddy can read.</p>
      )}
      <PhotoButtons spool={null} held={held} onHeld={onHeld} />
      {!made && result.draft && <DefinedFields schema={schema} values={defined} onChange={setDefined} errors={fieldErrors} />}
      {made ? (
        <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void create()}>
          <LinkIcon /> Bind to spool #{made.number}
        </Button>
      ) : result.draft ? (
        <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void create()}>
          <PlusIcon /> Create a spool from this tag
        </Button>
      ) : (
        <Link to={filamentLinks.newSpool} className="underline">
          Make the spool by hand
        </Link>
      )}
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        <h2 id={headingId} className="font-medium">
          Bind to a spool
        </h2>
        <HandWay onIdentified={setPicked} />
        {picked && (
          <Button type="button" className="h-12 text-base" disabled={busy} onClick={() => void choose(picked)}>
            <LinkIcon /> Bind to {spoolCode(picked)}
          </Button>
        )}
      </section>
    </div>
  )
}
