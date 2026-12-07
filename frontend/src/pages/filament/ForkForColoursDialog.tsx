import { CheckIcon, GitForkIcon } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { getType, listCatalog, listTypes, setTypePresets, type SpoolType, type TypePresetInput } from '../../api/filament'
import { charCount, forkPreset, type PresetDetail } from '../../api/filamentPresets'
import { RgbaSwatch } from '../../components/filament/RgbaSwatch'
import { filamentLinks } from '../../lib/filamentLinks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { catalogKey } from '@/lib/catalogKey'
import { cn } from '@/lib/utils'
import { count } from './plural'
import { colourForkName, forkFailure, NAME_MAX } from './presetWrites'

/** The colour a type is called by: its colour name, else its number. */
const colourOf = (type: Pick<SpoolType, 'colour_name' | 'number'>) => type.colour_name?.trim() || `T-${type.number}`

/** A fork's default name: the type's colour put before the preset name's ` @` suffix. */
const forkNameFor = (presetName: string, type: Pick<SpoolType, 'colour_name' | 'number'>) => colourForkName(presetName, colourOf(type))

/**
 * Where one type is: its fork made (`fork`), its binding written (`bound`), and the last step's
 * failure. A `final` failure is a refusal that the same request gets again, so "Try again" skips it.
 */
interface Progress {
  fork: PresetDetail | null
  bound: boolean
  running: boolean
  failure: string | null
  final: boolean
}

const NOT_STARTED: Progress = { fork: null, bound: false, running: false, failure: null, final: false }

/** A 4xx the server would send again for the same request; a timeout and a rate limit can pass. */
const refused = (cause: unknown) => cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408 && cause.status !== 429

const FINAL_HINT = 'Close this, then fork this colour again.'

const typeFailure = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The type could not be bound. Try again.')

/** What a closed dialog made: the forks, and the colours of the picked types that are not bound. */
export interface ColoursOutcome {
  forks: PresetDetail[]
  unbound: string[]
}

/**
 * The type's bindings with the one for `printer_model` and `nozzle_diameter` set to the fork;
 * every other row as it was.
 */
function boundTo(rows: TypePresetInput[], fork: PresetDetail, printerModel: string, nozzle: string): TypePresetInput[] {
  const row: TypePresetInput = { printer_model: printerModel, nozzle_diameter: nozzle, slicer_filament: fork.ref, slicer_filament_name: fork.name }
  const at = rows.findIndex((one) => one.printer_model === printerModel && one.nozzle_diameter === nozzle)
  return at === -1 ? [...rows, row] : rows.map((one, index) => (index === at ? row : one))
}

/**
 * #9990 — one fork of a preset for each spool type picked, each type then bound to its fork for
 * the preset's printer model and nozzle. Each type has one `Idempotency-Key` for the dialog's life,
 * and once a run starts the picks and names are fixed, so "Try again" sends the same fork again
 * (the server answers the first one) and skips each step that is done.
 */
