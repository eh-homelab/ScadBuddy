import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ApiError } from '../../api/client'
import { charCount, listSystemPresets, presetFromSystem, problemCode, type PresetDetail, type PresetFromSystem, type SystemPreset } from '../../api/filamentPresets'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'
import { CommitMessageField, Failure, FIELD_WIDTH } from './PresetForms'
import { cutName, fromSystemFailure, messageOf, messageProblem, NAME_MAX, nozzleSizes, printerModels, WRITES_OFF_TEXT, type WriteFailure } from './presetWrites'

/** The most rows the list draws; a search finds the rest. */
const SHOWN_MAX = 100

/** A copy's default name: the Bambu process's, marked as ScadBuddy's, cut to the server's limit. */
const defaultName = (systemName: string) => cutName(`${systemName} (ScadBuddy)`)

const sizesText = (preset: SystemPreset) => {
  const sizes = nozzleSizes(preset.compatible_printers)
  return sizes.length > 0 ? sizes.map((size) => `${size} mm`).join(', ') : 'No nozzle named'
}

const modelsText = (preset: SystemPreset) => printerModels(preset.compatible_printers).join(', ')

/** The H2C's processes first, since a print offers only those, then the rest; each part by name. */
const forH2C = (preset: SystemPreset) => preset.compatible_printers.some((printer) => printer.startsWith('Bambu Lab H2C '))
const byPrinterThenName = (a: SystemPreset, b: SystemPreset) => Number(forH2C(b)) - Number(forH2C(a)) || a.name.localeCompare(b.name)

/** The words a search matches: the name and each printer the preset names. */
const searchDoc = (preset: SystemPreset) => [preset.name, ...preset.compatible_printers].join(' ').toLowerCase()

/**
 * A failure after which no copy can come of the try: a 4xx refusal, or a 503 that says the server
 * has no tree or no writes. Any other failure (`preset_write_pending`, a lost answer, which the client
 * gives as status 0, or a 5xx with no such code) may still make the copy.
 */
const isFinal = (cause: unknown) =>
  cause instanceof ApiError && ((cause.status >= 400 && cause.status < 500) || problemCode(cause) === 'no_system_presets' || problemCode(cause) === 'writes_not_configured')

/**
 * #9991 — a process preset of ScadBuddy's own over a Bambu Studio process: pick the process,
 * name the copy, then "Copy process". The copy inherits every value from the Bambu process. After a
 * failure that may still make the copy (`isFinal` false) the fields are fixed, so "Copy process"
 * sends the same body under the same `Idempotency-Key` and the server makes the copy once. After a
 * final refusal the fields open again under a new key, so another pick is not a reused key.
 */