export function ForkForColoursDialog({
  preset,
  onDone,
  onClose,
  onOff,
}: {
  preset: PresetDetail
  onDone: (forks: PresetDetail[]) => void
  onClose: (outcome: ColoursOutcome) => void
  /** 503 `writes_not_configured`: the server has no writes, so no retry can help. */
  onOff: () => void
}) {
  const [opened] = useState(preset)
  const printerModel = opened.printer_model!
  const nozzle = opened.nozzle_diameter!
  const [types, setTypes] = useState<SpoolType[] | null>(null)
  const [materials, setMaterials] = useState<Map<string, string[]> | null>(null)
  const [showAll, setShowAll] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<SpoolType[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [progress, setProgress] = useState<Record<string, Progress>>({})
  const [started, setStarted] = useState(false)
  const [running, setRunning] = useState(false)
  const keys = useRef(new Map<string, string>())
  const keyOf = (typeId: string) => {
    if (!keys.current.has(typeId)) keys.current.set(typeId, crypto.randomUUID())
    return keys.current.get(typeId)!
  }

  useEffect(() => {
    let live = true
    listTypes().then(
      (rows) => live && setTypes([...rows].sort((a, b) => colourOf(a).localeCompare(colourOf(b)) || a.code.localeCompare(b.code))),
      () => live && setLoadFailed(true),
    )
    // A type names its material by id: the names and aliases come from the catalog, archived rows too
    // (a type keeps its archived material). Without them every type is listed.
    listCatalog('materials', { includeArchived: true }).then(
      (rows) => live && setMaterials(new Map(rows.map((row) => [row.id, [row.name, ...(row.aliases ?? [])].map(catalogKey)]))),
      () => live && setMaterials(new Map()),
    )
    return () => {
      live = false
    }
  }, [])

  const material = catalogKey(opened.filament_type ?? '') || null
  const canNarrow = material !== null && materials !== null && materials.size > 0
  const narrowed = canNarrow && !showAll
  const needle = search.trim().toLowerCase()
  const shown = useMemo(() => {
    const brand = (types ?? []).find((type) => type.id === opened.type_id)?.brand_id ?? null
    const own = (type: SpoolType) => brand !== null && type.brand_id === brand
    return (types ?? [])
      .filter((type) => !narrowed || material !== null && materials?.get(type.material_id)?.includes(material))
      .filter((type) => !needle || [type.code, type.colour_name ?? '', `t-${type.number}`].some((text) => text.toLowerCase().includes(needle)))
      .sort((a, b) => Number(own(b)) - Number(own(a)))
  }, [types, materials, material, narrowed, needle, opened.type_id])
  const isPicked = (id: string) => picked.some((one) => one.id === id)
  const toggle = (type: SpoolType, on: boolean) => {
    if (on) {
      setPicked((was) => (was.some((one) => one.id === type.id) ? was : [...was, type]))
      setNames((was) => (type.id in was ? was : { ...was, [type.id]: forkNameFor(opened.name, type) }))
    } else setPicked((was) => was.filter((one) => one.id !== type.id))
  }

  const nameProblem = (id: string) => {
    const name = (names[id] ?? '').trim()
    if (name === '') return 'Give the fork a name.'
    return charCount(name) > NAME_MAX ? `A name is at most ${NAME_MAX} characters.` : null
  }
  const ready = picked.length > 0 && picked.every((type) => nameProblem(type.id) === null)
  const stateOf = (id: string) => progress[id] ?? NOT_STARTED
  const allBound = started && picked.every((type) => stateOf(type.id).bound)
  const canRetry = picked.some((type) => stateOf(type.id).failure !== null && !stateOf(type.id).final)
  const doneRef = useRef<HTMLButtonElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  // The run disables the focused button, and its end swaps the footer: the focus goes to the next step.
  useEffect(() => {
    if (!started || running) return
    ;(doneRef.current ?? retryRef.current ?? closeRef.current)?.focus()
  }, [started, running])

  const run = async () => {
    setStarted(true)
    setRunning(true)
    // The run reads and writes its own copy: a state update lands after the await, not inside it.
    const now: Record<string, Progress> = { ...progress }
    const put = (id: string, next: Partial<Progress>) => {
      now[id] = { ...(now[id] ?? NOT_STARTED), ...next }
      setProgress({ ...now })
    }
    for (const type of picked) {
      let fork = now[type.id]?.fork ?? null
      if (now[type.id]?.bound || now[type.id]?.final) continue
      put(type.id, { running: true, failure: null })
      if (!fork) {
        try {
          fork = await forkPreset(opened.id, (names[type.id] ?? '').trim(), keyOf(type.id), undefined, type.id)
          put(type.id, { fork })
        } catch (cause) {
          const failure = forkFailure(cause)
          if (failure.off) {
            setRunning(false)
            // Forks an earlier type made are reported, as a close reports them, before the page closes the dialog.
            const forks = picked.map((one) => now[one.id]?.fork ?? null).filter((one): one is PresetDetail => one !== null)
            if (forks.length > 0) onClose({ forks, unbound: picked.filter((one) => !now[one.id]?.bound).map(colourOf) })
            onOff()
            return
          }
          const final = !failure.pending && refused(cause)
          put(type.id, { running: false, failure: final ? `${failure.text} ${FINAL_HINT}` : failure.text, final })
          continue
        }
      }
      try {
        const detail = await getType(type.id)
        const rows = detail.presets.map(({ printer_model, nozzle_diameter, slicer_filament, slicer_filament_name }) => ({ printer_model, nozzle_diameter, slicer_filament, slicer_filament_name }))
        await setTypePresets(type.id, boundTo(rows, fork, printerModel, nozzle))
        put(type.id, { running: false, bound: true })
      } catch (cause) {
        const final = refused(cause)
        put(type.id, { running: false, failure: final ? `${typeFailure(cause)} ${FINAL_HINT}` : typeFailure(cause), final })
      }
    }
    setRunning(false)
  }

  const made = picked.map((type) => stateOf(type.id).fork).filter((fork): fork is PresetDetail => fork !== null)
  const close = () => onClose({ forks: made, unbound: started ? picked.filter((type) => !stateOf(type.id).bound).map(colourOf) : [] })

  return (
    <Dialog open onOpenChange={(open) => !open && !running && close()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Fork for colours</DialogTitle>
          <DialogDescription>
            {`One fork of ${opened.name} for each spool type you pick. Each type then slices with its own fork on the ${printerModel} with the ${nozzle} mm nozzle. Its other printers and nozzles keep their presets.`}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {!started && (
            <section aria-labelledby="fork-colours-types" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="fork-colours-types" className="text-[13px] font-medium">
                  Spool types
                </h3>
                {canNarrow && (
                  <label className="flex items-center gap-2 text-[13px]">
                    <Switch size="sm" checked={showAll} onCheckedChange={setShowAll} aria-label="Show all types" />
                    Show all types
                  </label>
                )}
                <Input type="search" aria-label="Search types" placeholder="Colour, code or T-number" value={search} onChange={(event) => setSearch(event.target.value)} className="h-8 w-full text-[13px] sm:w-64" />
              </div>
              <div className="max-h-56 overflow-y-auto rounded-md border">
                {loadFailed ? (
                  <p role="alert" className="px-3 py-2 text-[13px] text-warn">
                    The spool types could not be loaded. Close this and try again.
                  </p>
                ) : types === null || materials === null ? (
                  <p className="px-3 py-2 text-[13px] text-muted-foreground">Loading spool types…</p>
                ) : shown.length === 0 ? (
                  <p className="px-3 py-2 text-[13px] text-muted-foreground">{types.length === 0 ? 'There are no spool types yet.' : !needle && narrowed ? `No ${opened.filament_type?.trim()} type yet. Turn on "Show all types" to see the rest.` : `No type matches “${search.trim()}”.`}</p>
                ) : (
                  <ul className="divide-y">
                    {shown.map((type) => (
                      <li key={type.id}>
                        <label className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[13px] hover:bg-muted/40">
                          <Checkbox aria-label={`${colourOf(type)} (${type.code})`} checked={isPicked(type.id)} onCheckedChange={(on) => toggle(type, on === true)} />
                          <RgbaSwatch rgba={type.rgba} size="sm" />
                          <span className="font-medium">{colourOf(type)}</span>
                          <span className="ml-auto truncate font-mono text-[12px] text-muted-foreground">{type.code}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}

          <section aria-labelledby="fork-colours-forks" className="flex flex-col gap-2">
            <h3 id="fork-colours-forks" className="text-[13px] font-medium">
              {picked.length === 0 ? 'Forks' : `Forks, ${count(picked.length, 'type')}`}
            </h3>
            {picked.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">Pick a spool type above. Each one gets a fork of its own.</p>
            ) : (
              <ol className="flex flex-col gap-1.5">
                {picked.map((type) => {
                  const state = stateOf(type.id)
                  const problem = started ? null : nameProblem(type.id)
                  return (
                    <li
                      key={type.id}
                      aria-label={`${colourOf(type)} (${type.code})`}
                      className={cn('grid grid-cols-[auto_1fr] items-center gap-x-2.5 gap-y-1 rounded-md border px-2.5 py-2 sm:grid-cols-[auto_9rem_1fr_auto]', state.bound && 'border-primary/40 bg-primary/5')}
                    >
                      <RgbaSwatch rgba={type.rgba} size="md" />
                      <span className="min-w-0 truncate text-[13px] font-medium" title={type.code}>
                        {colourOf(type)}
                      </span>
                      <Input
                        aria-label={`Name of the ${colourOf(type)} fork`}
                        value={names[type.id] ?? ''}
                        disabled={started}
                        aria-invalid={problem !== null}
                        onChange={(event) => setNames((was) => ({ ...was, [type.id]: event.target.value }))}
                        className="col-span-2 h-8 text-[13px] sm:col-span-1"
                      />
                      <Step state={state} />
                      {problem && (
                        <p role="alert" className="col-span-2 text-[13px] text-warn sm:col-span-4">
                          {problem}
                        </p>
                      )}
                      {state.failure && (
                        <p role="alert" className="col-span-2 text-[13px] text-warn sm:col-span-4">
                          {state.failure}
                        </p>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
          </section>
        </div>

        <DialogFooter>
          {allBound ? (
            <Button ref={doneRef} type="button" onClick={() => onDone(made)}>
              Done
            </Button>
          ) : (
            <>
              <Button ref={closeRef} type="button" variant="outline" disabled={running} onClick={close}>
                {started ? 'Close' : 'Cancel'}
              </Button>
              {started && canRetry && !running ? (
                <Button ref={retryRef} type="button" onClick={run}>
                  Try again
                </Button>
              ) : (
                <Button type="button" disabled={!ready || started} onClick={run}>
                  {running ? 'Forking…' : 'Fork and bind'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * A type's step: nothing before the run, the step in progress, then `Forked` or `Bound` with the
 * fork's link. The cell stays in place as a live region, so a screen reader hears each step.
 */
function Step({ state }: { state: Progress }) {
  return (
    <span role="status" className="col-span-2 flex items-center gap-1.5 text-[13px] whitespace-nowrap sm:col-span-1">
      {state.running ? (
        <span className="text-muted-foreground">{state.fork ? 'Binding…' : 'Forking…'}</span>
      ) : (
        state.fork && (
          <>
            {state.bound ? <CheckIcon aria-hidden className="size-3.5 text-primary" /> : <GitForkIcon aria-hidden className="size-3.5 text-muted-foreground" />}
            <span className={cn(state.bound ? 'font-medium' : 'text-muted-foreground')}>{state.bound ? 'Bound' : 'Forked'}</span>
            <Link to={filamentLinks.preset(state.fork.id)} className="font-mono text-[12px] text-muted-foreground underline-offset-4 hover:underline">
              {state.fork.ref}
            </Link>
          </>
        )
      )}
    </span>
  )
}