export function FromSystemDialog({ onMade, onClose }: { onMade: (made: PresetDetail) => void; onClose: () => void }) {
  const [key, setKey] = useState(() => crypto.randomUUID())
  const [presets, setPresets] = useState<SystemPreset[] | null>(null)
  const [loadFailure, setLoadFailure] = useState<WriteFailure | null>(null)
  const [loading, setLoading] = useState(true)
  const [reads, setReads] = useState(0)
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [named, setNamed] = useState(false)
  const [message, setMessage] = useState('')
  const [frozen, setFrozen] = useState<PresetFromSystem | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  const [off, setOff] = useState(false)
  const nameId = useId()
  const listId = useId()
  const searchRef = useRef<HTMLInputElement>(null)

  // Each read is the effect's, so its cleanup drops the answer of a read the dialog no longer waits for.
  useEffect(() => {
    let live = true
    setLoading(true)
    listSystemPresets('process').then(
      (rows) => {
        if (!live) return
        setPresets(rows)
        setLoadFailure(null)
        setLoading(false)
      },
      (cause: unknown) => {
        if (!live) return
        const next = fromSystemFailure(cause)
        setLoadFailure(next)
        if (next.off) setOff(true)
        setLoading(false)
      },
    )
    return () => {
      live = false
    }
  }, [reads])

  const needle = search.trim().toLowerCase()
  const sorted = useMemo(() => [...(presets ?? [])].sort(byPrinterThenName), [presets])
  const matches = useMemo(() => sorted.filter((preset) => !needle || searchDoc(preset).includes(needle)), [sorted, needle])
  const shown = matches.slice(0, SHOWN_MAX)

  const locked = busy || frozen !== null
  const trimmed = name.trim()
  const nameProblem =
    picked === null
      ? null
      : trimmed === ''
        ? 'Give the copy a name.'
        : trimmed === picked
          ? "Give the copy a name other than the Bambu process's. The copy inherits from it, so the two cannot share a name."
          : charCount(trimmed) > NAME_MAX
            ? `A name is at most ${NAME_MAX} characters.`
            : null
  const ready = frozen !== null || (picked !== null && nameProblem === null && messageProblem(message) === null)

  const pick = (systemName: string) => {
    setPicked(systemName)
    // The name follows the pick until it is typed in.
    if (!named) setName(defaultName(systemName))
  }

  const copy = async () => {
    if (!ready || picked === null) return
    const text = messageOf(message)
    const body: PresetFromSystem = frozen ?? { kind: 'process', system_name: picked, name: trimmed, ...(text === undefined ? {} : { message: text }) }
    setBusy(true)
    setFailure(null)
    try {
      onMade(await presetFromSystem(body, key))
    } catch (cause) {
      const next = fromSystemFailure(cause)
      if (next.off) setOff(true)
      setFailure(next.off ? { ...next, text: WRITES_OFF_TEXT } : next)
      if (isFinal(cause)) {
        setKey(crypto.randomUUID())
        setFrozen(null)
      } else {
        setFrozen(body)
      }
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        className="flex max-h-[90vh] flex-col sm:max-w-2xl"
        onOpenAutoFocus={(event) => {
          // The person picks a Bambu process first, so the focus starts in its search.
          event.preventDefault()
          searchRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>New from a Bambu process</DialogTitle>
          <DialogDescription>
            The copy is a process preset of ScadBuddy&apos;s own. It inherits every setting from the Bambu process you pick. Change any of them on its page.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          <section aria-labelledby={`${listId}-title`} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`${listId}-title`} className="text-[13px] font-medium">
                Bambu process
              </h3>
              <Input
                ref={searchRef}
                type="search"
                aria-label="Search Bambu processes"
                placeholder="Layer height, name or printer"
                value={search}
                disabled={locked}
                onChange={(event) => setSearch(event.target.value)}
                className="h-8 w-full text-[13px] sm:w-64"
              />
            </div>
            <div className="max-h-64 overflow-y-auto rounded-md border">
              {loadFailure ? (
                <div className="flex flex-col items-start gap-2 px-3 py-2">
                  <p role="alert" className="text-[13px] text-warn">
                    {loadFailure.off ? WRITES_OFF_TEXT : loadFailure.text}
                  </p>
                  {!loadFailure.off && (
                    <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => setReads((count) => count + 1)}>
                      {loading ? 'Reading…' : 'Read again'}
                    </Button>
                  )}
                </div>
              ) : presets === null ? (
                <p className="px-3 py-2 text-[13px] text-muted-foreground">Reading Bambu Studio&apos;s process presets…</p>
              ) : shown.length === 0 ? (
                <p className="px-3 py-2 text-[13px] text-muted-foreground">{presets.length === 0 ? 'Bambu Studio on this server has no process presets.' : `No Bambu process matches “${search.trim()}”.`}</p>
              ) : (
                <RadioGroup value={picked ?? ''} onValueChange={pick} aria-labelledby={`${listId}-title`} disabled={locked} className="gap-0 divide-y">
                  {shown.map((preset, at) => {
                    const id = `${listId}-${at}`
                    return (
                      <label
                        key={preset.name}
                        htmlFor={`${id}-radio`}
                        className={cn('flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[13px] hover:bg-muted/40', picked === preset.name && 'bg-primary/5', locked && 'cursor-not-allowed')}
                      >
                        <RadioGroupItem value={preset.name} id={`${id}-radio`} aria-labelledby={`${id}-name ${id}-models ${id}-sizes`} />
                        <span id={`${id}-name`} className="min-w-0 font-medium [overflow-wrap:anywhere]">
                          {preset.name}
                        </span>
                        <span className="ml-auto flex shrink-0 items-baseline gap-2 text-[12px] text-muted-foreground" title={preset.compatible_printers.join('\n')}>
                          <span id={`${id}-models`} className={cn('max-w-[12rem] truncate', forH2C(preset) && 'text-foreground')}>
                            {modelsText(preset)}
                          </span>
                          <span id={`${id}-sizes`} className="tabular-nums">
                            {sizesText(preset)}
                          </span>
                        </span>
                      </label>
                    )
                  })}
                </RadioGroup>
              )}
            </div>
            {matches.length > shown.length && <p className="text-[12px] text-muted-foreground">{`Showing the first ${shown.length} of ${matches.length}. Search to find the rest.`}</p>}
          </section>

          <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-1 text-[13px]">
              <label htmlFor={nameId} className="font-medium">
                Name
              </label>
              <Input
                id={nameId}
                value={name}
                placeholder="Pick a Bambu process first"
                disabled={picked === null || locked}
                aria-invalid={nameProblem !== null}
                aria-describedby={picked ? `${nameId}-hint` : undefined}
                onChange={(event) => {
                  setNamed(true)
                  setName(event.target.value)
                }}
                className={cn(FIELD_WIDTH, 'text-[13px]')}
              />
              {picked && (
                <p id={`${nameId}-hint`} className="text-muted-foreground">
                  {`Inherits from ${picked}.`}
                </p>
              )}
              {nameProblem && (
                <p role="alert" className="text-warn">
                  {nameProblem}
                </p>
              )}
            </div>
            <CommitMessageField value={message} onChange={setMessage} disabled={locked || off} />
            {failure && <Failure failure={failure} />}
          </section>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || off || !ready} onClick={copy}>
            {busy ? 'Copying…' : 'Copy process'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
