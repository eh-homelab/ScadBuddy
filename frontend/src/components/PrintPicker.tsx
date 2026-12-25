import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { USER_ONLY } from '../agent/dom'
import { api, ApiError, mayHaveRun, nextRackAlgorithmVersion, rackAlgorithmSave } from '../api/client'
import type {
  AnalysisRequest,
  TraySpoolLink,
  UnknownTray,
  PrinterRow,
  AnalysisTarget,
  BatchSummary,
  FilamentOptions,
  FilamentWarning,
  ModelPrintChoices,
  NozzlePlan as NozzlePlanView,
  Output,
  PartSettingsMap,
  PrintOptions,
  PrintOptionsState,
  PrintRunRequest,
  PrintRunResult,
  PrintSequence,
  OrderItemPrintRequest,
  Quote,
  RequotePrice,
  RequotePrintRequest,
  SliceQuoteRequest,
  SupportsChoice,
  PrimeTowerChoice,
  RackAlgorithm,
  Filament,
  SpoolOption,
  VirtualTarget,
} from '../api/types'
import {
  arrangedName,
  arrangedNote,
  backfillFailures,
  backfillIds,
  backfillNote,
  backfillOutputs,
  GOAL_LABELS,
  needsBackfill,
  runArrange,
  type ArrangeGoal,
} from '../lib/arrange'
import { traceAction } from '../lib/traceAction'
import { BackfillProgress, BackfillPrompt } from './BackfillPrompt'
import { openExternal } from '../lib/embed'
import { plateLabel } from '../lib/plate'
import { PRINTER_TOPICS, registryNews } from '../lib/printerRegistry'
import { firstPlate, offeredChoice, plateFields, plateKey, platesSummary, singlePlate, withPlate } from '../lib/plateChoice'
import { resolvedColors } from '../lib/plateColors'
import { checkPlan, slicedPlateSlots, withSlicedGrams } from '../lib/filaments'
import { useFilamentProfiles } from '../lib/filamentProfiles'
import { changedAny, filamentChanges, partChanges, processChanges, takenCount } from '../lib/fileSettings'
import {
  apiParts,
  comparedBaseline,
  samePartSettings,
  sentPartSettings,
  slotBaseline,
  slotBaselines,
  withoutDefaults,
  withoutSeededDefaults,
} from '../lib/partSettings'
import { dumpedChoices, ownPresetChosen, printChoicesOf, sliceOverrides } from '../lib/printChoices'
import {
  filamentChangedCount,
  filamentSettingsText,
  printedFilamentSettings,
  sentFilamentSettings,
  sentOverrides,
} from '../lib/processOverrides'
import { useProcessValues } from '../lib/useProcessValues'
import { linkedRegistryPrinter, resolveOptions } from '../lib/printOptions'
import {
  attachPrintToProject,
  optionsSubject,
  printSubject,
  sourceApi,
  sourceKey,
  type PrintSource,
} from '../lib/printSource'
import { useAsync } from '../lib/useAsync'
import { CarryBox, useFilamentPlan } from '../lib/useFilamentPlan'
import { usePrintCheck } from '../lib/usePrintCheck'
import { sliceErrors, sliceHoldOf } from '../lib/sliceHold'
import { usePreviewSlice } from '../lib/usePreviewSlice'
import { type PrintRoute, routeDescription, unansweredAdvice } from '../lib/printRoute'
import { sliceWaitsForRepair } from '../lib/sliceRepairWait'
import { asSliced } from '../lib/slicedSides'
import { usePrintChoices } from '../lib/usePrintChoices'
import { usePrintProgress } from '../lib/usePrintProgress'
import { printRunBody, problemWarnings, useRunPrint } from '../lib/useRunPrint'
import { FilamentPicker, WarningList } from './FilamentPicker'
import { AdvancedSwitch } from './print/AdvancedSwitch'
import { ColourMatchSwitch } from './print/ColourMatchSwitch'
import { FileSettingsSwitch } from './print/FileSettingsSwitch'
import { FilamentValuesSwitch } from './print/FilamentValuesSwitch'
import { MeshRepairSwitch } from './print/MeshRepairSwitch'
import { AnalyzerPanel } from './print/AnalyzerPanel'
import { CopiesField } from './print/CopiesField'
import { FooterStatus } from './print/FooterStatus'
import { useSliceCost } from '../lib/useSliceCost'
import { NozzlePlanLine, NozzlePlanStep } from './print/NozzlePlan'
import { PrintSection } from './print/PrintSection'
import { usePrintSections, type SectionId } from './print/printSections'
import { PrintSummary, summaryCell, type SummaryId, type SummaryItem } from './print/PrintSummary'
import { NozzleStep } from './print/NozzleStep'
import { PartSettingsDisclosure } from './print/PartSettingsDisclosure'
import { PreviewPane } from './print/PreviewPane'
import { TrayQuestion } from './print/TrayQuestion'
import { linkKey, linkOf, spoolIdOf, useDeclinedTrays } from '../lib/trays'
import { PrintVerdict } from './print/PrintVerdict'
import { PlatePreviewDialog } from './print/PlatePreviewDialog'
import { PlatesToPrint } from './print/PlatesToPrint'
import { PlateStep } from './print/PlateStep'
import { plateSwapReminder } from './print/plateSwap'
import { SlotPreset } from './print/SlotPreset'
import { FilamentProfilesStep } from './print/FilamentProfilesStep'
import { PrintSequenceStep } from './print/PrintSequenceStep'
import { SupportsStep } from './print/SupportsStep'
import { PrimeTowerStep } from './print/PrimeTowerStep'
import { TowerConflictNotice } from './print/TowerConflictNotice'
import { analysisTower, overriddenTowerKeys } from '../lib/primeTower'
import { overriddenSupportKeys } from '../lib/supports'
import { SlicerDefaults } from './print/SlicerDefaults'
import { FilamentSettingsEditor, SlicerSettingsEditor } from './print/SlicerSettingsEditor'
import { SlicedSettings } from './print/SlicedSettings'
import { slicedEstimate } from '../lib/slicedEstimate'
import { QualityStep } from './print/QualityStep'
import { processLabel } from './print/processLabel'
import { QueuedPanel } from './print/QueuedPanel'
import { PrinterNowNotice } from './print/PrinterNowNotice'
import { printerNowView, usePrinterNow } from './print/printerNow'
import { RackNozzleLine, RackNozzleStep } from './print/RackNozzle'
import { PrintOptionsDisclosure } from './PrintOptionsDisclosure'
import { DesignInputs, type ItemDesign } from './orders/DesignInputs'
import { QuoteSupport, SlotPricing } from './orders/QuoteFilaments'
import { spoolFilament } from '../lib/spoolFilament'
import { refusalText } from './orders/refusal'
import { RequoteConfirm } from './orders/RequoteConfirm'
import { breadcrumbs, type ProjectList, useProjectList } from '../lib/projects'
import { ProjectPicker } from './ProjectPicker'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Spinner } from './ui/spinner'
import { bambuddyBase, bambuddyLink, webUrls } from '../lib/bambuddyLinks'
import { lanBlockReason } from '../lib/lanBlock'
import { Link } from 'react-router'
import { HISTORY_PATH } from './prints/prints'

/**
 * The print dialog, spool-first (docs/superpowers/specs/2026-09-27-spool-first-print-design.md).
 *
 * You choose what you actually think about — the spools from the inventory, the nozzle
 * size, a quality tier and the plate — and ScadBuddy derives every Bambu preset from
 * those choices server-side, then slices and queues through Bambuddy. There are no
 * slicer pipelines here any more; they stay in Bambuddy untouched.
 *
 * - One read, the source's choices read (`/print/outputs/{id}/…` or
 *   `/print/library/{file_id}/…`, #313), opens the dialog: printers, installed
 *   nozzles, tiers and processes per size, plate types with the one last printed on,
 *   the filament step, and what this model last printed with (#78).
 * - One write, the source's run (`/print/outputs/{id}/…` or `/print/library/{file_id}/…`,
 *   #313), prints. A 422 is the resolver refusing a
 *   combination (an unpicked slot, no process, no preset for a spool at this size); its
 *   `detail` is shown above Print and the dialog stays open.
 * - Both modes open on one summary row (#6885): the printer, the nozzle, the bed plate and
 *   the quality, so the user sees what will print. In Simple, a cell opens its step under
 *   the row (#6884: the bed plate too); in Advanced, it opens the section that holds the
 *   step. Simple also shows the spools, which plate of a multi-plate file, and Print, with
 *   the Checks. The print options, project and copies are Advanced steps, and Simple sends
 *   what they open on: the remembered copies and the page's project, else the last one
 *   printed to; that project is named in a "Filed under" line (#1660). Advanced groups its
 *   steps into collapsible sections, which each viewer's browser remembers open or closed,
 *   and adds the side and rack choices, supports, the prime tower, the print sequence and
 *   any slicer setting. Each slot's panel in the Filaments step holds its filament preset
 *   (in place of the spool's own) and, in quote mode, the price-book filament it is priced
 *   with, in both modes.
 * - The footer stays in sight: the slice's estimate, the first check that holds Print,
 *   and Print.
 *
 * Around that it keeps what the send bar's print already had: the options disclosure
 * (#88), the project (#79), copies with the remembered quantity (#124/#145), which plate
 * of a multi-plate 3MF (#83), and following the run to completion (#89).
 */

/**
 * #2672 — the dialog as one step of a batch print: Back, Skip and Next in place of Print,
 * the step strip above the choices, and the choices it opens on.
 */
/** What a batch step saves: its run request, what the review lists, what the check refuses. */
export interface BatchStepChoice {
  request: PrintRunRequest
  /** #9520: what a print of `request` remembers for the file; Queue all saves it once the
   * file's print starts. */
  remember: ModelPrintChoices | null
  summary: BatchSummary
  problems: string[]
}

export interface BatchStep {
  /** "File 2 of 5 — name". */
  title: string
  /** The files strip, given `jump`: a strip button leaves through it, so the step's
   * choices are saved as Next saves them (#2718 review). */
  strip: (jump: (step: number) => void) => ReactNode
  /**
   * What the step opens on: this file's own saved choices, or the last file's carried
   * forward. A carried printer always applies; the spools, nozzles, quality and options
   * only when this file's slots are the same as the one they were chosen for.
   */
  seed: PrintRunRequest | null
  /** `seed` is this file's own (a resume, or Edit from the review): applied whatever its slots. */
  seedIsOwn: boolean
  /** The slots a carried `seed` was chosen for, as `slotKeys` makes them. */
  seedSlots: string[]
  onBack: (() => void) | null
  onSkip: () => void
  onNext: (choice: BatchStepChoice) => void
  /** A strip button: to `step`, with this step's choices when it has any to save. */
  onJump: (step: number, choice: BatchStepChoice | null) => void
  /** The last file: Next goes to the review. */
  last: boolean
  /** A step's save in flight. */
  busy: boolean
}

/** #2672 — a file's slots, what decides whether the last file's spools carry to it. */
function slotKeys(filaments: FilamentOptions): string[] {
  return (filaments.slots ?? [])
    .map((slot) => `${slot.slot_id}:${slot.material ?? ''}:${(slot.colour ?? '').toUpperCase()}`)
    .sort()
}

interface Props {
  open: boolean
  /** #2672 — one step of a batch print, which never runs a print itself. */
  batch?: BatchStep
  /** #313 — an output ScadBuddy rendered, or a file in Bambuddy's library. */
  source: PrintSource | undefined
  onClose: () => void
  onRan: (result: PrintRunResult) => void
  /** #81 — the model of the printer in view, so the preview can draw its plate. */
  onPrinterModel?: (model: string | null) => void
  /**
   * #317 — the project chosen on the Customize page. Given, the dialog's picker shows and
   * moves that one choice rather than a copy of its own, so the two never disagree.
   */
  project?: {
    value: number | null
    onChange: (projectId: number | null) => void
    /** #3651 — the page's library folder of no project, chosen instead of a project. */
    folder?: { value: number | null; onChange: (folderId: number | null) => void }
    /** The page's project list, so the dialog does not fetch it a second time. */
    list?: ProjectList
    /** #665 — frozen while the page's Generate is filing into the chosen project. */
    disabled?: boolean
    /** #665 — a "Create project" in this picker is in flight. */
    onCreating?: (creating: boolean) => void
  }
  /**
   * #1294 — the model's own slicer defaults (`print_settings`), shown read-only for an
   * output. A library file has none of ScadBuddy's. Left out, the dialog reads them from
   * the output's model (#9476); the model page passes the ones it has read.
   */
  printSettings?: Record<string, string | string[]> | undefined
  /**
   * #2288 — History's Queue: the same dialog with "Wait for a manual start" ticked, so
   * the print waits in Bambuddy's queue rather than starting. It can be unticked.
   */
  queue?: boolean
  /**
   * #3651 — the content whose project the dialog opens on, in place of the source: an
   * arranged output's own sources, say, since the new output is in no project yet.
   */
  content?: { outputIds?: readonly string[]; libraryFileIds?: readonly number[] }
  /**
   * #4250 — the dialog as a slice quote's choices (spec 2026-10-18 §5.2, plan Ruling 2):
   * Quote in place of Print, which posts the order item's `quote` with the dialog's own
   * printer, spools and choices and a price-book filament per slot (`filaments`, keyed by
   * the item's colour slot); every plate is sliced and priced, nothing is queued and no
   * project is chosen. #4693: the dialog hands the request to `start` and closes once the
   * server accepts it; the order page follows the operation, so the modal never holds the
   * page while it runs.
   */
  quote?: {
    orderId: string
    itemId: string
    filaments: Record<string, string | null>
    /**
     * #5627 — the settings per slot the dialog opens on: the item's newest slice quote's,
     * so a new quote keeps them. Left out, the model's remembered ones.
     */
    partSettings?: PartSettingsMap | null
    /**
     * #9476 — the item's newest slice quote's print setup, which the dialog opens on as
     * an item's print opens on its quote's (`itemPrint.seed`). Left out, the model's
     * remembered choices.
     */
    seed?: PrintRunRequest | null
    /**
     * #4673 PR 4 — the item's design, whose inputs the dialog edits in place: changed, the
     * quote sends them, and the backend makes a revision of them first. Left out (a
     * library file item), no inputs are shown.
     */
    design?: ItemDesign
    /** Settles once the quote is accepted (or done); rejects with a refusal from its check. */
    start: (body: SliceQuoteRequest) => Promise<void>
  }
  /**
   * #4719 — the dialog as an order item's print (spec 2026-10-18 §5.4): Print posts the
   * item's `print` (the `order_item_print` operation) with the dialog's own printer, spools
   * and choices in place of the output's run. The item prints every plate, the quantity
   * still to print, so neither is chosen here. `start` settles once the attempt is
   * recorded, and rejects with the refusal (`requote_needed`, a print run's own), which
   * the dialog shows with its choices kept.
   */
  itemPrint?: {
    orderId: string
    itemId: string
    /**
     * #5627 — the accepted quote's settings per slot, which the dialog opens on. The print
     * sends the quote's own settings, so its body matches the background slice's. Other
     * ones would print what was not priced, so Print is held while the dialog's differ.
     */
    quoted?: PartSettingsMap | null
    /**
     * #4673 — the accepted quote's print setup, which the dialog opens on as a batch step
     * opens on its own seed: the printer, spools, nozzles, quality, tower, supports and
     * sequence. The backend refuses another setup (`requote_needed`).
     */
    seed?: PrintRunRequest | null
    start: (body: OrderItemPrintRequest) => Promise<void>
    /**
     * #9091 — a slice quote of the item with the dialog's setup, while the item takes one
     * past acceptance. Offered when the setup is not the accepted quote's; it settles once
     * the quote is accepted to run, and the dialog closes. The new quote waits for Accept.
     */
    requote?: (body: SliceQuoteRequest) => Promise<void>
    /**
     * #9090 — Print and update the quote, offered in place of Print while the dialog's
     * setup is not the accepted quote's. Its first press records a slice quote of the
     * dialog's setup (`quote`, followed to the quote, from the dialog's own background
     * slice) and shows it beside `agreed` with the price policy; its second prints from
     * that quote (`print`), whose run accepts it first.
     */
    requotePrint?: {
      quote: (body: SliceQuoteRequest) => Promise<Quote>
      print: (quoteId: string, body: RequotePrintRequest) => Promise<void>
      /** The item's accepted quote. */
      agreed: Quote | null
      currency: string
      exponent: number
      /** `orders_thin_margin_percent`, or null while unread. */
      thinMarginPercent: string | null
      /** The stored `order_requote_price`, which the policy starts at; null while unread. */
      storedPolicy: RequotePrice | null
    }
  }
  /**
   * #9480 — Print again: the dialog opens on a past print's file, seeded with what that
   * print chose (`PrintDetail.print_again.seed`, its nulls left out). A choice the print
   * did not record keeps the dialog's own.
   */
  again?: { seed: Partial<PrintRunRequest> }
}

/** No registry rows: one constant, so a render without them keeps its dependencies. */
const NO_ROWS: PrinterRow[] = []
/**
 * The tower place a "Move the prime tower" wrote: the check's fix (one value per plate),
 * and the values those keys held before, so an undo gives the user's own back.
 */
type TowerMove = { fix: Record<string, string[]>; before: Record<string, unknown> }

/** Whether a setting holds exactly the value `written` gave it. */
function holds(value: unknown, written: string[] | undefined): boolean {
  return written !== undefined && JSON.stringify(value) === JSON.stringify(written)
}

/** Whether `settings` still hold every value of `move`. */
function holdsMove(settings: Record<string, unknown>, move: TowerMove | null): boolean {
  const entries = Object.entries(move?.fix ?? {})
  return entries.length > 0 && entries.every(([key, value]) => holds(settings[key], value))
}

/** `move` made over `settings`: the fix's values, and what those keys held before. */
function towerMoveOver(settings: Record<string, unknown>, fix: Record<string, string[]>): TowerMove {
  const before = Object.fromEntries(Object.keys(fix).filter((key) => key in settings).map((key) => [key, settings[key]]))
  return { fix, before }
}

/**
 * `settings` with each value `move` wrote taken out again, so the tower goes where the
 * file puts it, or back to the place the user set before. A key the user set to another
 * value since stays: it is the user's own.
 */
function withoutMove<T extends Record<string, unknown>>(move: TowerMove | null): (settings: T) => T {
  return (settings) => {
    const written = Object.keys(move?.fix ?? {}).filter((key) => holds(settings[key], move?.fix[key]))
    if (move === null || written.length === 0) return settings
    const rest: Record<string, unknown> = { ...settings }
    for (const key of written) {
      if (key in move.before) rest[key] = move.before[key]
      else delete rest[key]
    }
    return rest as T
  }
}
const NO_IDS: string[] = []
const NO_VIRTUAL: VirtualTarget[] = []

/** The same decision ids, as sets. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((id) => right.has(id))
}

/** Whether two JSON values are equal, whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([x], [y]) => x.localeCompare(y))
              .map(([key, item]) => [key, sorted(item)]),
          )
        : value
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b))
}

/** #9520 — each field of `dumpedChoices`, as the item print's notice names it. */
const CHOICE_NAMES: Record<string, string> = {
  nozzles: 'nozzles',
  tier: 'quality',
  process_name: 'quality',
  bed_type: 'bed plate',
  filament_overrides: 'filament presets',
  sides: 'nozzle sides',
}

/** `['a', 'b', 'c']` as "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

/** Supports as they slice: off is off whatever type or angle rides along (`orders/printing.py` `_compared`). */
function slicedSupports(value: SupportsChoice | null): SupportsChoice | null {
  return value?.enabled === false ? { enabled: false } : value
}
/** A closed dialog follows no topic. */
const NO_TOPICS: readonly string[] = []

/**
 * #3222 — the sequence a template's `print_settings` sets: what Default prints with when
 * this print sets none.
 * The backend accepts only these two spellings (`PrintSequence`, `library/catalogue.py`),
 * so any other value is unknown.
 */
function templateSequence(settings: Record<string, string | string[]> | undefined): PrintSequence | null {
  const value = settings?.['print_sequence']
  return value === 'by layer' || value === 'by object' ? value : null
}

/**
 * The print dialog. #10312 — each source gets a dialog of its own: a new source from the
 * caller mounts `PrintPickerFor` afresh (as `BatchPrintDialog` keys each step), so no
 * choice, request or answer of one file's dialog is there when the next file's opens.
 */
export function PrintPicker(props: Props) {
  return <PrintPickerFor key={sourceKey(props.source) ?? ''} {...props} />
}

function PrintPickerFor({
  open,
  source: given,
  onClose,
  onRan,
  onPrinterModel,
  project: pageProjectGiven,
  printSettings: printSettingsGiven,
  batch,
  queue = false,
  content,
  quote,
  itemPrint,
  again,
}: Props) {
  /** §7 — the output a Re-arrange made of the one passed in, printed in its place. */
  const [arranged, setArranged] = useState<Output | null>(null)
  const [arrangeGoal, setArrangeGoal] = useState<ArrangeGoal>('fewest_swaps')
  const [arranging, setArranging] = useState(false)
  const [arrangeNote, setArrangeNote] = useState<string | null>(null)
  const [arrangeError, setArrangeError] = useState<string | null>(null)
  /** #902 — the output in view, read back after a re-render gave it its objects. */
  const [backfilled, setBackfilled] = useState<Output | null>(null)
  /** The output being asked about (re-render it first?), by id, so it never names another. */
  const [askFor, setAskFor] = useState<string | null>(null)
  /** The output Arrange said needs a re-render, though it showed objects; by id, likewise. */
  const [flaggedId, setFlaggedId] = useState<string | null>(null)
  const [backfillProgress, setBackfillProgress] = useState<Record<string, string>>({})
  /**
   * What a re-arrange was made for, carried across the switch to its output: the new
   * file's slot N is the old one's colour (`colours` pins the order), so the plan and
   * the settings still apply. While it is set, the hooks keep the dialog's choices
   * instead of resetting and seeding them for a new source.
   */
  const [carry] = useState(() => new CarryBox())
  /** The re-arrange in flight: closing the dialog (or unmounting it) stops its wait. */
  const arrangeRun = useRef<AbortController | null>(null)
  /** #6758 — the tower place "Move the prime tower" wrote into the slicer settings, if any. */
  const [towerMove, setTowerMove] = useState<TowerMove | null>(null)
  useEffect(() => {
    if (open) return
    arrangeRun.current?.abort()
    arrangeRun.current = null
    setAskFor(null)
    setFlaggedId(null)
  }, [open])
  useEffect(() => () => arrangeRun.current?.abort(), [])
  const givenKey = sourceKey(given)
  useEffect(() => {
    // A new source from the caller is not a re-arrange: nothing carries to it, and a
    // re-arrange of the old one still in flight must not land on it.
    arrangeRun.current?.abort()
    arrangeRun.current = null
    carry.set(null)
    setArranged(null)
    setAskFor(null)
    setFlaggedId(null)
  }, [givenKey, carry])
  const source: PrintSource | undefined = arranged ? { kind: 'output', output: arranged } : given
  /**
   * #9476 — the template's slicer defaults for every caller, not the model page alone:
   * read from the output's model, whose `print_settings` the run applies by the output's
   * slug. A slug that names no model (or a failed read) has none to show.
   */
  const settingsSlug = printSettingsGiven === undefined && given?.kind === 'output' ? given.output.slug : null
  const modelSettings = useAsync(
    async () =>
      open && settingsSlug
        ? await api.getModel(settingsSlug).then(
            (model) => model.print_settings ?? null,
            () => null,
          )
        : null,
    [open, settingsSlug],
  )
  const printSettings = printSettingsGiven ?? modelSettings.data ?? undefined
  /** The output in view, with what Re-arrange needs of it (a library file has none). */
  const inView = source?.kind === 'output' ? source.output : undefined
  const target = inView && backfilled?.id === inView.id ? backfilled : inView
  /** Its objects, when the caller knows them; an unknown list offers no Re-arrange. */
  const known = target?.manifest !== undefined
  const stale = known && (flaggedId === target.id || needsBackfill(target))
  const askBackfill = target !== undefined && askFor === target.id

  /**
   * What its own print options are remembered under, as its choices are (#1754): the
   * model, or the library file. A string, so the effects below see a change of key.
   */
  const subject = optionsSubject(source)
  const scopeKey = subject?.key
  /** #1751 — what this dialog's print is followed and filed by: the output, or the library file. */
  const printed = printSubject(source)
  /** What the analyzers judge: the output, or the library file, as any print (#1753). */
  const analysisTarget: AnalysisTarget | undefined = !source
    ? undefined
    : source.kind === 'output'
      ? { output_id: source.output.id }
      : { library_file_id: source.file.id }
  const picker = usePrintChoices(
    open,
    source,
    carry,
    itemPrint ? (itemPrint.quoted ?? null) : quote?.partSettings,
  )
  const { choices, choicesRead, loading, loadError, printers, printerId, printer, selection, size } =
    picker
  /**
   * #3823 — the printer registry, read with the dialog: the row that links the chosen
   * Bambuddy printer goes out as `printer` beside `printer_id` (plan 2026-10-16 Task 10;
   * the backend reads `printer` from Task 8, and ignores it before). A row no Bambuddy
   * printer backs, and the LAN reaches, is listed but not choosable until the run can print over the LAN
   * (Tasks 8 and 9). Unreadable when the dialog opens, it has no rows, and the dialog
   * works as before, on Bambuddy ids alone. Followed while open, as Settings › Printers
   * follows it, so a link made in another tab is the `printer` sent (#4376); a re-read
   * that fails keeps the rows shown (`useAsync`), so it never drops `printer`.
   */
  const registry = useAsync(
    async () => (open ? await api.listPrinters() : ([] as PrinterRow[])),
    [open],
    open ? PRINTER_TOPICS : NO_TOPICS,
    registryNews,
  )
  // `registry.error` is deliberately not shown: an unreadable registry is no rows, and
  // the dialog prints on Bambuddy ids alone.
  const registryRows = registry.data ?? NO_ROWS
  /**
   * #3818 — the hot path (plan 2026-10-18 D2): a printer the server says a run reaches
   * over the LAN (`ChoicesView.lan_printers`, from `printers/hot_path.py` `hot_path_native`
   * and each row's path) is printed to with no Bambuddy call. The dialog never works the
   * path out itself: on Bambuddy's backends the server lists none, and every run is
   * Bambuddy's. A LAN-only row is chosen by its id (`askRegistry`), the one way to name a printer only
   * the LAN reaches, and every dialog read names it as `printer`.
   */
  const lanIds = choices?.lan_printers ?? NO_IDS
  const nativeRows = useMemo(() => registryRows.filter((row) => lanIds.includes(row.id)), [registryRows, lanIds])
  // The row that links the Bambuddy printer in view, only when there is one: a LAN-only
  // row's `bambuddy_printer_id` is null too, so a null printer must match no row.
  const registryPrinter =
    picker.registryAsked ??
    (printerId === null ? null : (registryRows.find((row) => row.bambuddy_printer_id === printerId)?.id ?? null))
  /**
   * #9494 — Bambuddy's virtual printers, listed among the printers by their own names while
   * Bambuddy is set up (`ChoicesView.virtual_printers`). A run on one is planned on the printer
   * it forwards to (its `target`, whose trays the dialog shows) and handed to it over the LAN, so
   * it is native. One the server gives a `reason` for is listed but not choosable.
   */
  const virtualPrinters = choices?.virtual_printers ?? NO_VIRTUAL
  const virtualChosen =
    virtualPrinters.find((entry) => entry.printer === registryPrinter && !entry.reason) ?? null
  const virtualRow = virtualChosen ? (registryRows.find((row) => row.id === virtualChosen.printer) ?? null) : null
  const nativeRow = nativeRows.find((row) => row.id === registryPrinter) ?? virtualRow
  const native = nativeRow !== null
  /** The printer's name, whichever link names it: a virtual printer's own, never its target's. */
  const printerName = virtualChosen?.name ?? printer?.name ?? nativeRow?.name ?? null
  /** The registry row whose trays the dialog asks about: a virtual printer's target. */
  const trayRow = virtualChosen?.target ?? nativeRow?.id ?? null
  // Only a row the LAN reaches and Bambuddy does not: one just created by serial reaches
  // neither, and one linked to a Bambuddy printer is that printer's entry (#4340 review M3).
  const lanOnly = registryRows.filter((row) => row.lan_host != null && row.bambuddy_printer_id == null)
  /** #3818 — of those, the ones the server says a run reaches: choosable. */
  const lanChoosable = lanOnly.filter((row) => nativeRows.includes(row))
  /**
   * #3823 — the rest, each with the server's reasons a run does not reach it
   * (`ChoicesView.lan_blocked`, `print_run.lan_block`): only rows it names, never a guess.
   */
  const lanBlocked = lanOnly.flatMap((row) => {
    if (lanChoosable.includes(row)) return []
    const block = choices?.lan_blocked?.find((entry) => entry.printer === row.id)
    return block ? [{ row, block }] : []
  })
  /**
   * #3818 Task 9 — the `printer_id` every run, check, background-slice, batch-step,
   * analysis (#4629), arrange and quote (#4551) body sends beside `printer`: none beside a
   * LAN-only row, which links no Bambuddy printer, so `printer` alone names it.
   * `registryPrinter` is `registryAsked` first, so while the view still shows the Bambuddy
   * printer's read the old id would ride along with the asked row, and the server refuses
   * that pair (422) rather than print on the Bambuddy printer.
   */
  const sentPrinterId =
    lanOnly.some((row) => row.id === registryPrinter) || virtualChosen !== null ? null : printerId
  const { askRegistry } = picker
  /** #4601 — the registry rows a failed read's problem says a run reaches natively. */
  const offeredRows = useMemo(
    () => (loadError ? registryRows.filter((row) => picker.offeredLan.includes(row.id)) : NO_ROWS),
    [loadError, registryRows, picker.offeredLan],
  )
  /**
   * No Bambuddy printer to open on, and one the LAN prints to: open on that one, once
   * per open and only while the server's own opening stands. A printer chosen since
   * (either kind) is the person's: a read for it still in flight shows the old view,
   * whose `printer_id` null must not snap the choice back to the LAN row.
   */
  const openedOnLan = useRef(false)
  useEffect(() => {
    if (!open) openedOnLan.current = false
  }, [open])
  const nativeFirst =
    choices !== null && printerId === null && picker.registryAsked === null && picker.printerAsked === null
      ? (lanChoosable[0]?.id ?? null)
      : null
  useEffect(() => {
    if (!open || nativeFirst === null || openedOnLan.current) return
    openedOnLan.current = true
    askRegistry(nativeFirst)
  }, [open, nativeFirst, askRegistry])
  /**
   * Whether the dialog knows its path yet: the registry read and, with a row the LAN
   * reaches, the choices that say whether a run goes over it, and the printer the dialog
   * opened on. Until then nothing that differs by path (the destinations and their
   * default) is read, so a hot-path dialog never asks Bambuddy first.
   */
  const lanLinked = registryRows.some((row) => row.lan_host != null)
  const pathKnown =
    (registry.data !== undefined || registry.error !== undefined) &&
    // Known once the choices are read, or once that read failed (as ActionBar counts a
    // failed Settings read settled); opening on a LAN row is still to come until it lands.
    (!lanLinked || ((choices !== null || loadError !== null) && nativeFirst === null))
  /**
   * #10288 — the route the print takes, once the dialog knows it: the path is known
   * (`pathKnown`) and the choices are read, which say which printers a run reaches over
   * the LAN. `null` until then, and when the choices could not be read: Bambuddy is an
   * optional integration, so no text names its route before the dialog knows that the
   * print takes it.
   */
  const route: PrintRoute | null = !pathKnown || choices === null ? null : native ? 'native' : 'bambuddy'
  /** #3818 (D6) — projects are Bambuddy's: a native print is filed in a native folder. */
  const project = native ? undefined : pageProjectGiven
  const { nozzles, tier, processName, bedType, overrides } = selection
  /**
   * #2671 — a sliced file: queued as it is, so its slicer choices are shown read-only
   * and only the plates it holds G-code for are offered.
   */
  const sliced = choices?.sliced ?? null
  /**
   * #284 — the accepted analyzer fixes the checks panel holds, which Print sends; null
   * while it holds no report (loading, failed, or not shown).
   */
  const [checksFixes, setChecksFixes] = useState<string[] | null>(null)
  /** #9545 — the first list Checks reported: what it held before the person changed it. */
  const [checksLoaded, setChecksLoaded] = useState<string[] | null>(null)
  const onAcceptedFixes = useCallback((ids: string[] | null) => {
    setChecksFixes(ids)
    if (ids !== null) setChecksLoaded((loaded) => loaded ?? ids)
  }, [])
  const acceptedFixes = checksFixes ?? NO_IDS
  const slicedPlates = useMemo(() => (sliced?.plates ?? []).map((entry) => entry.index), [sliced])
  const plates = useMemo(
    () =>
      slicedPlates.length > 0 ? picker.plates.filter((entry) => slicedPlates.includes(entry.index)) : picker.plates,
    [picker.plates, slicedPlates],
  )
  /**
   * #3652 — the plates that print, over the plates offered: every plate unless some are
   * chosen, one plate (or a list not read yet) being that plate, and a sliced file's
   * only those it holds G-code for.
   */
  const plate = useMemo(
    () =>
      offeredChoice(
        selection.plate,
        plates.length > 0 ? plates.map((entry) => entry.index) : slicedPlates,
      ),
    [selection.plate, plates, slicedPlates],
  )
  const single = singlePlate(plate)
  const first = firstPlate(plate)
  /** Nothing prints while every plate is unticked (#3652). */
  const noPlate = plate !== 'all' && plate.length === 0
  /**
   * #5627 — a file the run lays out takes settings per slot (print-flow spec §4): an
   * output, or a library file (#5628); a sliced file prints as it was sliced.
   */
  const takesParts = source !== undefined && choices !== null && !sliced
  /**
   * #5627 — a slot's "Settings for this colour" was opened: from then on the check also
   * reads the process's part settings, which a dialog that opens neither one nor "Slicer
   * settings" does not pay for.
   */
  const [partsOpened, setPartsOpened] = useState(false)
  /**
   * #5627 — what the check, the background slice and the run send. An item's print sends
   * its accepted quote's, as they were quoted: other settings hold Print, and the same body
   * lets the print reuse the background slice.
   */
  const sentParts = !takesParts
    ? null
    : itemPrint
      ? sentPartSettings(itemPrint.quoted)
      : sentPartSettings(picker.partSettings)
  const {
    filaments,
    plan,
    setPlan,
    planChanged,
    filamentError,
    planReady,
    retryFilaments,
    forceColourMatch,
    setForceColourMatch,
  } = useFilamentPlan(
    source,
    choices,
    plate,
    carry,
    picker.registryAsked,
  )

  /**
   * #6885 — a slot with no filament is no fault until the user acts. Print (or Queue)
   * pressed while a slot is empty sends nothing and turns the picker's "Slot N has no
   * filament chosen" on; it stays on until every slot has a filament.
   */
  // The picker's own rule (checkPlan 'no-choice'): no plan entry, or a spool it does not list.
  const firstEmpty = filaments
    ? checkPlan(filaments, plan, 1).find((warning) => warning.kind === 'no-choice')
    : undefined
  const [missingShown, setMissingShown] = useState(false)
  const allFilled = firstEmpty === undefined
  useEffect(() => {
    if (allFilled) setMissingShown(false)
  }, [allFilled])
  function guardMissing(action: () => void) {
    if (firstEmpty) {
      setMissingShown(true)
      return
    }
    action()
  }

  /**
   * #9992 — "Apply filament process values": what this model or file remembers, else on.
   * Reset as the colour match is (`useFilamentPlan`): by a new source, or by a read that
   * remembers something else. `filamentValuesChoice` is what the requests send and Remember
   * keeps: `null` while this print cannot choose (a sliced file, or Bambuddy's slicer).
   */
  const filamentValuesRead = choices === null ? undefined : (choices.model_choices?.filament_process_values ?? null)
  const [filamentValues, setFilamentValues] = useState(true)
  const filamentValuesApplied = useRef<{ key: string | undefined; read: boolean | null } | null>(null)
  useEffect(() => {
    if (filamentValuesRead === undefined) return
    const last = filamentValuesApplied.current
    if (last && last.key === picker.sourceKey && last.read === filamentValuesRead) return
    filamentValuesApplied.current = { key: picker.sourceKey, read: filamentValuesRead }
    setFilamentValues(filamentValuesRead ?? true)
  }, [picker.sourceKey, filamentValuesRead])
  const valuesApplied = choices?.own_process_presets_applied ?? false
  const filamentValuesChoice = sliced || !valuesApplied ? null : filamentValues
  /** What the check, the background slice and the quotes send for it: `false` only when off. */
  const sentFilamentValues = filamentValuesChoice === false ? { filament_process_values: false } : {}

  /**
   * #10166 — "Repair the mesh": what this model or file remembers, else off. Reset as the
   * filament values switch is. `repairChoice` is what the requests send and Remember keeps:
   * `null` for a sliced file, which prints as it was sliced.
   */
  const repairRead = choices === null ? undefined : (choices.model_choices?.repair_mesh ?? null)
  const [repairMesh, setRepairMesh] = useState(false)
  const repairApplied = useRef<{ key: string | undefined; read: boolean | null } | null>(null)
  useEffect(() => {
    if (repairRead === undefined) return
    const last = repairApplied.current
    if (last && last.key === picker.sourceKey && last.read === repairRead) return
    repairApplied.current = { key: picker.sourceKey, read: repairRead }
    setRepairMesh(repairRead ?? false)
  }, [picker.sourceKey, repairRead])
  const repairChoice = sliced ? null : repairMesh
  /** What the check, the background slice and the quotes send for it: `true` only when on. */
  const sentRepair = repairChoice === true ? { repair_mesh: true } : {}

  /**
   * #11654 — "Use the file's settings": what this file remembers, else on. Reset as the
   * filament values switch is. `fileSettingsChoice` is what the requests send and Remember
   * keeps: `null` for an output and for a sliced file, which have none to use.
   */
  const fileSettingsRead = choices === null ? undefined : (choices.model_choices?.file_settings ?? null)
  const [useFile, setUseFile] = useState(true)
  const fileSettingsApplied = useRef<{ key: string | undefined; read: boolean | null } | null>(null)
  useEffect(() => {
    if (fileSettingsRead === undefined) return
    const last = fileSettingsApplied.current
    if (last && last.key === picker.sourceKey && last.read === fileSettingsRead) return
    fileSettingsApplied.current = { key: picker.sourceKey, read: fileSettingsRead }
    setUseFile(fileSettingsRead ?? true)
  }, [picker.sourceKey, fileSettingsRead])
  const fileSettingsChoice = sliced || source?.kind !== 'library' ? null : useFile
  /** What the check, the background slice and the quotes send for it: `false` only when off. */
  const sentFileSettings = fileSettingsChoice === false ? { file_settings: false } : {}

  // null until the user sets it, so a remembered quantity is not overridden by the
  // box's own starting value (#124).
  const [copies, setCopies] = useState<number | null>(null)
  /** #1723 — the plate in 3D, over this dialog; every choice here stays as it is. */
  const [previewOpen, setPreviewOpen] = useState(false)
  const previewColors = useMemo(
    () => resolvedColors(filaments?.slots ?? [], filaments?.spools ?? [], plan),
    [filaments, plan],
  )
  /** #145 — the remembered options, so the box can say what an unset Copies queues. */
  const [remembered, setRemembered] = useState<PrintOptionsState | null>(null)
  /** #88 — this print's overrides, all but `quantity`, which is `copies`. */
  const [options, setOptions] = useState<PrintOptions>({})
  /** The options this print sends: a Queue's start waits for a hand, unless unticked (#2288). */
  // Memoised: it is a dependency of the run and of the background analysis.
  // Seeded only while it was never chosen. `null` is the user handing it back to the
  // remembered value or Bambuddy's ("the default"): sent as no override at all.
  const sentOptions = useMemo(() => {
    if (!queue) return options
    const { manual_start: start, ...rest } = options
    if (start === undefined) return { ...rest, manual_start: true }
    return start === null ? rest : options
  }, [queue, options])
  /**
   * #2786 review — the disclosure's edits, kept as the user's own: it builds each edit
   * from the value it shows, which in a Queue carries the seed. The seed passing back
   * through is not a choice; Queue's start dropped from what it showed is "the default".
   */
  const editOptions = (next: PrintOptions) => {
    if (!queue) return setOptions(next)
    const { manual_start: start, ...rest } = next
    if (start === undefined) return setOptions({ ...rest, manual_start: null })
    // A `true` while never chosen is the seed passing back through, not a choice. The
    // select already shows Yes then, so picking Yes fires nothing either: to remember
    // Yes, the user picks No and then Yes, and that one is kept.
    setOptions(start === true && options.manual_start === undefined ? rest : next)
  }
  /** What Remember saves: the user's edits, never Queue's seed or an unset. */
  const rememberOptions = useMemo(() => {
    const { manual_start: start, ...rest } = options
    return start === null || start === undefined ? rest : options
  }, [options])
  // #1862, #4970 — the print's sequence, remembered by subject with the other choices.
  const { printSequence, setPrintSequence } = picker
  /**
   * #2998 — any Bambu Studio process setting, by key: what the check, the background
   * slice, the run, a quote and an item's print send. A sliced file prints as it was
   * sliced, so it sends none.
   */
  const { processOverrides, setProcessOverrides } = picker
  const sentProcess = sliced ? null : sentOverrides(processOverrides)
  /**
   * #9179 — any Bambu Studio filament setting, by key, per slot: set in Advanced only;
   * Simple sends `simpleFilament` and names it. A sliced file sends none.
   */
  const { filamentSettings, setFilamentSettings, setSeededFilament } = picker
  /**
   * #9230 — what Simple would send: the remembered settings, or an order item's quote's
   * (`itemPrint.seed`). The quote's are what its print may send without a requote, and a
   * quote that recorded none sends none.
   */
  const simpleFilament =
    sliced || picker.advanced
      ? null
      : sentFilamentSettings(itemPrint?.seed ? itemPrint.seed.filament_settings : filamentSettings)
  /**
   * #9305 — an order item's quote's filament settings for the slots this output prints, in
   * either mode: Advanced cannot print the item without them either.
   */
  const quoteFilament =
    itemPrint?.seed && !sliced ? printedFilamentSettings(sentFilamentSettings(itemPrint.seed.filament_settings), filaments?.slots) : null
  // #9230 — Bambuddy's slicer refuses filament settings, so Simple leaves them out there.
  // The slicer is read only while Simple has settings to send, or an item's quote has some.
  const wantsSlicer = simpleFilament !== null || quoteFilament !== null
  const slicerRead = useAsync(
    async () => (open && wantsSlicer ? (await api.getSettings()).slicer_backend : null),
    [open, wantsSlicer],
  )
  /** The settings Simple leaves out because the slicer is Bambuddy's. */
  const leftOutFilament = slicerRead.data === 'bambuddy' ? simpleFilament : null
  const sentFilament = sliced
    ? null
    : picker.advanced
      ? sentFilamentSettings(filamentSettings)
      : leftOutFilament === null
        ? simpleFilament
        : null
  /** #9230 — what Simple's notice names: the slots this output prints only. */
  const shownFilament = printedFilamentSettings(simpleFilament, filaments?.slots)
  /**
   * #9294 — an order item's print on Bambuddy's slicer whose quote has filament settings
   * for the slots it prints. The backend refuses it until the item is quoted again, so
   * Print is held, in Simple and in Advanced, and the notice says why.
   */
  const quoteFilamentRefused = slicerRead.data === 'bambuddy' && quoteFilament !== null
  /** #2998 — the "Slicer settings" list was opened: from then on the process's values are read. */
  const [slicerOpened, setSlicerOpened] = useState(false)
  // #1899 — this print's supports; `null` leaves them to the template and the process.
  const [supports, setSupports] = useState<SupportsChoice | null>(null)
  // #3628 — this print's prime tower; `null` leaves it to the template and the process.
  const [primeTower, setPrimeTower] = useState<PrimeTowerChoice | null>(null)
  /**
   * #836 — the rack's ranking for this print (remembered per printer, so it opens on what
   * the choices read says) and a hand-picked position, `null` for Automatic. A hand pick
   * names one hotend for one printer and one nozzle size, so either changing drops it.
   */
  /**
   * Only an algorithm chosen in this dialog is sent; otherwise `null`, and the backend
   * applies the printer's remembered one, so one printer's can never go out for another
   * while the new printer's choices are read (claude-review on #1043).
   */
  const [chosen, setChosen] = useState<{ printerId: number | null; algorithm: RackAlgorithm } | null>(null)
  // Read for the printer it was chosen for only, in the same render the printer changes
  // in (#4347): reset by the effect below alone, the render before that reset built a
  // check of the new printer with the old one's algorithm, sent whenever the reset came
  // later than the check's debounce.
  const chosenAlgorithm = chosen !== null && chosen.printerId === printerId ? chosen.algorithm : null
  /**
   * A printer's algorithm as an earlier session's save left it, when that save landed
   * after this dialog started reading the choices (#1086 review). Shown only, never sent,
   * and only on that printer. A choices read started after the save landed supersedes it;
   * one started before it may still answer with the old algorithm, so it does not.
   */
  const [savedAlgorithm, setSavedAlgorithm] = useState<{
    printerId: number
    algorithm: RackAlgorithm
    /** The last choices read started when the save landed. */
    afterRead: number
    /** The save's `algorithmSave` number, so an earlier one landing later is ignored. */
    save: number
  } | null>(null)
  const storedAlgorithm =
    savedAlgorithm && savedAlgorithm.printerId === printerId && choicesRead <= savedAlgorithm.afterRead
      ? savedAlgorithm.algorithm
      : choices?.rack_algorithm
  const rackAlgorithm: RackAlgorithm = chosenAlgorithm ?? storedAlgorithm ?? 'least_used'
  const [picked, setPicked] = useState<{ printerId: number | null; size: typeof size; position: number } | null>(
    null,
  )
  // Read for the printer and size it was picked for only, and in Advanced mode only, as
  // `chosenAlgorithm` (#4347): Simple mode shows no rack step, and the render that
  // leaves Advanced must not build a check with the pick (#4361 review).
  const { advanced } = picker
  const rackPosition =
    picked !== null && advanced && picked.printerId === printerId && picked.size === size
      ? picked.position
      : null
  /** A failed save of the algorithm: this print still uses it, the next one may not. */
  const [algorithmUnsaved, setAlgorithmUnsaved] = useState(false)
  /** Bumped when a session's algorithm is dropped, so a save still in flight cannot
   *  report its failure on the next one (#1086 review). */
  const algorithmSession = useRef(0)
  /** Bumped by each algorithm save: only the latest one's outcome counts, whatever
   *  order the answers arrive in (#1086 review). */
  const algorithmSave = useRef(0)
  /** The saves, one at a time: two in flight at once could be applied in either order,
   *  leaving the printer on a choice the user had replaced (#1086 review). */
  const algorithmSaves = useRef<Promise<unknown>>(Promise.resolve())
  // Only a change of printer drops the hand pick and the chosen algorithm.
  useEffect(() => {
    algorithmSession.current += 1
    setChosen(null)
    setPicked(null)
    setAlgorithmUnsaved(false)
  }, [printerId])
  // Clears a rack pick left from Advanced, so going back to Advanced starts with none; it
  // no longer decides what is sent, since `rackPosition` reads no pick outside Advanced.
  // For the prime tower it still does (#3648 review): its read is not gated, as a batch
  // step's own tower is seeded in Simple mode (#2718 review), so this reset is what makes
  // leaving Advanced send none.
  useEffect(() => {
    if (!advanced) {
      setPicked(null)
      setPrimeTower(null)
    }
  }, [advanced])
  // State clean-up only: `rackPosition` already reads no pick of another size (#4347).
  useEffect(() => {
    setPicked(null)
  }, [size])
  function changeRackAlgorithm(next: RackAlgorithm) {
    setChosen({ printerId, algorithm: next })
    setAlgorithmUnsaved(false)
    const session = algorithmSession.current
    const save = ++algorithmSave.current
    const savedOn = printerId
    // #5167 — kept under the registry id; a Bambuddy id the server resolves to it.
    const savedAt = registryPrinter ?? printerId
    if (savedAt === null) return
    // Taken when chosen, not when sent, so the order is the user's (#1216).
    const version = nextRackAlgorithmVersion()
    const saving = algorithmSaves.current.then(() =>
      api.putPrinterRackAlgorithm(savedAt, next, version, AbortSignal.timeout(rackAlgorithmSave.timeoutMs)),
    )
    algorithmSaves.current = saving.catch(() => undefined)
    void saving.then(
      () => {
        // Saved after its session ended (#1086 review): the printer now stores `next`,
        // which a dialog that already read its choices does not know. Show it for that
        // printer without carrying it in as a choice, and without re-reading the
        // choices, which would reset the bed type and filament plan set since.
        if (algorithmSession.current !== session && savedOn !== null)
          setSavedAlgorithm((shown) =>
            shown && shown.printerId === savedOn && shown.save > save
              ? shown
              : { printerId: savedOn, algorithm: next, afterRead: picker.readsStarted.current, save },
          )
      },
      (error: unknown) => {
        // A 409 is a newer save already stored (#1216): by definition that one won, so
        // there is nothing to report.
        if (error instanceof ApiError && error.status === 409) return
        if (algorithmSave.current === save && algorithmSession.current === session)
          setAlgorithmUnsaved(true)
      },
    )
  }
  /** #79 — the Bambuddy project this print is filed under: the page's, when it has one. */
  const [ownProjectId, setOwnProjectId] = useState<number | null>(null)
  /** #3651 — or a library folder of no project, chosen in its place. */
  const [ownFolderId, setOwnFolderId] = useState<number | null>(null)
  /**
   * #768 — the dialog's own list, read here rather than by its picker, which is an
   * Advanced step. Read on each open, as the picker was, and never when the page passes
   * its project.
   */
  const ownProjects = useProjectList(undefined, open && !project && pathKnown, native)
  // #4601 — the page's list is read lazily: a dialog on Bambuddy's path files into a
  // project and names it, so it asks for the list; a native one (D6) never does.
  const requestPageList = project?.list?.request
  useEffect(() => {
    if (open && pathKnown && requestPageList) requestPageList()
  }, [open, pathKnown, requestPageList])
  /**
   * #3651 — where the dialog opens: the one project all of the content is in already,
   * else the Settings default, else none. Asked on each open of a new source;
   * a choice made before it answers stands.
   */
  const [ownDefaultKnown, setOwnDefaultKnown] = useState(false)
  /** The content the default was last answered (or failed) for: Print waits for it. */
  const [ownDefaultFor, setOwnDefaultFor] = useState<string | null>(null)
  const ownChosen = useRef(false)
  const contentOutputs = content
    ? (content.outputIds ?? [])
    : given?.kind === 'output'
      ? [given.output.id]
      : []
  const contentFiles = content ? (content.libraryFileIds ?? []) : given?.kind === 'library' ? [given.file.id] : []
  const contentKey = `${contentOutputs.join(',')}|${contentFiles.join(',')}`
  const pageProject = project !== undefined
  useEffect(() => {
    if (!open || pageProject || !pathKnown) return
    ownChosen.current = false
    setOwnDefaultKnown(false)
    setOwnDefaultFor(null)
    setOwnFolderId(null)
    let live = true
    const [outputIds, libraryFileIds] = contentKey.split('|').map((ids) => (ids ? ids.split(',') : []))
    api
      .getDefaultProject({ outputIds, libraryFileIds: libraryFileIds?.map(Number), ...(native ? { native } : {}) })
      .then((answer) => {
        if (!live || ownChosen.current) return
        setOwnProjectId(answer.project_id ?? null)
        setOwnDefaultKnown(true)
      })
      // Unknown, the run leaves the project out and the server applies its default.
      .catch(() => undefined)
      .finally(() => {
        if (live) setOwnDefaultFor(contentKey)
      })
    return () => {
      live = false
    }
  }, [open, pageProject, contentKey, native, pathKnown])
  // The dialog stays mounted when it closes: the last open's answer must not stand for
  // the next one, or Print is enabled on it until this open's read has even started.
  useEffect(() => {
    if (!open) setOwnDefaultFor(null)
  }, [open])
  /** #3651 — Print waits for the default, so a Simple-mode print goes where it says. */
  const ownDefaultPending = open && !pageProject && ownDefaultFor !== contentKey
  function chooseOwnProject(next: number | null) {
    ownChosen.current = true
    setOwnDefaultKnown(true)
    setOwnDefaultFor(contentKey)
    setOwnProjectId(next)
    setOwnFolderId(null)
  }
  function chooseOwnFolder(next: number | null) {
    ownChosen.current = true
    setOwnDefaultKnown(true)
    setOwnDefaultFor(contentKey)
    setOwnFolderId(next)
    if (next !== null) setOwnProjectId(null)
  }
  /**
   * #1045 — while the default is not known (still loading, or failed) an unset picker is
   * not a choice of "No project": the run leaves `project_id` out, so the server files it
   * under its own default instead.
   */
  const pickedProject = project ? project.value : ownProjectId
  const folderId = project ? (project.folder?.value ?? null) : ownFolderId
  // A page project without a shared list is read by its own picker, out of sight here.
  const projectKnown = project ? project.list?.choices !== null : ownDefaultKnown
  // A native run names no project (D6): one sent is refused.
  const projectId =
    native || (pickedProject === null && folderId === null && !projectKnown) ? undefined : pickedProject

  /**
   * #1660 — the project the print is filed under, named, for Simple mode: its picker is an
   * Advanced step, so a project carried over from earlier would otherwise go unseen. None
   * while the default is unknown, when the server chooses (`projectId` undefined).
   */
  const shownChoices = (project ? project.list : ownProjects)?.choices
  const shownProjects = shownChoices?.projects
  const projectPaths = useMemo(() => breadcrumbs(shownProjects ?? []), [shownProjects])
  const shownFolder = folderId === null ? undefined : shownChoices?.folders?.find((entry) => entry.id === folderId)
  const filedUnderLabel =
    folderId !== null
      ? `${shownFolder?.path ?? `folder ${folderId}`} (folder)`
      : native
        ? source?.kind === 'library'
          ? 'the top of the library'
          : 'the template’s folder'
        : projectId === undefined
        ? null
        : projectId === null
          ? 'No project'
          : (projectPaths.get(projectId) ?? `project ${projectId}`)
  /**
   * #3771 — "(change)" shows the project picker where the line was, in Simple mode
   * still: only the Advanced switch changes the mode. The focus goes to the picker.
   */
  const [changingProject, setChangingProject] = useState(false)
  // Advanced shows the picker in its own step; back in Simple, the line names the choice.
  useEffect(() => {
    if (!open || picker.advanced) setChangingProject(false)
  }, [open, picker.advanced])
  /** #6885 — the summary cell whose step is open under the row, in Simple. */
  const [expanded, setExpanded] = useState<SummaryId | null>(null)
  useEffect(() => {
    if (!open || picker.advanced) setExpanded(null)
  }, [open, picker.advanced])
  /** #6885 — the section a summary cell opened: scrolled to once it is open on screen. */
  const [scrollTo, setScrollTo] = useState<SectionId | null>(null)
  useEffect(() => {
    if (scrollTo === null) return
    document.getElementById(`print-section-${scrollTo}`)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    setScrollTo(null)
  }, [scrollTo])
  /** #6885 review — the merged options Advanced's options disclosure reports, while it is mounted. */
  const [optionsShown, setOptionsShown] = useState<PrintOptions | null>(null)
  // The disclosure reports a new object on each render while Copies is set; an equal one
  // keeps the state as it is, so it does not render the dialog again without end.
  const reportOptions = useCallback(
    (next: PrintOptions) =>
      setOptionsShown((current) => {
        if (current === null) return next
        const keys = new Set([...Object.keys(current), ...Object.keys(next)])
        const same = [...keys].every(
          (key) => current[key as keyof PrintOptions] === next[key as keyof PrintOptions],
        )
        return same ? current : next
      }),
    [],
  )
  useEffect(() => {
    if (!open || !picker.advanced) setOptionsShown(null)
  }, [open, picker.advanced])
  /** #6885 — Advanced's sections, open or closed as this viewer left them. */
  const sections = usePrintSections()
  const focusProject = useRef(false)
  useEffect(() => {
    if (!changingProject || !focusProject.current) return
    focusProject.current = false
    const select = document.getElementById('print-project')
    select?.scrollIntoView?.({ block: 'nearest' })
    select?.focus()
  }, [changingProject])

  /**
   * #710 review — a "Create project" in this dialog's own picker, tracked here (not just
   * reported up to `project.onCreating`) so `close()` can refuse to unmount the picker
   * while its request is in flight. Unmounting mid-create would drop the guard the parent
   * relies on without stopping the request, which still lands and moves the shared project
   * once nothing is on screen to notice.
   */
  const [projectCreating, setProjectCreating] = useState(false)
  function reportProjectCreating(creating: boolean) {
    setProjectCreating(creating)
    project?.onCreating?.(creating)
  }
  /** #79 — a send to a project uploads into that project's folder. */
  const projectPicker = project ? (
    <ProjectPicker
      value={project.value}
      onChange={project.onChange}
      folder={project.folder}
      list={project.list}
      disabled={project.disabled || projectCreating}
      onCreating={reportProjectCreating}
    />
  ) : (
    <ProjectPicker
      value={ownProjectId}
      onChange={chooseOwnProject}
      folder={{ value: ownFolderId, onChange: chooseOwnFolder }}
      list={ownProjects}
      disabled={projectCreating}
      onCreating={reportProjectCreating}
      native={native}
    />
  )

  // #717 — profiles the chosen spools match, each on unless switched off.
  const filamentProfiles = useFilamentProfiles({
    spools: filaments?.spools,
    plan,
    choices: printChoicesOf(selection),
    printerModel: choices?.printer_model,
  })
  /**
   * #9476 — the profiles the check, the background slice and the print send. A quote's
   * body takes none, so a quote and its item's print slice without them, and the
   * dialog shows none there: the print slices what was priced.
   */
  const sentProfiles = quote || itemPrint ? NO_IDS : filamentProfiles.active

  const runPrint = useRunPrint({
    source,
    choices,
    printerId: sentPrinterId,
    registryPrinter,
    selection: { ...selection, plate },
    plan,
    planChanged,
    forceColourMatch,
    filamentProcessValues: filamentValuesChoice,
    repairMesh: repairChoice,
    fileSettings: fileSettingsChoice,
    fileProcess: picker.fileProcess,
    copies,
    projectId,
    folderId,
    options: sentOptions,
    printSequence,
    supports,
    primeTower,
    filamentProfiles: sentProfiles,
    partSettings: sentParts,
    processOverrides: sentProcess,
    filamentSettings: sentFilament,
    rackPosition,
    rackAlgorithm: chosenAlgorithm,
    acceptedFixes: sliced ? NO_IDS : acceptedFixes,
    onRan,
  })
  const { run, running, runError, runWarnings, refused, result, unanswered: runUnanswered } = runPrint
  const queueUrl = result?.bambuddy_url ?? null
  /** #4250 — quote mode: the price book's filaments, and the one chosen per slot. */
  const quoting = quote !== undefined
  /** #4719 — either mode hands its request to the page: every plate, no project chosen. */
  const handing = quoting || itemPrint !== undefined
  const priceBook = useAsync(() => (open && quoting ? api.priceBook() : Promise.resolve(null)), [open, quoting])
  const [priced, setPriced] = useState<Record<string, string>>({})
  // #4625 §6.3 — each support slot's price-book filament, keyed as `priced` is.
  const [support, setSupport] = useState<Record<string, string>>({})
  // #4673 PR 4 — the inputs edited in the quote dialog, null while they are the item's.
  const [designInputs, setDesignInputs] = useState<Record<string, unknown> | null>(null)
  // The quote and item-print modes (`handing`): the one request the dialog hands the page.
  const [handingBusy, setHandingBusy] = useState(false)
  const [handingError, setHandingError] = useState<string | null>(null)
  /** #9476 — the warnings a refusal's problem carries, listed as the run lists its own. */
  const [handingWarnings, setHandingWarnings] = useState<FilamentWarning[]>([])
  /** #9476 — the choices a 422 refused, as `handingKey`: the button is held until one changes. */
  const [refusedFor, setRefusedFor] = useState<string | null>(null)
  /**
   * #9476 — an item's print whose answer never came (`mayHaveRun`): it may have started,
   * so the dialog says so in place of offering Print again, as the run's `unanswered`.
   */
  const [handingUnanswered, setHandingUnanswered] = useState<string | null>(null)
  /**
   * #9090 — the slice quote Print and update the quote recorded, with the `handingKey` it
   * was made for: shown only while the dialog's choices are still those.
   */
  const [requoted, setRequoted] = useState<{ quote: Quote; key: string } | null>(null)
  /** #9090 — the price policy picked for this print; null is the stored one. */
  const [pickedPolicy, setPickedPolicy] = useState<RequotePrice | null>(null)
  /** A print, of either kind, whose answer never came. */
  const unanswered = runUnanswered ?? handingUnanswered
  const quoteSeed = quote ? JSON.stringify(quote.filaments) : ''
  useEffect(() => {
    if (!open || !quoteSeed) return
    const seeded = JSON.parse(quoteSeed) as Record<string, string | null>
    setPriced(Object.fromEntries(Object.entries(seeded).filter((entry): entry is [string, string] => entry[1] !== null)))
    setHandingError(null)
    setHandingWarnings([])
    setRefusedFor(null)
    setHandingUnanswered(null)
  }, [open, quoteSeed])
  /**
   * Each colour slot's "Price with this spool", by the key `priced` uses: unset, a slot
   * follows its spool unless the item names another filament for it (`priced`, seeded from
   * the item's colours).
   */
  const [pricedBySpool, setPricedBySpool] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (open) setPricedBySpool({})
  }, [open, quoteSeed])
  const bookFilaments = useMemo(() => priceBook.data?.filaments ?? [], [priceBook.data])
  /** Per colour slot: its spool, that spool's price-book filament, and whether it is priced by it. */
  const slotPricing = useMemo(() => {
    const out = new Map<number, { spool: SpoolOption | undefined; ofSpool: Filament | null; bySpool: boolean }>()
    if (!quoting) return out
    for (const slot of filaments?.slots ?? []) {
      const key = String(slot.slot_id - 1)
      const spoolId = plan.find((choice) => choice.slot_id === slot.slot_id)?.spool_id
      const spool = spoolId === undefined ? undefined : (filaments?.spools ?? []).find((row) => row.spool_id === spoolId)
      const ofSpool = spoolFilament(spool, bookFilaments)
      const bySpool = pricedBySpool[key] ?? (priced[key] === undefined || priced[key] === ofSpool?.id)
      out.set(slot.slot_id, { spool, ofSpool, bySpool })
    }
    return out
  }, [quoting, filaments, plan, bookFilaments, pricedBySpool, priced])
  /** What the quote sends: a slot priced by its spool takes that spool's filament, or none. */
  const sentPriced = useMemo(() => {
    const out = { ...priced }
    for (const [slotId, { ofSpool, bySpool }] of slotPricing) {
      const key = String(slotId - 1)
      if (!bySpool) continue
      if (ofSpool) out[key] = ofSpool.id
      else delete out[key]
    }
    return out
  }, [priced, slotPricing])
  const unpriced = quoting && (filaments?.slots ?? []).some((slot) => !sentPriced[String(slot.slot_id - 1)])
  // Only for Bambuddy's queue link while a run on its route is unanswered (a result
  // carries its own), so it is read then, not on every open; a failed read offers to try
  // again. A run over the LAN reads no Bambuddy setting (#10295).
  const queueLinkWanted = open && runUnanswered !== null && route === 'bambuddy'
  const settings = useAsync(async () => (queueLinkWanted ? await api.getSettings() : null), [queueLinkWanted])
  const bambuddyUrl = bambuddyBase(webUrls(settings.data))

  /**
   * #89 — follow only the print this dialog just started, so opening the dialog on an
   * output printed last week does not start polling a run nobody is watching.
   */
  const { progress, polling } = usePrintProgress(printed, open && result !== null)

  /**
   * #79 — file the finished print under its project, once the progress read (#89) has
   * the queue entries. Best effort, once per settled print, guarded by a ref so the
   * guard itself does not re-render and re-run the effect.
   */
  const attached = useRef<string | null>(null)
  useEffect(() => {
    // A run that left the project to the server says where it went (#1045).
    const filedUnder = projectId === undefined ? (result?.project_id ?? null) : projectId
    if (!printed || filedUnder === null || !progress?.settled) return
    const entries = (progress.copies_detail ?? [])
      .map((copy) => copy.queue_entry_id)
      .filter((id): id is number => typeof id === 'number')
    if (entries.length === 0) return
    const key = `${printed}:${filedUnder}:${entries.join(',')}`
    if (attached.current === key) return
    attached.current = key
    void attachPrintToProject(printed, { project_id: filedUnder, queue_item_ids: entries }).catch(() => {
      attached.current = null
    })
  }, [printed, projectId, result, progress])

  // One output's options do not survive a change of output — the other half of
  // usePrintChoices' reset on the same `sourceKey` — except to the output a re-arrange
  // made of it, which keeps the dialog's settings.
  const { sourceKey: currentKey } = picker
  const { reset: resetProfiles } = filamentProfiles
  useEffect(() => {
    if (carry.get()) return
    setOptions({})
    setSupports(null)
    setPrimeTower(null)
    resetProfiles()
  }, [currentKey, carry, resetProfiles])

  /** Re-arrange the output in view; `backfill` (confirmed by the user) re-renders it first. */
  async function rearrange(backfill: boolean) {
    if (!target?.slug) return
    setAskFor(null)
    setArranging(true)
    setArrangeNote(null)
    setArrangeError(null)
    const controller = new AbortController()
    arrangeRun.current = controller
    try {
      // One action from the re-render to the save, as the Arrange dialog's (#2292).
      await traceAction(
        'arrange',
        // `scadbuddy.output_id` is the arranged output, as on the Arrange dialog's span
        // (#2891); the output it was arranged from is its own attribute.
        { 'scadbuddy.source_output_id': target.id, 'scadbuddy.rerendered': backfill ? 1 : 0 },
        async (within, span) => {
          let from = target
          if (backfill) {
            const { ready, failed } = await backfillOutputs([target], {
              signal: controller.signal,
              within,
              onProgress: (output, message) => setBackfillProgress({ [output.id]: message }),
            })
            const read = ready[0]
            if (!read) {
              setArrangeError(backfillFailures(failed, 'Re-arrange'))
              // Not a failure the span would see, nor a success (#2891): the same end
              // state, and value, as the Arrange dialog's when nothing was arranged.
              span.setAttribute('scadbuddy.outcome', 'nothing_arranged')
              return
            }
            from = read
            setBackfilled(read)
            setFlaggedId(null)
          }
          const next = await runArrange(
            from.slug,
            {
              objects: (from.manifest ?? []).map((object) => ({
                output_id: from.id,
                part: object.part,
                count: object.count,
                // #3637 — each colouring of a part is its own entry: named by its colours.
                recolour: object.recolour ?? {},
              })),
              goal: arrangeGoal,
              ...(registryPrinter ? { printer: registryPrinter } : {}),
              printer_id: sentPrinterId,
              filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
              // #3637 — every colour a recoloured copy prints in has its slot, whether
              // or not this output's `colors` already lists it.
              colours: [
                ...new Set([
                  // Upper case on both sides, as the API compares them: one colour, one slot.
                  ...(from.colors ?? []).map((c) => c.toUpperCase()),
                  ...(from.manifest ?? []).flatMap((object) =>
                    Object.values(object.recolour ?? {}).map((c) => c.toUpperCase()),
                  ),
                ]),
              ],
              name: arrangedName(from.name),
              // #6758 — room for the tower chosen here, "No sparse layers" keep-out included.
              ...(primeTower === null ? {} : { prime_tower: primeTower }),
            },
            { signal: controller.signal, within },
          )
          span.setAttribute('scadbuddy.output_id', next.output.id)
          // Closed while the output was being saved: it is saved, a normal output in
          // History, but this dialog keeps the output it was opened for.
          if (controller.signal.aborted) return
          carry.set({ plan, ready: false })
          // A tower place this dialog moved for the old layout is not one for the new.
          setProcessOverrides(withoutMove(towerMove))
          setTowerMove(null)
          setArranged(next.output)
          setArrangeNote(arrangedNote(next.plates))
        },
      )
    } catch (cause) {
      if (controller.signal.aborted) return
      if (backfillIds(cause)) {
        setFlaggedId(target.id)
        setAskFor(target.id)
        return
      }
      setArrangeError(cause instanceof ApiError ? cause.detail : (cause as Error).message)
    } finally {
      if (arrangeRun.current === controller) arrangeRun.current = null
      setArranging(false)
      setBackfillProgress({})
    }
  }

  /** #81 — the chosen printer's model, reported once the choices have landed. */
  const printerModel = choices ? (printer?.model ?? null) : undefined
  useEffect(() => {
    if (printerModel !== undefined) onPrinterModel?.(printerModel)
  }, [printerModel, onPrinterModel])

  useEffect(() => {
    if (!open) return
    let live = true
    api
      .getPrintOptions()
      .then((view) => live && setRemembered(view))
      // Nothing to show is the pre-#145 behavior; the run still resolves it server-side.
      .catch(() => live && setRemembered(null))
    return () => {
      live = false
    }
  }, [open, scopeKey])

  // #5167 — a printer's options are kept under its registry id. #6106: the options read
  // names each Bambuddy printer's registry id too, so the key does not wait for the
  // registry list, and a failed list still finds it.
  const printerKey = registryPrinter ?? linkedRegistryPrinter(remembered?.bambuddy_links, printerId)
  const rememberedCopies =
    resolveOptions(
      remembered?.global_options,
      printerKey === null ? undefined : remembered?.printers?.[printerKey],
      scopeKey === undefined ? undefined : remembered?.models?.[scopeKey],
    ).quantity ?? null
  const effectiveCopies = copies ?? rememberedCopies ?? 1

  /**
   * #10312 — the source these requests are built for, sent with each as `choices_for`:
   * the server refuses a request that reaches another source's route
   * (`backend/scadbuddy/bambuddy/print_run.py` `refuse_other_source`).
   */
  const sentFor = picker.sourceKey === undefined ? {} : { choices_for: picker.sourceKey }

  /**
   * #284 — what the analyzers judge: this dialog's run request as `AnalysisRequest` takes
   * it (`backend/scadbuddy/analyzers/context.py:46`). It has no project. With
   * "All plates" the filament checks read every plate, and with several plates chosen
   * just those (#3652); the mesh checks read the first plate that prints, which
   * `AnalyzerPanel` says under the findings. Not before the plan is seeded: an empty
   * plan is judged once and then again (#2361). Nor with no plate chosen, which nothing
   * prints (#3762 review).
   */
  const printChoices = printChoicesOf(selection)
  // #6721: plate fit keeps room for a tower over a file that states it off only when the
  // print turns it on. So the analysis takes the tower that the run takes.
  const analysisPrimeTower = analysisTower(primeTower, sentProcess)
  const analysisRequest: AnalysisRequest | null =
    choices && printChoices && planReady && !noPlate
      ? {
          // The registry printer, so a native dialog's analysis asks Bambuddy nothing (#4629).
          ...(registryPrinter ? { printer: registryPrinter } : {}),
          printer_id: sentPrinterId,
          ...sentFor,
          filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
          choices: printChoices,
          ...plateFields(plate),
          copies: effectiveCopies,
          options: sentOptions,
          ...(analysisPrimeTower === null ? {} : { prime_tower: analysisPrimeTower }),
          // Plate fit reads "No sparse layers" from these as the send does (#9463).
          ...(printSequence === null ? {} : { print_sequence: printSequence }),
          // The overhang check (SB1003) reads whether these turn supports on.
          ...(supports === null ? {} : { supports }),
          ...(sentProcess === null ? {} : { process_overrides: sentProcess }),
          // #10191: with the repair on, the mesh checks judge the repaired mesh.
          ...sentRepair,
          // A library file's own supports count while its settings are used.
          ...sentFileSettings,
        }
      : null

  /**
   * #755, #760 — what the run would refuse for these choices, before Print: the same
   * refusals the run makes before upload. An error holds Print, since the run would 422;
   * one for choices since changed does not. None with no plate chosen: Print is held
   * already, and plate 1 is not checked or sliced for a print that names no plate.
   */
  const checkRequest: PrintRunRequest | null =
    choices && printChoices && !noPlate
      ? {
          ...(registryPrinter ? { printer: registryPrinter } : {}),
          printer_id: sentPrinterId,
          ...sentFor,
          filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
          choices: printChoices,
          ...plateFields(plate),
          rack_position: rackPosition,
          rack_algorithm: chosenAlgorithm,
          // #2367: the sequence is a process override, so it changes what the run
          // slices; the check and the background slice must see it as the run does.
          // #1899, #717: supports and the profiles left on are process overrides too, and
          // Checks says when one can't apply.
          // #3628: and so is the prime tower. #5627: the settings per slot change the copy,
          // and the check refuses a slot the output lacks. #2998: any other setting by key.
          // #9179: and any filament setting by key, per slot.
          ...sliceOverrides(
            printSequence,
            supports,
            sentProfiles,
            primeTower,
            sentParts,
            sentProcess,
            sentFilament,
          ),
          // #9992: the filament presets' process values change what the run slices.
          ...sentFilamentValues,
          // #10166: the repair changes the file the run slices.
          ...sentRepair,
          // #11654: the file's own changed settings change what the run slices.
          ...sentFileSettings,
        }
      : null
  // #9992: the slicer settings compare with the filament presets' print-wide values, which
  // the check reads with the process's.
  const check = usePrintCheck(source, checkRequest, takesParts && (partsOpened || slicerOpened))
  /** #2998 — every value of the resolved process, which both settings lists show. */
  const processValues = useProcessValues(
    open && !sliced && (slicerOpened || partsOpened),
    printChoices,
    choices?.printer_model,
  )
  /** #11654 — what the file's author changed, for the switch and each list of settings. */
  const ofFile = fileSettingsChoice === null ? null : check.fileSettings
  /** What Default prints with, for the steps of one setting each: the template's, or the file's. */
  const defaultSettings =
    given?.kind === 'output' ? printSettings : ofFile?.applied ? (ofFile.process ?? {}) : undefined
  const fileProcessChanges = useMemo(() => processChanges(ofFile), [ofFile])
  const fileFilamentChanges = useMemo(() => filamentChanges(ofFile, filaments?.slots ?? []), [ofFile, filaments])
  const processParts = check.processPartSettings
  const inexact = check.processInexact
  /** #9992 — the keys "Slicer settings" sets, as one value for the memo below. */
  const overriddenKeys = Object.keys(sentProcess ?? {})
    .sort()
    .join('\n')
  /**
   * #9992 — each slot's baseline as the slice lays the filament values now
   * (`slotBaselines`): `slotParts` as shown, `comparedParts` as a setting is compared.
   */
  const { shown: slotParts, compared: comparedParts } = useMemo(
    () =>
      slotBaselines(
        check.slotPartSettings,
        processParts,
        check.filamentProcessValues,
        check.slotInexact,
        overriddenKeys === '' ? [] : overriddenKeys.split('\n'),
      ),
    [check.slotPartSettings, processParts, check.filamentProcessValues, check.slotInexact, overriddenKeys],
  )
  /**
   * #9992 — the baselines may lack filament values the slice applies: the check has not
   * read them for these choices, or it covers several plates. A value typed equal to a
   * baseline is then kept and sent, in "Slicer settings" and in each slot's settings, and
   * a remembered one is not dropped.
   */
  const keepEqual = filamentValuesChoice === true && (!check.processValuesRead || check.filamentValuesUnknown)
  /**
   * #5627 — an item's print with settings other than its accepted quote's. A setting equal
   * to its slot's default changes nothing, so it is left out on both sides.
   */
  const partsUnquoted =
    itemPrint !== undefined &&
    takesParts &&
    !samePartSettings(
      withoutDefaults(picker.partSettings, processParts, comparedParts, inexact),
      withoutDefaults(itemPrint.quoted, processParts, comparedParts, inexact),
    )
  /**
   * #5627 — once the process's values are read, a remembered or quoted setting equal to
   * its slot's default (the process's value, or the template's for the slot, #5626) is
   * dropped: it changes nothing, so it is not shown as changed.
   */
  const { setPartSettings: dropProcessValues, seededParts } = picker
  useEffect(() => {
    if (processParts === null || keepEqual) return
    dropProcessValues((current) => {
      const next = withoutSeededDefaults(current, seededParts, processParts, comparedParts, inexact)
      return samePartSettings(next, current) ? current : next
    })
  }, [processParts, comparedParts, inexact, seededParts, dropProcessValues, keepEqual])
  /**
   * #2169 — the choices on screen, sliced in the background once the check finds nothing
   * the slice would refuse. What only holds the start of a print, such as a spool to load
   * first, holds Print and not the slice (#11630). A run of the same choices queues that slice.
   * #11708: only for a printer the request names, once its own choices are read. A check
   * that names none finds nothing to judge, so it passes, and the slice is then refused.
   */
  const sliceStops = sliceErrors(check.verdict)
  const noPrinter = registryPrinter === null && sentPrinterId === null
  const sliceable =
    check.current && check.verdict !== null && sliceStops.length === 0 && !noPrinter && !picker.printerPending
  /**
   * #2169, #3652 — the plate the docked pane shows: the last one ticked or unticked, else
   * the first that prints.
   */
  const [clickedPlate, setClickedPlate] = useState<number | null>(null)
  const previewPlate = clickedPlate ?? first
  useEffect(() => {
    setClickedPlate(null)
  }, [currentKey])
  const multiPlate = plates.length > 1
  const previewLabel = plateLabel(plates, previewPlate)
  // The plate the pane shows, sliced on its own: the run's own slice of it when it is
  // the plate chosen to print.
  const previewRequest =
    checkRequest && previewPlate !== single ? withPlate(checkRequest, previewPlate) : checkRequest
  const previewSlice = usePreviewSlice(source, sliceable && !sliced ? previewRequest : null)
  /** #11630 — why no slice of the choices on screen runs, said in the slice summary. */
  const sliceHold = sliced
    ? null
    : sliceHoldOf({
        ready: choices !== null && !picker.printerPending,
        noPrinter,
        filamentError: filamentError ?? null,
        noPlate,
        bedChosen: printChoices !== null,
        checkFailed: check.error !== undefined,
        checkCurrent: check.current,
        errors: sliceStops,
        settling: previewSlice.settling,
      })
  // #2703 — the slicer groups filaments itself, so once a slice of these choices for the
  // plate being printed has landed, its sides are the ones shown.
  // Memoised: `asSliced` builds a new plan on every call, and the effect below stores it,
  // so an unmemoised one re-rendered the dialog without end (#2737 review).
  const slicedShown = single !== null && previewPlate === single && !previewSlice.stale && check.current
  const nozzlePlan = check.verdict?.nozzle_plan
  const sliceResult = previewSlice.result
  const slicedNow = useMemo(
    () => (slicedShown ? asSliced(nozzlePlan, sliceResult) : null),
    [slicedShown, nozzlePlan, sliceResult],
  )
  // #2737 review: previewing another plate does not unsay it. The printed plate's slice
  // still holds for these choices, so its sides stay until the choices or the plate change.
  const slicedFor = `${plateKey(plate)}|${currentKey}|${check.request}`
  const [lastSliced, setLastSliced] = useState<{ key: string; plan: NozzlePlanView } | null>(null)
  useEffect(() => {
    // New choices or other plates: the last slice's sides hold only for its own key, so
    // they are shown for nothing else (#2737 review). They are kept, not dropped, so a
    // plate ticked and unticked again comes back to them (#3652): the same key is the
    // same choices on the same plate.
    if (!slicedNow) return
    setLastSliced((last) =>
      last?.key === slicedFor && last.plan === slicedNow ? last : { key: slicedFor, plan: slicedNow },
    )
  }, [slicedNow, slicedFor])
  const slicedPlan =
    slicedNow ??
    (previewPlate !== single && check.current && lastSliced?.key === slicedFor ? lastSliced.plan : null)
  /** #2164 — filled trays Bambuddy has no spool for, and the ones answered "no". */
  const trays = useDeclinedTrays(trayRow ?? printerId, filaments?.trays ?? [])
  /**
   * #3818 — what this answer's native questions have linked: the trays answered and the
   * shelf rows they claimed, by link identity (`linkKey`, never the positional
   * `spool_id`). A claimed row is offered to no other tray, and an answered tray asked
   * nothing more, until the re-read the link starts replaces the answer.
   */
  const [claims, setClaims] = useState<{ answer: typeof filaments; links: string[]; trays: string[] }>({
    answer: null,
    links: [],
    trays: [],
  })
  const claimed = claims.answer !== null && claims.answer === filaments ? claims : null
  const openShelf = useMemo(
    () => (filaments?.shelf ?? []).filter((spool) => !claimed?.links.includes(linkKey(linkOf(spool)) ?? '')),
    [filaments, claimed],
  )
  /**
   * #8703 — the SB spools a tray holds now (a loaded row of the read, or a link a question
   * just made): a tray question's "Find another spool" refuses them.
   */
  const heldSpools = useMemo(
    () =>
      new Set([
        ...(filaments?.spools ?? []).flatMap((spool) => (spool.loaded && spool.sb_spool_id ? [spool.sb_spool_id] : [])),
        ...(claimed?.links ?? []).map(spoolIdOf),
      ]),
    [filaments, claimed],
  )
  function claim(tray: UnknownTray, link: TraySpoolLink | undefined) {
    const key = linkKey(link ?? null)
    if (key && filaments) {
      setClaims((current) => {
        const same = current.answer === filaments
        return {
          answer: filaments,
          links: [...(same ? current.links : []), key],
          trays: [...(same ? current.trays : []), `${tray.ams_id}:${tray.tray_id}`],
        }
      })
    }
    picker.reload()
  }
  /**
   * Who a tray question's answer is recorded for: the registry row natively, else Bambuddy's
   * printer. None until the path is known (#9102): before the registry read lands, a row
   * that prints natively would get Bambuddy's question, which counts only the spools
   * Bambuddy places. A printer whose registry row prints natively never gets Bambuddy's,
   * also while another row the LAN does not reach is asked (#9667): that row has no
   * question of its own, and Bambuddy's would be about a printer the person did not pick.
   */
  const bambuddyRowNative = nativeRows.some((row) => row.bambuddy_printer_id === printerId)
  const trayTarget = !pathKnown
    ? null
    : trayRow
      ? { native: { printer: trayRow } }
      : printerId !== null && !bambuddyRowNative
        ? { printerId }
        : null
  // #836 — a hand pick the current check no longer offers (no rack this time, or the
  // position gone from its options) would be sent unseen, so it goes back to Automatic.
  // Only a current verdict decides: one still on its way keeps the pick.
  const offered = check.current ? (check.verdict?.rack?.options ?? []) : null
  const pickOffered = rackPosition === null || offered === null || offered.some((o) => o.position === rackPosition)
  useEffect(() => {
    if (!pickOffered) setPicked(null)
  }, [pickOffered])
  const runRefuses = check.current && (check.verdict?.errors ?? []).length > 0
  /**
   * Why a print cannot be started on the chosen printer though these choices slice for it
   * (`start_refusal`): it holds Print, never the background slice or a quote.
   */
  const startRefusal = check.current && !quoting ? (check.verdict?.start_refusal ?? null) : null
  /**
   * #10314 — what the chosen printer does now, read while the dialog is open, as the
   * Printers page reads it. Not for a quote, which prints nothing, nor for one of
   * Bambuddy's virtual printers, whose file Bambuddy takes. A print that the printer
   * would refuse now (`printerNowView` `holds`) holds Print, as a refusal of the check does.
   */
  const printerNow = usePrinterNow(open && !quoting && virtualChosen === null, registryPrinter, printerId)
  const printerSays = printerNowView(route, printerNow)
  const printerHold = printerSays?.holds === true ? printerSays : null
  /**
   * #10219 — the slice of these choices ended on a mesh repair that could not run. A
   * print would end the same way, so Print is held until a slice of them succeeds or
   * the switch is turned off; the check is read again, to say whether the repair can
   * run now.
   */
  const repairFailure = repairMesh && !sliced ? previewSlice.repairFailure : null
  /**
   * #10311 — the file's layout stopped the background slice (it cannot be read, is too
   * large, or has a layout ScadBuddy does not lay out): a print would end the same way at
   * its plan, so Print and the handing-over buttons are held and the footer says why.
   */
  const layoutFailure = sliced ? null : previewSlice.layoutFailure
  const reloadCheck = check.reload
  useEffect(() => {
    if (repairFailure !== null) reloadCheck()
  }, [repairFailure, reloadCheck])
  const resliceNow = previewSlice.reslice
  const canResliceNow = previewSlice.canReslice
  const retryRepair = useCallback(() => {
    reloadCheck()
    if (repairFailure !== null && canResliceNow) resliceNow()
  }, [reloadCheck, repairFailure, canResliceNow, resliceNow])
  /**
   * Every warning, in both modes: since #6885 Simple has the nozzle step too, so the
   * rack's `not-installed` note (once Advanced only, #772) shows there as well. The
   * mounted High Flow warning (#723, #797) never holds Print.
   */
  const shown = (warnings: FilamentWarning[] | undefined) => warnings ?? []
  /**
   * #2365 — the background slice's grams, for the plate the slots describe: the one
   * chosen to print, when its result is of that plate. The result is kept, stale, while
   * the next slice runs or after it fails, so it can be another plate's (#2714 review):
   * the plate it was sliced for decides, not the plate on screen. Several plates' slots
   * are not one sliced plate's need.
   */
  const slicedForSlots = single !== null && previewSlice.plateId === single ? previewSlice.result : null
  const pickerOptions = useMemo(
    () => (filaments ? withSlicedGrams(filaments, slicedForSlots) : null),
    [filaments, slicedForSlots],
  )
  // The check reads grams from the 3MF, which an unsliced upload does not carry, so a
  // spool short of what the slice needs is said here (#2365).
  // Not from a stale slice: Checks would state an old need as this one's.
  const slicedShort =
    slicedForSlots && !previewSlice.stale && pickerOptions
      ? checkPlan(pickerOptions, plan, effectiveCopies).filter(
          (warning) =>
            warning.kind === 'low-filament' &&
            !(check.verdict?.warnings ?? []).some(
              (known) => known.kind === 'low-filament' && known.slot_id === warning.slot_id,
            ),
        )
      : []
  const checkVerdict = check.verdict && {
    ...check.verdict,
    warnings: [...shown(check.verdict.warnings), ...slicedShort],
    start_refusal: quoting ? null : (check.verdict.start_refusal ?? null),
  }
  /** #6758 — the slicer settings still hold the tower place this dialog wrote, and a tower is printed. */
  // A check that still judges the tower has no `prime_tower` (#10194); the move stands meanwhile.
  const towerMoved =
    (check.verdict?.prime_tower != null || check.primeTowerPending) && holdsMove(processOverrides, towerMove)
  const verdict = (
    <>
      <RackNozzleLine rack={check.verdict?.rack} algorithm={rackAlgorithm} route={route} />
      <PrintVerdict verdict={checkVerdict} error={check.error} onRetry={check.reload} />
      {!sliced && (
        <TowerConflictNotice
          check={check.verdict?.prime_tower}
          pending={check.primeTowerPending}
          moved={towerMoved}
          onMove={(fix) => {
            // A second move undoes to the place before the first, not to the first move.
            const base = holdsMove(processOverrides, towerMove) ? withoutMove(towerMove)(processOverrides) : processOverrides
            setTowerMove(towerMoveOver(base, fix))
            setProcessOverrides((current) => ({ ...current, ...fix }))
          }}
          onUndo={() => {
            setProcessOverrides(withoutMove(towerMove))
            setTowerMove(null)
          }}
          onRearrange={
            target && known ? () => (stale ? setAskFor(target.id) : void rearrange(false)) : undefined
          }
          arranging={arranging}
        />
      )}
    </>
  )

  /**
   * #2672 — a batch step's seed, applied once: the printer first (its choices are read
   * again for it), then, once this file's spools are known, the rest.
   */
  const seeding = useRef<'printer' | 'rest' | 'done'>('printer')
  /** #9476 — bumped by "use the quote's": the seed is applied again, from the printer. */
  const [reseed, setReseed] = useState(0)
  /** The seed has been applied: until then the dialog's choices are not yet the quote's. */
  const [seedDone, setSeedDone] = useState(false)
  // #4673: an item print's quote seeds the dialog as a batch step's own seed does;
  // #9476: and a new quote opens on the last one's.
  const itemSeed = itemPrint?.seed ?? null
  const handSeed = itemSeed ?? quote?.seed ?? null
  // #9480: Print again's seed is the print's own, whatever its slots, but `partial`: a
  // field it leaves out keeps the dialog's choice rather than its default.
  const againSeed = again?.seed
  const seeded = useMemo(
    () =>
      batch ??
      (handSeed
        ? { seed: handSeed, seedIsOwn: true, seedSlots: NO_IDS, partial: false }
        : againSeed
          ? { seed: againSeed as PrintRunRequest, seedIsOwn: true, seedSlots: NO_IDS, partial: true }
          : undefined),
    [batch, handSeed, againSeed],
  )
  const { askPrinter, changeNozzles, changeQuality, setBedType, setSides, setPlate, setPartSettings, setSeededParts } = picker
  const restoreProfiles = filamentProfiles.restore
  useEffect(() => {
    const seed = seeded?.seed
    if (!seeded || !seed || seeding.current === 'done' || !choices) return
    const wanted = seed.printer_id ?? null
    const known = wanted !== null && printers.some((entry) => entry.id === wanted)
    // A seed naming only a registry row (an item print's quote on a LAN-only printer,
    // #4673): that row, when the server says a run reaches it. The wait below holds only
    // while it is choosable: a read that stops listing it makes `lanRow` null, and the
    // rest of the seed applies on the printer in view (#5761 review).
    const row = wanted === null && seed.printer ? seed.printer : null
    const lanRow = row !== null && lanChoosable.some((entry) => entry.id === row) ? row : null
    // The rows first: before they load no row is choosable yet.
    if (row !== null && registry.data === undefined && registry.error === undefined) return
    if (seeding.current === 'printer') {
      seeding.current = 'rest'
      if (known && wanted !== printerId) {
        askPrinter(wanted)
        return
      }
      if (lanRow !== null && registryPrinter !== lanRow) {
        askRegistry(lanRow)
        return
      }
    }
    // #9476: and the default project's answer, which would replace the seed's filing.
    if ((known && printerId !== wanted) || (lanRow !== null && registryPrinter !== lanRow) || !filaments || !planReady || (!project && (ownProjects.loading || ownDefaultPending))) return
    seeding.current = 'done'
    setSeedDone(true)
    if (!project && 'project_id' in seed) setOwnProjectId(seed.project_id ?? null)
    // #9476: a folder chosen in place of a project, as Print files it.
    if (!project && typeof seed.folder_id === 'number') {
      setOwnProjectId(null)
      setOwnFolderId(seed.folder_id)
    }
    // An item print's quote with no plan seeds none (#4673): the picks stay.
    const seededPlan = seed.filament_plan as PrintRunRequest['filament_plan'] | undefined
    const chosen = seededPlan?.slots ?? []
    const mine = slotKeys(filaments)
    const same = mine.length === seeded.seedSlots.length && mine.every((key, at) => key === seeded.seedSlots[at])
    if (!seeded.seedIsOwn && !same) return
    // #6218: the seed's colour match, as it was chosen or quoted. A seed made before
    // #6218 (an item quoted, or a batch step saved, then) carries the dialog's old fixed
    // `false`, so it opens with the switch off, as it was quoted; the user may switch it on.
    // This runs after the choices read settles; a later re-read of the same remembered
    // value keeps the seeded flag (`useFilamentPlan` resets only on a new source or value).
    if (typeof seededPlan?.force_colour_match === 'boolean') setForceColourMatch(seededPlan.force_colour_match)
    // #9992: the seed's switch; a whole seed that leaves it out had it on.
    if (typeof seed.filament_process_values === 'boolean') setFilamentValues(seed.filament_process_values)
    else if (!('partial' in seeded && seeded.partial)) setFilamentValues(true)
    // #10166: the seed's switch; a whole seed that leaves it out had it off.
    if (typeof seed.repair_mesh === 'boolean') setRepairMesh(seed.repair_mesh)
    else if (!('partial' in seeded && seeded.partial)) setRepairMesh(false)
    // #11654: the seed's switch; a whole seed that leaves it out had it on, but a quote
    // recorded before the switch was sliced without the file's settings.
    if (typeof seed.file_settings === 'boolean') setUseFile(seed.file_settings)
    else if (!('partial' in seeded && seeded.partial)) setUseFile(!(handSeed && !('file_settings' in seed)))
    const inventory = new Set((filaments.spools ?? []).map((spool) => spool.spool_id))
    setPlan((current) =>
      current.map((choice) => {
        const pick = chosen.find((entry) => entry.slot_id === choice.slot_id)
        return pick && inventory.has(pick.spool_id) ? { ...pick } : choice
      }),
    )
    const seedChoices = seed.choices
    if (!sliced && seedChoices) {
      if ((seedChoices.nozzles ?? []).length > 0) changeNozzles(seedChoices.nozzles ?? [])
      changeQuality({ tier: seedChoices.tier ?? null, processName: seedChoices.process_name ?? null })
      // #9520: a quote recorded with no bed type was sliced on the default plate.
      if (handSeed) setBedType(String(dumpedChoices(seedChoices).bed_type))
      else if (againSeed && seedChoices.bed_type) setBedType(seedChoices.bed_type)
      // #9740: Print again prints each slot on the side the print chose by hand, as the
      // agent's print_again does; Simple names them (`simple-hand-sides`).
      if (!handSeed && againSeed && Object.keys(seedChoices.sides ?? {}).length > 0) setSides(seedChoices.sides ?? {})
    }
    // #9480: a partial seed (Print again's) sets only what it names; the rest keeps the
    // dialog's own choice, as another step's seed does.
    const partial = 'partial' in seeded && seeded.partial
    const whole = seeded.seedIsOwn && !partial
    if (!partial || seed.options) setOptions(seed.options ?? {})
    if (seed.copies !== undefined && seed.copies !== null) setCopies(seed.copies)
    // A step's own seed is its sequence, Default included; another step's names one only
    // when it has one, and otherwise leaves the subject's remembered one (#4970).
    if (whole) setPrintSequence(seed.print_sequence ?? null)
    else if (seed.print_sequence) setPrintSequence(seed.print_sequence)
    // #2998: the slicer settings follow the sequence's rule.
    const seedOverrides = sentOverrides(seed.process_overrides)
    if (!sliced && (whole || seedOverrides !== null)) setProcessOverrides(seedOverrides ?? {})
    // #9179: and so do the filament settings, which Simple then sends and names.
    const seedFilament = sentFilamentSettings(seed.filament_settings)
    if (!sliced && (whole || seedFilament !== null)) {
      setFilamentSettings(seedFilament ?? {})
      setSeededFilament(seedFilament ?? {})
    }
    if (seeded.seedIsOwn) {
      // Its own choices, the ones a mount resets to the defaults (#2718 review): saving
      // the step again without them would queue it without the supports, tower or
      // profiles the user chose.
      setPlate(seed.all_plates ? 'all' : seed.plate_ids?.length ? seed.plate_ids : [seed.plate_id ?? 1])
      if (!partial || seed.supports) setSupports(seed.supports ?? null)
      if (!partial || seed.prime_tower) setPrimeTower(seed.prime_tower ?? null)
      if (!partial || seed.filament_profiles) restoreProfiles(seed.filament_profiles ?? [])
      if (!sliced && (!partial || seed.part_settings)) {
        setPartSettings(seed.part_settings ?? {})
        setSeededParts(seed.part_settings ?? {})
      }
    }
  }, [
    seeded,
    choices,
    printers,
    printerId,
    lanChoosable,
    registryPrinter,
    askRegistry,
    registry.data,
    registry.error,
    filaments,
    planReady,
    project,
    ownProjects.loading,
    ownDefaultPending,
    sliced,
    askPrinter,
    changeNozzles,
    changeQuality,
    handSeed,
    againSeed,
    setBedType,
    setSides,
    setPlan,
    setForceColourMatch,
    setPlate,
    setPrintSequence,
    setProcessOverrides,
    setFilamentSettings,
    setSeededFilament,
    setPartSettings,
    setSeededParts,
    restoreProfiles,
    reseed,
  ])

  /**
   * #9476 — the parts of an item's print setup that are not its accepted quote's
   * (`itemPrint.seed`), named as the dialog names them. The server refuses such a print
   * (`requote_needed`). #9520: this mirrors `orders/printing.py` `setup_differences` field
   * for field: each key of `COMPARED_SETUP` that `runItemPrint` sends, `choices` compared
   * whole as both sides dump it (`dumpedChoices`), and a printer name either side leaves
   * null not compared. `accepted_fixes` are `fixesUnquoted`'s.
   */
  const unquotedSetup: string[] = []
  if (itemSeed && seedDone && printChoices && !sliced) {
    const printerDiffers =
      (itemSeed.printer_id != null && sentPrinterId !== null && itemSeed.printer_id !== sentPrinterId) ||
      (itemSeed.printer != null && registryPrinter !== null && itemSeed.printer !== registryPrinter)
    if (printerDiffers) unquotedSetup.push('printer')
    if (itemSeed.choices) {
      const quoted = dumpedChoices(itemSeed.choices)
      const sent = dumpedChoices(printChoices)
      for (const [key, name] of Object.entries(CHOICE_NAMES)) {
        if (!sameJson(quoted[key], sent[key]) && !unquotedSetup.includes(name)) unquotedSetup.push(name)
      }
    }
    if (!sameJson(itemSeed.prime_tower ?? null, primeTower)) unquotedSetup.push('prime tower')
    if (!sameJson(slicedSupports(itemSeed.supports ?? null), slicedSupports(supports))) unquotedSetup.push('supports')
    if ((itemSeed.print_sequence ?? null) !== printSequence) unquotedSetup.push('print sequence')
    if (!sameJson(itemSeed.process_overrides ?? null, sentProcess)) unquotedSetup.push('slicer settings')
    // #9294: a quote's filament settings that Bambuddy's slicer refuses have a notice of their own.
    if (!quoteFilamentRefused && !sameJson(itemSeed.filament_settings ?? null, sentFilament)) unquotedSetup.push('filament settings')
    // #9992: unset and on are one choice, as `_compared` reads them.
    if (filamentValuesChoice !== null && (itemSeed.filament_process_values !== false) !== filamentValuesChoice)
      unquotedSetup.push('filament process values')
    // #10166: unset and off are one choice, as `_compared` reads them.
    if (repairChoice !== null && (itemSeed.repair_mesh === true) !== repairChoice) unquotedSetup.push('mesh repair')
    // #11654: unset and on are one choice; a quote from before the field had none of them.
    const quotedFile = 'file_settings' in itemSeed && itemSeed.file_settings !== false
    if (fileSettingsChoice !== null && quotedFile !== fileSettingsChoice) unquotedSetup.push("the file's settings")
  }
  /**
   * #9492, #9545 — the accepted analyzer fixes this item's print sends, which are not its
   * quote's, so the server refuses the print (`requote_needed`). It sends Checks' list only
   * when the person changed it in this dialog and it is not the quote's (null and `[]` are
   * both none); otherwise it sends none, which prints the quote's. "Use the quote's"
   * cannot change them: a fix is accepted or removed in Checks.
   */
  const fixesUnquoted =
    itemSeed !== null &&
    !sliced &&
    checksFixes !== null &&
    checksLoaded !== null &&
    !sameIds(checksFixes, checksLoaded) &&
    !sameIds(checksFixes, itemSeed.accepted_fixes ?? NO_IDS)
  /**
   * #9545 — the quote's fix count when this item prints as quoted while Checks lists other
   * fixes the person did not change: `AnalyzerPanel` says the print goes without them.
   */
  const fixesAsQuoted =
    itemSeed !== null && !sliced && checksFixes !== null && !fixesUnquoted && !sameIds(checksFixes, itemSeed.accepted_fixes ?? NO_IDS)
      ? (itemSeed.accepted_fixes ?? NO_IDS).length
      : undefined

  /** #2672 — this step's run request, what the review lists, and what the check refuses. */
  function stepChoice(): BatchStepChoice | null {
    if (!batch || !printChoices) return null
    const body = printRunBody({
      printerId: sentPrinterId,
      registryPrinter,
      plan,
      forceColourMatch,
      filamentProcessValues: filamentValuesChoice,
      repairMesh: repairChoice,
      fileSettings: fileSettingsChoice,
      printChoices,
      copies,
      plate,
      projectId,
      // #9476: a folder chosen in place of a project, as Print sends it.
      folderId,
      options: sentOptions,
      printSequence,
      // What Print would send (#1899, #3628, #717): a batch step keeps them for Queue all.
      supports,
      primeTower,
      filamentProfiles: sentProfiles,
      partSettings: sentParts,
      processOverrides: sentProcess,
      filamentSettings: sentFilament,
      rackPosition,
      rackAlgorithm: chosenAlgorithm,
    })
    // #9479: the step's accepted analyzer fixes go with its run, as Print sends them.
    const fixes = sliced ? NO_IDS : acceptedFixes
    const request = fixes.length > 0 ? { ...body, accepted_fixes: [...fixes] } : body
    const spools = filaments?.spools ?? []
    const estimate = sliced ? slicedEstimate(sliced, first, filaments, single ?? 'all') : previewSlice.result
    const summary: BatchSummary = {
      printer: printerName,
      plate: single === null ? platesSummary(plate, plates) : plateLabel(plates, single),
      spools: plan.map((choice) => {
        const spool = spools.find((entry) => entry.spool_id === choice.spool_id)
        const name = spool ? [spool.material, spool.color_name ?? spool.colour].filter(Boolean).join(' ') : `spool ${choice.spool_id}`
        return `Slot ${choice.slot_id}: ${name}`
      }),
      print_seconds: estimate?.print_time_seconds ?? null,
      filament_g: estimate?.filament_used_g ?? null,
      slots: filaments ? slotKeys(filaments) : [],
      warnings: check.current ? shown(check.verdict?.warnings).map((warning) => warning.message) : [],
    }
    // A sliced file is never refused (#2671): what its check says is only ever a warning.
    const problems = check.current && !sliced ? [...(check.verdict?.errors ?? []), ...(startRefusal === null ? [] : [startRefusal])] : []
    // #9476, #9520: what the file remembers goes with the step, and Queue all saves it once
    // it starts the file's print, as a print remembers its choices; the bed type then too.
    return { request, remember: runPrint.rememberedChoices(), summary, problems }
  }

  function nextStep() {
    const choice = stepChoice()
    if (!batch || !choice) return
    batch.onNext(choice)
  }

  /**
   * #4250 — Quote: the dialog's own choices, sliced on every plate and priced. #4693: the
   * page runs it; the dialog waits only for it to be accepted, not for minutes of slicing,
   * and stays open with its choices when the check refuses it.
   */
  /** #9476 — a refusal of the quote or the item's print, said as the run says its own. */
  function handingRefused(cause: unknown) {
    setHandingError(refusalText(cause))
    setHandingWarnings(cause instanceof ApiError ? problemWarnings(cause.problem) : [])
    if (cause instanceof ApiError && cause.status === 422) setRefusedFor(handingKey)
  }

  function handingStarts() {
    setHandingBusy(true)
    setHandingError(null)
    setHandingWarnings([])
    setRefusedFor(null)
  }

  async function runQuote() {
    if (!quote || !printChoices) return
    handingStarts()
    try {
      await quote.start({
        ...(registryPrinter ? { printer: registryPrinter } : {}),
        printer_id: sentPrinterId,
        filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
        choices: printChoices,
        filaments: sentPriced,
        // A support slot with no filament chosen yet prices nothing.
        support_filaments: Object.fromEntries(Object.entries(support).filter(([, filament]) => filament)),
        // #5627: what the quote slices with, so its print can send the same.
        ...(sentParts === null ? {} : { part_settings: apiParts(sentParts) }),
        // #4673: the whole print setup, which the quote records and its print sends.
        ...(printSequence === null ? {} : { print_sequence: printSequence }),
        ...(supports === null ? {} : { supports }),
        ...(primeTower === null ? {} : { prime_tower: primeTower }),
        // #2998: and any slicer setting by key.
        ...(sentProcess === null ? {} : { process_overrides: sentProcess }),
        // #9179: and any filament setting by key, per slot.
        ...(sentFilament === null ? {} : { filament_settings: sentFilament }),
        // #9992: and the filament presets' process values switched off.
        ...sentFilamentValues,
        // #10166: and the mesh repair switched on.
        ...sentRepair,
        // #11654: and the file's own settings switched off.
        ...sentFileSettings,
        // #9492: the accepted analyzer fixes, which the quote slices with and records.
        ...(acceptedFixes.length > 0 ? { accepted_fixes: [...acceptedFixes] } : {}),
        ...(designInputs === null ? {} : { inputs: designInputs }),
      })
      close()
    } catch (cause) {
      // The page follows a quote that may be running (`useSliceQuotes`); this is a refusal.
      handingRefused(cause)
    } finally {
      setHandingBusy(false)
    }
  }

  /**
   * #9091 — Quote again with these settings: the item's print setup as a slice quote, as
   * Quote sends it. The item's own filaments price it, and no design changes.
   */
  function requoteBody(choices: NonNullable<typeof printChoices>): SliceQuoteRequest {
    return {
        ...(registryPrinter ? { printer: registryPrinter } : {}),
        printer_id: sentPrinterId,
        filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
        choices,
        filaments: {},
        ...(sentParts === null ? {} : { part_settings: apiParts(sentParts) }),
        ...(printSequence === null ? {} : { print_sequence: printSequence }),
        ...(supports === null ? {} : { supports }),
        ...(primeTower === null ? {} : { prime_tower: primeTower }),
        ...(sentProcess === null ? {} : { process_overrides: sentProcess }),
        ...(sentFilament === null ? {} : { filament_settings: sentFilament }),
        ...sentFilamentValues,
        ...sentRepair,
        ...sentFileSettings,
        ...(acceptedFixes.length > 0 ? { accepted_fixes: [...acceptedFixes] } : {}),
    }
  }

  async function runRequote() {
    if (!itemPrint?.requote || !printChoices) return
    handingStarts()
    try {
      await itemPrint.requote(requoteBody(printChoices))
      close()
    } catch (cause) {
      handingRefused(cause)
    } finally {
      setHandingBusy(false)
    }
  }

  /** #4719 — an order item's print body: the dialog's choices, as the item's print sends them. */
  function itemPrintBody(choices: NonNullable<typeof printChoices>): OrderItemPrintRequest {
    return {
        ...(registryPrinter ? { printer: registryPrinter } : {}),
        printer_id: sentPrinterId,
        filament_plan: { slots: plan, force_colour_match: forceColourMatch, ids: 'sb' },
        choices,
        // #5627: the quote's, as the background slice was made with them.
        ...(sentParts === null ? {} : { part_settings: apiParts(sentParts) }),
        // #9476: the rack choice, as the run sends it; the quote does not compare it.
        rack_position: rackPosition,
        rack_algorithm: chosenAlgorithm,
        // #9476: the tower, supports and sequence as shown, seeded from the quote's.
        // Others than the quote's are refused `requote_needed`, which `unquotedSetup` says.
        ...(sliced ? {} : { prime_tower: primeTower, supports, print_sequence: printSequence }),
        // #2998: the slicer settings as shown, seeded from the quote's; none is sent as
        // null, so settings dropped here are not printed as the quote's unseen. Others than
        // the quote's are refused `requote_needed`.
        ...(sliced ? {} : { process_overrides: sentProcess }),
        // #9179: the filament settings follow the same rule. Simple sends the quote's,
        // never the remembered ones (#9230).
        ...(sliced ? {} : { filament_settings: sentFilament }),
        // #9992: the switch as shown, on as well as off, so a quote's off is never printed
        // unseen; another than the quote's is refused `requote_needed`.
        ...(filamentValuesChoice === null ? {} : { filament_process_values: filamentValuesChoice }),
        // #10166: the same for the mesh repair.
        ...(repairChoice === null ? {} : { repair_mesh: repairChoice }),
        // #11654: and for the file's own settings.
        ...(fileSettingsChoice === null ? {} : { file_settings: fileSettingsChoice }),
        // #9492, #9545: the accepted analyzer fixes Checks holds, only when `fixesUnquoted`
        // (the server refuses them `requote_needed`); none sent applies the quote's.
        ...(fixesUnquoted && checksFixes !== null ? { accepted_fixes: [...checksFixes] } : {}),
    }
  }

  /** #4719 — Print an order item: the dialog's choices, posted as the item's print. */
  async function runItemPrint() {
    if (!itemPrint || !printChoices) return
    handingStarts()
    try {
      await itemPrint.start(itemPrintBody(printChoices))
      // #9476: the plate the printer now has on it, as a print remembers it. Not the
      // model's choices: an item's spools and setup are the customer's.
      runPrint.rememberBedType()
      close()
    } catch (cause) {
      if (mayHaveRun(cause)) setHandingUnanswered((cause as ApiError).detail)
      else handingRefused(cause)
    } finally {
      setHandingBusy(false)
    }
  }

  /**
   * #9090 — Print and update the quote, first press: a slice quote of the dialog's setup,
   * sent as "Quote again with these settings" sends it, so it takes the background slice
   * the dialog made (`bambuddy/preview.py`). The dialog stays open on the new quote beside
   * the accepted one.
   */
  async function runRequoteQuote() {
    if (!itemPrint?.requotePrint || !printChoices) return
    const key = handingKey
    handingStarts()
    try {
      const made = await itemPrint.requotePrint.quote(requoteBody(printChoices))
      setRequoted({ quote: made, key })
    } catch (cause) {
      handingRefused(cause)
    } finally {
      setHandingBusy(false)
    }
  }

  /**
   * #9090 — Print and update the quote, second press: the item's print from the new quote,
   * whose run accepts it with the price policy shown, then prints the quote's own slice.
   */
  async function runRequotePrint() {
    if (!itemPrint?.requotePrint || !printChoices || !shownRequote) return
    handingStarts()
    try {
      await itemPrint.requotePrint.print(shownRequote.id, { ...itemPrintBody(printChoices), ...(requotePolicy === null ? {} : { price_policy: requotePolicy }) })
      runPrint.rememberBedType()
      close()
    } catch (cause) {
      if (mayHaveRun(cause)) setHandingUnanswered((cause as ApiError).detail)
      else handingRefused(cause)
    } finally {
      setHandingBusy(false)
    }
  }

  function close() {
    // Escape and the backdrop are ignored mid-run, as Cancel is: a closed dialog would
    // reopen with Print enabled and send the print a second time (#539 review).
    // Also ignored mid-create (#710 review): unmounting the picker would drop the
    // creating guard while its request is still in flight.
    if (running || projectCreating || handingBusy) return
    // The page's project (#317) outlives the dialog; only its own copy is reset.
    setOwnProjectId(null)
    setOptions({})
    setSupports(null)
    setPrimeTower(null)
    filamentProfiles.reset()
    setPartsOpened(false)
    setMissingShown(false)
    setSlicerOpened(false)
    setPicked(null)
    // #1084: the algorithm chosen here, and a failed save of it, are this session's too.
    algorithmSession.current += 1
    setChosen(null)
    setAlgorithmUnsaved(false)
    runPrint.reset()
    setHandingError(null)
    setHandingWarnings([])
    setRefusedFor(null)
    setHandingUnanswered(null)
    picker.reset()
    // The choices it carried are reset with the rest.
    carry.set(null)
    onClose()
  }

  /**
   * #6885 — the summary row's steps. Each is the one control for its choice: Simple opens
   * it under the row, Advanced shows it in its section, and never both.
   */
  const nozzleStep = choices && !sliced && (
    <NozzleStep
      sizes={choices.nozzle_sizes ?? []}
      installed={choices.installed ?? []}
      value={nozzles}
      oneExtruder={choices.one_extruder ?? false}
      onChange={picker.changeNozzles}
    />
  )
  const qualityStep = choices && !sliced && (
    <QualityStep
      size={size}
      tiers={choices.tiers?.[size] ?? []}
      processes={choices.processes?.[size] ?? []}
      ownProcesses={choices.own_process_presets?.[size] ?? []}
      ownApplied={choices.own_process_presets_applied}
      allOwnProcesses={Object.values(choices.own_process_presets ?? {}).flat()}
      tier={tier}
      processName={processName}
      onChange={picker.changeQuality}
    />
  )
  const plateStep = choices && !sliced && bedType !== null && (
    <PlateStep
      bedTypes={
        (choices.bed_types ?? []).includes(bedType) ? (choices.bed_types ?? []) : [bedType, ...(choices.bed_types ?? [])]
      }
      labels={choices.bed_type_labels ?? {}}
      value={bedType}
      lastBedType={choices.last_bed_type ?? null}
      printerName={printer?.name ?? null}
      onChange={picker.setBedType}
    />
  )
  /** Advanced: a summary cell opens its section and brings it into view. */
  function goToSection(id: SectionId) {
    sections.set(id, true)
    setScrollTo(id)
  }
  const choosePrinter = printers.length + lanChoosable.length + virtualPrinters.length > 1
  const printerSelect = choosePrinter && (
    <Select
      value={
        picker.registryAsked !== null
          ? `registry:${picker.registryAsked}`
          : // The printer asked for, while its read is out; then the one read.
            picker.printerAsked !== null
            ? String(picker.printerAsked)
            : printerId === null
              ? ''
              : String(printerId)
      }
      onValueChange={(next) =>
        next.startsWith('registry:') ? askRegistry(next.slice('registry:'.length)) : picker.askPrinter(Number(next))
      }
    >
      <SelectTrigger
        id="print-printer"
        aria-label="Printer"
        className={cn(summaryCell, 'pr-7 [&>svg]:absolute [&>svg]:top-1/2 [&>svg]:right-2 [&>svg]:-translate-y-1/2')}
      >
        <span className="text-xs text-muted-foreground">Printer</span>
        <span className="w-full min-w-0 truncate text-sm font-medium">
          <SelectValue placeholder="Choose a printer" />
        </span>
      </SelectTrigger>
      <SelectContent>
        {printers.map((entry) => (
          <SelectItem key={entry.id} value={String(entry.id)}>
            {entry.name}
            {entry.model ? ` (${entry.model})` : ''}
          </SelectItem>
        ))}
        {lanOnly.map((row) =>
          lanChoosable.includes(row) ? (
            <SelectItem key={row.id} value={`registry:${row.id}`}>
              {row.name}
              {row.model ? ` (${row.model})` : ''}: over the LAN
            </SelectItem>
          ) : (
            <SelectItem key={row.id} value={`registry:${row.id}`} disabled>
              {row.name}
              {row.model ? ` (${row.model})` : ''}: not printable over the LAN yet
            </SelectItem>
          ),
        )}
        {/* #9494 — a printer by its own name; Bambuddy's mode for it is only a quiet detail. */}
        {virtualPrinters.map((entry) => (
          <SelectItem
            key={entry.printer}
            value={`registry:${entry.printer}`}
            disabled={Boolean(entry.reason)}
            data-testid="virtual-printer-option"
          >
            {entry.name}
            {entry.model ? ` (${entry.model})` : ''}
            {entry.mode && (
              <>
                {' '}
                <span className="text-muted-foreground">{entry.mode}</span>
              </>
            )}
            {entry.reason ? `: ${entry.reason}` : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  const flowWord = (flow: string | undefined) => (flow === 'high_flow' ? 'High Flow' : 'Standard')
  const flows = [...new Set(nozzles.map((nozzle) => nozzle.flow))]
  const nozzleValue =
    flows.length > 1
      ? `${size} mm, ${nozzles.map((nozzle, side) => `${side === 0 ? 'left' : 'right'} ${flowWord(nozzle.flow)}`).join(', ')}`
      : `${size} mm ${flowWord(flows[0])}`
  const qualityValue =
    processLabel(processName, choices?.own_process_presets?.[size] ?? []) ??
    choices?.tiers?.[size]?.find((entry) => entry.tier === tier)?.process_name ??
    (tier === 'fine' ? 'Fine' : tier === 'draft' ? 'Draft' : 'Standard')
  const lastBedType = choices?.last_bed_type ?? null
  const bedLabel = bedType === null ? null : (choices?.bed_type_labels?.[bedType] ?? bedType)
  const summaryItems: SummaryItem[] = !choices
    ? []
    : [
        {
          id: 'printer',
          label: 'Printer',
          value: printerName ?? 'None chosen',
          control: printerSelect || undefined,
        },
        ...(sliced
          ? []
          : ([
              {
                id: 'nozzle',
                label: 'Nozzle',
                value: nozzleValue,
                ...(picker.advanced ? { onSelect: () => goToSection('nozzles') } : { panel: nozzleStep }),
              },
              ...(bedType === null
                ? []
                : [
                    {
                      id: 'plate' as const,
                      label: 'Bed plate',
                      value: bedLabel,
                      // The step's own reminder, said under the row while the step is not on
                      // screen: Simple's cell is shut, or Advanced's section is closed.
                      note:
                        lastBedType !== null &&
                        lastBedType !== bedType &&
                        (!picker.advanced || !sections.isOpen('quality'))
                          ? plateSwapReminder(printer?.name ?? null, lastBedType, bedType)
                          : undefined,
                      ...(picker.advanced ? { onSelect: () => goToSection('quality') } : { panel: plateStep }),
                    },
                  ]),
              {
                id: 'quality',
                label: 'Quality',
                value: qualityValue,
                ...(picker.advanced ? { onSelect: () => goToSection('quality') } : { panel: qualityStep }),
              },
            ] satisfies SummaryItem[])),
      ]
  /**
   * #6885 review — what a closed section still sends, said in its header, so a closed
   * section never hides a remembered hold, sequence, tower or slicer setting.
   */
  // The options disclosure's own merge, which follows its saves; the dialog's read until
  // it reports one.
  const effectiveOptions =
    optionsShown ??
    resolveOptions(
      remembered?.global_options,
      printerKey === null ? undefined : remembered?.printers?.[printerKey],
      scopeKey === undefined ? undefined : remembered?.models?.[scopeKey],
      sentOptions,
    )
  const filingSummary = [
    effectiveOptions.manual_start === true ? 'Waits for a manual start' : null,
    effectiveOptions.auto_off_after === true ? 'Powers off afterwards' : null,
    filedUnderLabel === null ? null : `Filed under ${filedUnderLabel}`,
    effectiveCopies === 1 ? null : `${effectiveCopies} copies`,
  ]
    .filter(Boolean)
    .join(', ')
  const towerSummary = [
    printSequence === null ? null : `Print sequence ${printSequence}`,
    supports === null ? null : supports.enabled ? `Supports ${supports.type ?? 'on'}` : 'No supports',
    primeTower === null ? null : primeTower.enabled ? 'Prime tower on' : 'Prime tower off',
  ]
    .filter(Boolean)
    .join(', ')
  const handSides = Object.keys(selection.sides).length
  const nozzleSummary = [
    nozzleValue,
    handSides === 0 ? null : `${handSides} ${handSides === 1 ? 'filament' : 'filaments'} on a side by hand`,
    rackPosition === null ? null : `rack position ${rackPosition}`,
  ]
    .filter(Boolean)
    .join(', ')
  const filamentCount = filamentChangedCount(sentFilament)
  const slicerSummary = [
    ...Object.keys(sentProcess ?? {}),
    filamentCount === 0 ? null : `${filamentCount} filament ${filamentCount === 1 ? 'setting' : 'settings'}`,
    // #11654: what the file changed is sliced with, so the closed section says it.
    ofFile?.applied && takenCount(ofFile) > 0 ? `${takenCount(ofFile)} changed in the file` : null,
  ]
    .filter(Boolean)
    .join(', ')
  /**
   * #9476 — what a quote or an item's print sends, as one key: a 422 for these choices
   * holds the button until one of them changes, as `refused` holds Print.
   */
  const handingKey = JSON.stringify([checkRequest, sentPriced, support, designInputs, acceptedFixes])
  const handingHeld = refusedFor !== null && refusedFor === handingKey
  const shownRequote = requoted !== null && requoted.key === handingKey ? requoted.quote : null
  /**
   * #9090 — the dialog's setup or settings per colour are not the accepted quote's, so Print
   * would be refused. Fixes that are not the quote's keep Print, which sends Checks' list.
   */
  const setupUnquoted = partsUnquoted || unquotedSetup.length > 0
  /** Null while the stored policy is unread and none is picked: the print then sends none, and the server applies the stored one. */
  const requotePolicy: RequotePrice | null = pickedPolicy ?? itemPrint?.requotePrint?.storedPolicy ?? null
  /** #9476 — a new quote opens on the last slice quote's setup: until it is applied, the choices are not yet its. */
  const quoteSeedPending = quoting && quote?.seed != null && !seedDone
  /** The footer's estimate: the plate the preview shows, as the preview pane says it. */
  const footerEstimate = sliced ? slicedEstimate(sliced, previewPlate, filaments, single ?? 'all') : previewSlice.result
  const footerCost = useSliceCost(footerEstimate, plan)
  /** The first check that holds Print (or Quote, #9476), said beside it. */
  const footerBlocking =
    handing && sliced
      ? 'This file is sliced already, so it cannot be sliced again here.'
      : noPlate
        ? 'No plate is chosen to print.'
        : missingShown && firstEmpty
          ? firstEmpty.message
          : filamentError
            ? 'ScadBuddy could not read the filament inventory.'
            : itemPrint && itemSeed !== null && !seedDone
              ? // #9762 — an item's Print waits for the quote's setup (`run-item-print`).
                "Loading the accepted quote's setup…"
              : quoteSeedPending
                ? // #11111 — Quote waits for the last slice quote's setup (`run-quote`).
                  "Loading the last quote's setup…"
              : runRefuses
                ? (check.verdict?.errors?.[0] ?? null)
                : startRefusal !== null
                  ? startRefusal
                : printerHold !== null
                  ? `${printerHold.title} Print is held until the printer has finished.`
                : repairFailure !== null
                  ? `The mesh repair failed: ${repairFailure}. Select "Check again" at the switch, or turn off "Repair the mesh".`
                : layoutFailure !== null
                  ? layoutFailure.text
                : quoting && unpriced
                  ? 'Choose a price-book filament for each slot.'
                  : null
  /**
   * #9476 — what holds Quote and an item's Print as it holds Print: no plate, the
   * inventory unread, a refusal the check found, a 422 for these choices.
   */
  const handingHolds =
    handingBusy || handingHeld || loading || !choices || !planReady || !printChoices || Boolean(sliced) || noPlate || Boolean(filamentError) || runRefuses || startRefusal !== null || repairFailure !== null || layoutFailure !== null || printerHold !== null

  const description =
    result || unanswered !== null
      ? undefined
      : quoting
        ? 'Choose the spools to slice with and the price-book filament for each slot. ScadBuddy slices every plate and prices it; nothing is queued.'
        : itemPrint
          ? itemSeed
            ? "It opens on the accepted quote's setup. Choose the spools; every plate prints, as many as the item still needs, and the item then follows the print."
            : 'Choose the spools; every plate prints, as many as the item still needs, and the item then follows the print.'
          : again
            ? // #9480 — the dialog opens on what the past print chose.
              sliced
              ? "It opens on this print's own sliced file, with the printer, plate and spools it printed with. Change any of them, then print it as it was sliced."
              : 'It opens on what this print chose: its printer, plate, spools and settings. Change any of them, then print.'
            : routeDescription(route, Boolean(sliced), picker.advanced)
  const split = (choices || source) && !result && unanswered === null
  const footer = handingUnanswered !== null ? (
          <Button type="button" variant="outline" onClick={close}>
            Close
          </Button>
        ) : quoting ? (
          <>
            <Button type="button" variant="outline" onClick={close} disabled={handingBusy}>
              Cancel
            </Button>
            <Button
              type="button"
              // As Print: an empty slot is said, not sent (#6885).
              onClick={() => guardMissing(() => void runQuote())}
              disabled={handingHolds || unpriced || quoteSeedPending}
              data-testid="run-quote"
              {...USER_ONLY}
            >
              {handingBusy && <Spinner />}
              Quote
            </Button>
          </>
        ) : itemPrint ? (
          <>
            <Button type="button" variant="outline" onClick={close} disabled={handingBusy}>
              Cancel
            </Button>
            {itemPrint.requote && (setupUnquoted || fixesUnquoted) && !shownRequote && (
              <Button
                type="button"
                variant="outline"
                onClick={() => guardMissing(() => void runRequote())}
                disabled={handingHolds}
                data-testid="requote-item"
                {...USER_ONLY}
              >
                Quote again with these settings
              </Button>
            )}
            {shownRequote ? (
              <Button
                type="button"
                onClick={() => guardMissing(() => void runRequotePrint())}
                disabled={handingHolds || quoteFilamentRefused}
                data-testid="run-requote-print"
                {...USER_ONLY}
              >
                {handingBusy && <Spinner />}
                Print and update the quote
              </Button>
            ) : itemPrint.requotePrint && setupUnquoted ? (
              <Button
                type="button"
                // #9090: in place of Print, which the server would refuse `requote_needed`.
                onClick={() => guardMissing(() => void runRequoteQuote())}
                disabled={handingHolds || (itemSeed !== null && !seedDone) || quoteFilamentRefused}
                data-testid="requote-and-print"
                {...USER_ONLY}
              >
                {handingBusy && <Spinner />}
                Print and update the quote…
              </Button>
            ) : (
              <Button
                type="button"
                onClick={() => guardMissing(() => void runItemPrint())}
                // #9520: and until the quote's setup has seeded the dialog, or Print would send
                // the dialog's own, which the server refuses `requote_needed`.
                disabled={handingHolds || (itemSeed !== null && !seedDone) || partsUnquoted || quoteFilamentRefused}
                data-testid="run-item-print"
                {...USER_ONLY}
              >
                {handingBusy && <Spinner />}
                Print
              </Button>
            )}
          </>
        ) : batch ? (
          <>
            <Button type="button" variant="outline" onClick={close} disabled={batch.busy || projectCreating}>
              Cancel
            </Button>
            {batch.onBack && (
              <Button type="button" variant="outline" onClick={batch.onBack} disabled={batch.busy}>
                Back
              </Button>
            )}
            <Button type="button" variant="outline" onClick={batch.onSkip} disabled={batch.busy} data-testid="batch-skip">
              Skip
            </Button>
            <Button
              type="button"
              onClick={nextStep}
              // As Print: held until the default project (#3651) has seeded the step.
              disabled={
                batch.busy ||
                loading ||
                !choices ||
                !planReady ||
                ownProjects.loading ||
                ownDefaultPending ||
                projectCreating
              }
              data-testid="batch-next"
            >
              {batch.busy && <Spinner />}
              {batch.last ? 'Review' : 'Next'}
            </Button>
          </>
        ) : result ? (
          <>
            <Button type="button" variant="outline" onClick={close}>
              Done
            </Button>
            {queueUrl && (
              <Button type="button" onClick={() => openExternal(bambuddyLink(queueUrl))}>
                Open in queue
              </Button>
            )}
          </>
        ) : unanswered !== null ? (
          <>
            <Button type="button" variant="outline" onClick={close}>
              Close
            </Button>
            {route === 'bambuddy' ? (
              bambuddyUrl ? (
                <Button type="button" onClick={() => openExternal(`${bambuddyUrl}/queue`)}>
                  {"Open Bambuddy's queue"}
                </Button>
              ) : (
                settings.error && (
                  <Button type="button" variant="outline" onClick={settings.reload}>
                    {"Find Bambuddy's queue"}
                  </Button>
                )
              )
            ) : (
              // #10295 — a run over the LAN is in ScadBuddy's own queue, never Bambuddy's.
              route === 'native' &&
              virtualChosen === null && (
                <Button asChild data-testid="run-unanswered-queue">
                  {/* The dialog closes with the click, as with its other ways out. */}
                  <Link to={HISTORY_PATH} onClick={close}>
                    Open the queue
                  </Link>
                </Button>
              )
            )}
          </>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={close} disabled={running || projectCreating}>
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => guardMissing(() => void run())}
              // Held while the dialog's own project list and default (#3651) load, so a
              // Simple-mode print cannot go out before the default project has seeded it.
              disabled={
                running ||
                loading ||
                !choices ||
                noPlate ||
                !planReady ||
                refused ||
                runRefuses ||
                startRefusal !== null ||
                printerHold !== null ||
                repairFailure !== null ||
                layoutFailure !== null ||
                ownProjects.loading ||
                ownDefaultPending ||
                projectCreating
              }
              data-testid="run-print"
              {...USER_ONLY}
            >
              {running && <Spinner />}
              {queue ? 'Queue' : 'Print'}
            </Button>
          </>
        )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
    >
      {/* Bounded by the visible height, its body scrolling, so the title and Print stay
          in reach however tall the choices grow (#87, #1723). */}
      <DialogContent
        showCloseButton={false}
        className={cn('flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0', split ? 'sm:max-w-[1120px]' : 'sm:max-w-lg')}
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>
            {quoting ? 'Quote from a slice' : itemPrint ? 'Print the line item' : batch ? batch.title : queue ? 'Queue' : again ? 'Print again' : 'Print'}
          </DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4" data-testid="print-body">
      {result ? (
        <QueuedPanel
          result={{ ...result, warnings: shown(result.warnings) }}
          printerName={printerName}
          progress={progress}
          polling={polling}
          plates={plates}
        />
      ) : unanswered !== null ? (
        <p role="alert" className="text-sm text-destructive" data-testid="run-unanswered">
          {unanswered}{' '}
          {handingUnanswered !== null
            ? "The print may still have started. Check the item's attempts on the order before printing again, or it may print twice."
            : unansweredAdvice(route, virtualChosen !== null)}
        </p>
      ) : (
        <>
          {batch?.strip((step) => batch.onJump(step, stepChoice()))}
          {quote?.design && <DesignInputs design={quote.design} onChange={setDesignInputs} />}
          {loading && !choices && (
            <div className="mb-4 space-y-2" data-testid="print-loading">
              <p className="text-sm text-muted-foreground">Reading the printer and the inventory</p>
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          )}

          {loadError && (
            <div className="mb-4 flex flex-wrap items-baseline gap-x-3">
              <p role="alert" className="text-sm text-destructive">
                {loadError}
              </p>
              {/* #482: a Bambuddy blip or timeout should not need the dialog reopened. */}
              <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={picker.reload}>
                Retry
              </Button>
              {/* #4601 — Bambuddy's read failed, but a printer a run reaches over the LAN
                  needs none of it: the server named those, and one is a click away. */}
              {offeredRows.map((row) => (
                <Button
                  key={row.id}
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto px-0"
                  data-testid={`print-over-lan-${row.id}`}
                  onClick={() => askRegistry(row.id)}
                >
                  Print on {row.name} over the LAN
                </Button>
              ))}
            </div>
          )}

          {/* #2550 — the plates and the preview need only the source, so a choices read
              that is slow or failed (its error and Retry above) never hides them. Only
              the spool, printer and print controls wait for the choices. */}
          {(choices || source) && (
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,380px)]">
            <div className="min-w-0 space-y-3">
              {choices && (
                <>
                  <AdvancedSwitch
                    value={picker.advanced}
                    onToggle={picker.toggleAdvanced}
                    disabled={projectCreating}
                    native={native}
                    handing={handing}
                    sliced={Boolean(sliced)}
                  />
                  <PrintSummary items={summaryItems} expanded={expanded} onExpand={setExpanded} />
                  {lanBlocked.length > 0 && (
                    <ul className="grid gap-1 text-xs text-muted-foreground" data-testid="lan-blocked">
                      {lanBlocked.map(({ row, block }) => (
                        <li key={row.id}>
                          {/* #10295, #10313 — Bambuddy is named only while it lists printers of its own and the print takes its route. */}
                          {row.name} {route === 'bambuddy' && printers.length > 0 ? 'is not in Bambuddy and cannot' : 'cannot'} print over the LAN yet:{' '}
                          {block.reasons.map((reason, index) => {
                            const said = lanBlockReason(reason, block.seen_at)
                            return (
                              <span key={reason}>
                                {index > 0 && '; '}
                                {said.text} (
                                <Link to={said.href} className="underline">
                                  Settings
                                </Link>
                                )
                              </span>
                            )
                          })}
                          .
                        </li>
                      ))}
                    </ul>
                  )}
                  {/* #9476: not in a quote, which prints nothing; a LAN-only printer by its row. */}
                  {!quoting && <PrinterNowNotice route={route} printer={printerNow} />}

                  {filamentError && (
                    <div className="flex items-center gap-3" data-testid="filaments-unavailable">
                      <p className="text-xs text-destructive">
                        ScadBuddy could not read the filament inventory: {filamentError} Print is unavailable
                        until it loads.
                      </p>
                      <Button type="button" size="sm" variant="outline" onClick={retryFilaments}>
                        Retry
                      </Button>
                    </div>
                  )}
                  {sliced && <SlicedSettings profile={sliced} route={route} />}
                  {trayTarget &&
                    trays.open
                      // A native run's tray is a choice already: asked until it is answered. With
                      // no shelf record to link, it offers a new spool from the tray (R-7150-9).
                      .filter((tray) => !nativeRow || !claimed?.trays.includes(`${tray.ams_id}:${tray.tray_id}`))
                      .map((tray) => (
                      <TrayQuestion
                        // Keyed by its target and printer, so one printer's error and key
                        // are not the next one's.
                        key={`${nativeRow ? `native:${nativeRow.id}` : `bambuddy:${printerId}`}:${tray.ams_id}:${tray.tray_id}`}
                        {...trayTarget}
                        tray={tray}
                        // A native question's candidates are the shelf's (#4506); Bambuddy's, the inventory's.
                        spools={nativeRow ? openShelf : (filaments?.spools ?? [])}
                        held={heldSpools}
                        onAssigned={(link) => claim(tray, link)}
                        onDecline={() => trays.decline(tray)}
                      />
                    ))}
                  {filaments && (
                    <FilamentPicker
                      options={pickerOptions ?? filaments}
                      plan={plan}
                      onChange={setPlan}
                      copies={effectiveCopies}
                      offeredTrays={trays.offered}
                      gramsStale={slicedForSlots !== null && previewSlice.stale}
                      showMissing={missingShown}
                      oneExtruder={choices?.one_extruder ?? false}
                      // #8703 — a spool restored, or made from a tag, in "Find another spool":
                      // read the choices again, and carry the plan with it in that slot.
                      onReread={(slotId, spoolNumber) => {
                        carry.set({
                          plan: [...plan.filter((choice) => choice.slot_id !== slotId), { slot_id: slotId, spool_id: spoolNumber }],
                          ready: false,
                        })
                        picker.reload()
                      }}
                      slotExtra={(slotId) => {
                        const slot = (filaments.slots ?? []).find((row) => row.slot_id === slotId)
                        const presets = choices?.filament_presets?.[size] ?? []
                        const chosenPreset = overrides[String(slotId)]
                        const pricing = slotPricing.get(slotId)
                        const showPreset = slot !== undefined && choices !== null && !sliced && (presets.length > 0 || chosenPreset !== undefined)
                        if (!showPreset && !pricing && !takesParts) return null
                        return (
                          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5 border-t pt-2.5" data-testid={`slot-settings-${slotId}`}>
                            {showPreset && (
                              <SlotPreset
                                slot={slot}
                                presets={presets}
                                chosen={chosenPreset}
                                size={size}
                                spool={(filaments.spools ?? []).find(
                                  (row) => row.spool_id === plan.find((choice) => choice.slot_id === slotId)?.spool_id,
                                )}
                                onChange={picker.setOverride}
                              />
                            )}
                            {pricing && (
                              <SlotPricing
                                slotId={slotId}
                                spool={pricing.spool}
                                spoolFilament={pricing.ofSpool}
                                bySpool={pricing.bySpool}
                                chosen={bookFilaments.find((row) => row.id === priced[String(slotId - 1)]) ?? null}
                                filaments={bookFilaments}
                                onBySpool={(next) => setPricedBySpool((current) => ({ ...current, [String(slotId - 1)]: next }))}
                                onChoose={(id) => {
                                  setPriced((current) => ({ ...current, [String(slotId - 1)]: id }))
                                  setPricedBySpool((current) => ({ ...current, [String(slotId - 1)]: false }))
                                }}
                              />
                            )}
                            {takesParts && (
                              <PartSettingsDisclosure
                                slotId={slotId}
                                value={picker.partSettings[String(slotId)]}
                                baseline={slotBaseline(String(slotId), processParts, slotParts)}
                                compared={comparedBaseline(String(slotId), processParts, comparedParts, inexact)}
                                // Until a check has read the process's values, a value typed
                                // could not be told from the process's own.
                                processValues={processValues.values}
                                partKeys={processValues.partKeys}
                                file={partChanges(ofFile, slotId)}
                                mixed={ofFile?.parts?.[String(slotId)]?.mixed}
                                unread={processValues.unread}
                                loading={processValues.loading}
                                disabled={!check.processValuesRead}
                                partial={keepEqual}
                                onOpen={() => setPartsOpened(true)}
                                onChange={(next) => picker.setSlotPartSettings(slotId, next)}
                              />
                            )}
                          </div>
                        )
                      }}
                    />
                  )}
                  {/* #6218, #8683: on both paths; a native run waits in its own queue. */}
                  {filaments && (
                    <ColourMatchSwitch value={forceColourMatch} onChange={setForceColourMatch} route={route} />
                  )}
                  {/* #9992: a sliced file prints as it was sliced, so it takes no filament values. */}
                  {filaments && !sliced && (
                    <FilamentValuesSwitch
                      checked={filamentValues}
                      onChange={setFilamentValues}
                      applied={valuesApplied}
                      slots={check.filamentProcessValues}
                      ownPresets={ownPresetChosen(
                        plan,
                        filaments.spools ?? [],
                        overrides,
                        choices?.filament_presets?.[size] ?? [],
                        size,
                      )}
                    />
                  )}
                  {/* #11654: only a file whose author changed settings has any to use. */}
                  {changedAny(ofFile) && <FileSettingsSwitch checked={useFile} onChange={setUseFile} file={ofFile} />}
                  {/* #10166: a sliced file prints as it was sliced, so it takes no repair. */}
                  {filaments && !sliced && (
                    <MeshRepairSwitch
                      checked={repairMesh}
                      onChange={setRepairMesh}
                      report={check.meshRepair}
                      pending={check.meshRepairPending}
                      runningSeconds={check.meshRepairRunningSeconds}
                      failure={repairFailure}
                      onRetry={retryRepair}
                    />
                  )}
                  {shownRequote && itemPrint?.requotePrint && (
                    <RequoteConfirm
                      agreed={itemPrint.requotePrint.agreed}
                      quote={shownRequote}
                      currency={itemPrint.requotePrint.currency}
                      exponent={itemPrint.requotePrint.exponent}
                      thinMarginPercent={itemPrint.requotePrint.thinMarginPercent}
                      policy={requotePolicy}
                      storedPolicy={itemPrint.requotePrint.storedPolicy}
                      onPolicy={setPickedPolicy}
                      disabled={handingBusy}
                    />
                  )}
                  {partsUnquoted && !shownRequote && (
                    <p className="text-sm text-muted-foreground" role="status" data-testid="part-settings-unquoted">
                      These settings per colour are not the accepted quote&rsquo;s, so the print would not be
                      what was priced. Quote again with them, or{' '}
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0"
                        onClick={() => {
                          const quoted = sentPartSettings(itemPrint?.quoted) ?? {}
                          setPartSettings(quoted)
                          setSeededParts(quoted)
                        }}
                        data-testid="part-settings-use-quoted"
                      >
                        use the quote&rsquo;s
                      </Button>
                      .
                    </p>
                  )}
                  {unquotedSetup.length > 0 && !shownRequote && (
                    <p className="text-sm text-muted-foreground" role="status" data-testid="setup-unquoted">
                      {`This print's ${listed(unquotedSetup)} ${unquotedSetup.length === 1 ? 'is' : 'are'} not the accepted quote's, so the print would be refused. Quote again with ${unquotedSetup.length === 1 ? 'it' : 'them'}, or `}
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0"
                        onClick={() => {
                          seeding.current = 'printer'
                          setSeedDone(false)
                          setReseed((count) => count + 1)
                        }}
                        data-testid="setup-use-quoted"
                      >
                        use the quote&rsquo;s
                      </Button>
                      .
                    </p>
                  )}
                  {fixesUnquoted && (
                    <p className="text-sm text-muted-foreground" role="status" data-testid="fixes-unquoted">
                      The accepted changes in Checks are not the accepted quote&rsquo;s, so the print would be refused. Quote again with them, or change them in Checks.
                    </p>
                  )}
                  {quoting && filaments && (
                    <QuoteSupport
                      colourSlots={new Set((filaments.slots ?? []).map((slot) => slot.slot_id))}
                      filaments={bookFilaments}
                      value={support}
                      onChange={setSupport}
                    />
                  )}
                  {!sliced && (
                    <NozzlePlanLine
                      plan={slicedPlan ?? check.verdict?.nozzle_plan}
                      stale={!check.current}
                      sliced={slicedPlan !== null}
                    />
                  )}
                  {target && known && (
                    <Card size="sm" role="group" aria-labelledby="print-arrange">
                      <CardHeader>
                        <CardTitle id="print-arrange" className="text-sm">
                          Arrange
                        </CardTitle>
                      </CardHeader>
                      <CardContent className="space-y-2">
                      {stale && <p className="text-xs text-muted-foreground">{backfillNote([target])}</p>}
                      <div className="flex flex-wrap items-end gap-2">
                      <div className="grid min-w-0 flex-[1_1_14rem] gap-1.5">
                      <Label htmlFor="arrange-for" className="text-xs text-muted-foreground">
                        Arrange for
                      </Label>
                      <Select value={arrangeGoal} onValueChange={(next) => setArrangeGoal(next as ArrangeGoal)}>
                        <SelectTrigger id="arrange-for" className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {Object.entries(GOAL_LABELS)
                            .filter(([value]) => value !== 'keep_together')
                            .map(([value, text]) => (
                              <SelectItem key={value} value={value}>
                                {text}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={arranging || askBackfill}
                        onClick={() => (stale ? setAskFor(target.id) : void rearrange(false))}
                      >
                        Re-arrange for these spools
                      </Button>
                      </div>
                      {askBackfill && (
                        <div>
                          <BackfillPrompt
                            outputs={[target]}
                            onConfirm={() => void rearrange(true)}
                            onCancel={() => setAskFor(null)}
                          />
                        </div>
                      )}
                      <BackfillProgress outputs={[target]} progress={backfillProgress} />
                      {arrangeNote && (
                        <p aria-live="polite" className="text-xs text-muted-foreground">
                          {arrangeNote}
                        </p>
                      )}
                      {arrangeError && (
                        <p role="alert" className="text-sm text-destructive">
                          {arrangeError}
                        </p>
                      )}
                      </CardContent>
                    </Card>
                  )}

                  {/* #717: outside Advanced, since a suggested profile is on until switched off. */}
                  {!sliced && !handing && (
                    <FilamentProfilesStep suggestions={filamentProfiles.suggestions} onToggle={filamentProfiles.toggle} />
                  )}
                </>
              )}

              {/* #986 — one plate has no choice to make, but its name still says what prints. */}
              {plates.length === 1 && plates[0]?.name && (
                <p className="text-sm" data-testid="single-plate">
                  <span className="text-muted-foreground">Plate:</span>{' '}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button type="button" variant="link" className="h-auto p-0" onClick={() => setClickedPlate(1)}>
                        {plates[0].name}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>Show it in the preview</TooltipContent>
                  </Tooltip>
                </p>
              )}

              {handing && plates.length > 1 && (
                <p className="text-sm text-muted-foreground" data-testid="quote-every-plate">
                  {quoting ? 'Every plate is sliced and priced.' : 'Every plate is printed.'}
                </p>
              )}

              {!handing && plates.length > 1 && source && (
                <PlatesToPrint
                  plates={plates}
                  value={plate}
                  onChange={picker.setPlate}
                  thumbnailUrl={sourceApi(source).plateThumbnailUrl}
                  previewed={previewPlate}
                  onPreview={setClickedPlate}
                />
              )}

              {source && !sliced && (
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setPreviewOpen(true)}
                    data-testid="plate-preview-open"
                  >
                    Preview in 3D
                  </Button>
                  {/* Mounted only while open, keyed by plate: each open starts on Colors,
                      with no cut left over from another plate. */}
                  {previewOpen && (
                    <PlatePreviewDialog
                      key={plateKey(plate)}
                      open
                      onClose={() => setPreviewOpen(false)}
                      url={sourceApi(source).previewUrl(first)}
                      label={
                        // An output's preview is the whole output; a library file's, one
                        // plate, the first of several that print.
                        source.kind === 'output' && plates.length > 1
                          ? 'Every plate'
                          : single === null && plates.length > 1
                            ? `${plateLabel(plates, first)} (first of ${plate === 'all' ? plates.length : plate.length} plates)`
                            : plateLabel(plates, first)
                      }
                      colors={previewColors}
                      toolpathUrl={
                        // #2072 — the background slice's toolpaths, while they are of the
                        // choices on screen and of the plate this dialog shows. A multi-plate
                        // output's dialog shows every plate, which no one plate's slice is.
                        previewSlice.result &&
                        !previewSlice.stale &&
                        !(source.kind === 'output' && picker.plates.length > 1) &&
                        previewPlate === first
                          ? previewSlice.toolpathUrl
                          : null
                      }
                    />
                  )}
                </div>
              )}

              {choices && (
                <>
                  {/* #1660 — Simple hides the project step, but not where the print is filed. */}
                  {!handing && !picker.advanced && changingProject && projectPicker}
                  {!handing && !picker.advanced && !changingProject && filedUnderLabel !== null && (
                    <p className="text-sm text-muted-foreground" data-testid="print-filed-under">
                      Filed under: <span className="text-foreground">{filedUnderLabel}</span>{' '}
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0"
                        onClick={() => {
                          focusProject.current = true
                          setChangingProject(true)
                        }}
                        disabled={projectCreating}
                        data-testid="print-filed-under-change"
                      >
                        (change)
                      </Button>
                    </p>
                  )}

                  {/* #3635 — Simple mode shows no Options, but never hides a remembered
                      one that holds the job. */}
                  {/* #9179 — Simple sets no filament setting, but never hides remembered
                      ones it sends. */}
                  {/* #9230 — it names only the slots this output prints. */}
                  {/* #9243 — an order item's print shows it only when Bambuddy's slicer
                      cannot take its quote's settings. Advanced cannot help there: a print
                      without the quote's settings is refused until the item is quoted again,
                      so Print is held there, and the notice shows, in Simple and in Advanced
                      (#9294, #9305). */}
                  {quoteFilamentRefused && quoteFilament !== null ? (
                    <p className="text-xs text-muted-foreground" data-testid="item-quote-filament-settings">
                      {`The quote of this line item has filament settings: ${filamentSettingsText(quoteFilament)}. Bambuddy's slicer takes no filament settings. Quote the item again without them, or use the native slicer.`}
                    </p>
                  ) : (
                    !handing &&
                    !picker.advanced &&
                    shownFilament !== null && (
                      <p className="text-xs text-muted-foreground" data-testid="simple-filament-settings">
                        {leftOutFilament === null
                          ? `This print has filament settings you chose before: ${filamentSettingsText(shownFilament)}. Switch on Advanced to change them.`
                          : `This print leaves out filament settings you chose before, because Bambuddy's slicer takes none: ${filamentSettingsText(shownFilament)}. Switch on Advanced to remove them.`}
                      </p>
                    )
                  )}
                  {/* #9740 — Simple sets no side, but never hides sides chosen by hand that
                      it sends (Print again's recorded ones). */}
                  {!handing && !picker.advanced && !sliced && handSides > 0 && (
                    <p className="text-xs text-muted-foreground" data-testid="simple-hand-sides">
                      {`This print keeps the nozzle sides chosen before: ${Object.entries(selection.sides)
                        .sort(([a], [b]) => Number(a) - Number(b))
                        .map(([slot, side]) => `slot ${slot} ${side === 'L' ? 'left' : 'right'}`)
                        .join(', ')}. Switch on Advanced to change them.`}
                    </p>
                  )}
                  {!handing && !picker.advanced && (
                    <PrintOptionsDisclosure
                      route={route}
                      heldOnly
                      known={remembered}
                      subject={subject}
                      printerId={printerId}
                      registryPrinter={registryPrinter}
                      value={sentOptions}
                      toRemember={rememberOptions}
                      onChange={editOptions}
                    />
                  )}
                  {/* #768 — Advanced's steps. Simple sends what the side, rack, sequence,
                      supports, tower, filing and slicer steps open on without showing
                      them; it shows the nozzle, quality and plate in its summary row.
                      #6885 — Advanced groups them into sections, each one remembered open
                      or closed for this viewer; a closed one names in its header what it
                      still sends. */}
                  {picker.advanced && (
                    <>
                      {!sliced && (
                        <>
                          <PrintSection
                            id="nozzles"
                            open={sections.isOpen('nozzles')}
                            onToggle={(next) => sections.set('nozzles', next)}
                            summary={nozzleSummary}
                          >
                          {nozzleStep}
                          <NozzlePlanStep
                            plan={check.verdict?.nozzle_plan}
                            sides={selection.sides}
                            onSide={picker.setSide}
                            keepsSides={!multiPlate}
                          />
                          {/* #9476: a quote's body takes no rack choice; it slices on the printer's ranking. */}
                          {check.verdict?.rack && !quoting && (
                            <RackNozzleStep
                              rack={check.verdict.rack}
                              algorithm={rackAlgorithm}
                              position={rackPosition}
                              algorithmUnsaved={algorithmUnsaved}
                              route={route}
                              onAlgorithm={changeRackAlgorithm}
                              onPosition={(position) => setPicked(position === null ? null : { printerId, size, position })}
                            />
                          )}
                          </PrintSection>
                          <PrintSection
                            id="quality"
                            open={sections.isOpen('quality')}
                            onToggle={(next) => sections.set('quality', next)}
                            summary={[qualityValue, bedLabel].filter(Boolean).join(', ')}
                          >
                            {qualityStep}
                            {plateStep}
                          </PrintSection>

                          <PrintSection
                            id="tower"
                            open={sections.isOpen('tower')}
                            onToggle={(next) => sections.set('tower', next)}
                            summary={towerSummary}
                          >
                          <PrintSequenceStep
                            value={printSequence}
                            onChange={setPrintSequence}
                            inherited={templateSequence(defaultSettings)}
                            objects={check.current ? (check.verdict?.objects ?? null) : null}
                          />

                          <SupportsStep
                            value={supports}
                            onChange={setSupports}
                            templateSettings={defaultSettings}
                            fromFile={given?.kind !== 'output'}
                          />

                          <PrimeTowerStep
                            value={primeTower}
                            onChange={setPrimeTower}
                            templateSettings={defaultSettings}
                            fromFile={given?.kind !== 'output'}
                            // The filament step is the chosen plate's (useFilamentPlan reads it per
                            // plate), so these are that plate's filaments; null while they load.
                            colours={filaments ? (filaments.slots ?? []).length : null}
                          />
                          </PrintSection>
                        </>
                      )}

                      {!handing && (
                        <PrintSection
                          id="filing"
                          open={sections.isOpen('filing')}
                          onToggle={(next) => sections.set('filing', next)}
                          summary={filingSummary}
                        >
                          <PrintOptionsDisclosure
                            route={route}
                            subject={subject}
                            printerId={printerId}
                            registryPrinter={registryPrinter}
                            value={copies === null ? sentOptions : { ...sentOptions, quantity: copies }}
                            toRemember={copies === null ? rememberOptions : { ...rememberOptions, quantity: copies }}
                            onChange={({ quantity, ...rest }) => {
                              setCopies(quantity ?? null)
                              editOptions(rest)
                            }}
                            onEffective={reportOptions}
                          />

                          {projectPicker}

                          <CopiesField value={copies} remembered={rememberedCopies} onChange={setCopies} />
                        </PrintSection>
                      )}

                      {!sliced && (
                        <PrintSection
                          id="slicer"
                          open={sections.isOpen('slicer')}
                          onToggle={(next) => sections.set('slicer', next)}
                          summary={slicerSummary}
                        >
                          <SlicerSettingsEditor
                            id="slicer-settings"
                            title="Any setting, by key"
                            value={processOverrides}
                            baseline={
                              processValues.values === null
                                ? null
                                : {
                                    ...processValues.values,
                                    // #9992: the filament presets' print-wide values, over the process's,
                                    // while the slice takes them.
                                    ...(filamentValuesChoice === true ? (check.filamentPrintWide ?? {}) : {}),
                                    ...(given?.kind === 'output' ? printSettings : {}),
                                  }
                            }
                            file={fileProcessChanges}
                            // #9992: while the check has not read the filament values, a value equal
                            // to the process's may differ from the filament's, so it is sent.
                            partial={keepEqual}
                            unread={processValues.unread}
                            loading={processValues.loading}
                            onOpen={() => setSlicerOpened(true)}
                            onChange={setProcessOverrides}
                          />

                          {filaments && (filaments.slots ?? []).length > 0 && (
                            <FilamentSettingsEditor
                              slots={filaments.slots ?? []}
                              value={filamentSettings}
                              file={fileFilamentChanges}
                              onChange={setFilamentSettings}
                            />
                          )}

                          {given?.kind === 'output' && (
                            <SlicerDefaults
                              settings={printSettings}
                              overridden={[
                                ...(printSequence !== null ? ['print_sequence'] : []),
                                ...overriddenSupportKeys(supports),
                                ...overriddenTowerKeys(primeTower),
                                ...Object.keys(sentProcess ?? {}),
                              ]}
                            />
                          )}
                        </PrintSection>
                      )}
                    </>
                  )}

                  {/* The analyzers judge what the print slices: an output's 3MF, or a library
                      file's, read as a print of it reads it (#1753). */}
                  {/* #2671 — a sliced file's mesh is not read, so only the verdict shows. */}
                  {sliced ? (
                    verdict
                  ) : (
                    <AnalyzerPanel
                      target={analysisTarget}
                      request={analysisRequest}
                      allPlates={single === null}
                      onAcceptedFixes={onAcceptedFixes}
                      asQuoted={fixesAsQuoted}
                      // A single print, a batch step's Queue all (#9479) and a quote send
                      // `accepted_fixes`; an item's print sends them when `fixesUnquoted`.
                    >
                      {verdict}
                    </AnalyzerPanel>
                  )}
                </>
              )}
            </div>
            <div className="min-w-0 lg:sticky lg:top-0 lg:self-start">
              <PreviewPane
                key={previewPlate}
                // A sliced file has no mesh ScadBuddy reads: its plate image stands in.
                url={source && !sliced ? sourceApi(source).previewUrl(previewPlate, multiPlate) : null}
                thumbnailUrl={source ? sourceApi(source).plateThumbnailUrl(previewPlate) : null}
                label={multiPlate || plates[0]?.name ? previewLabel : null}
                slots={filaments?.slots ?? []}
                spools={filaments?.spools ?? []}
                plan={plan}
                colors={previewColors}
                slice={sliced ? slicedEstimate(sliced, previewPlate, filaments, single ?? 'all') : previewSlice.result}
                nozzlePlan={previewSlice.plan}
                keepsSides={!multiPlate}
                plateSlots={slicedPlateSlots(filaments?.slots ?? [], {
                  // The plates offered: a sliced file's own, not every plate Bambuddy lists.
                  plates: plates.length,
                  chosen: single ?? 'all',
                  sliced: previewSlice.plateId,
                })}
                stale={previewSlice.stale}
                slicing={previewSlice.slicing}
                progress={previewSlice.progress}
                sliceError={previewSlice.error}
                sliceWarnings={previewSlice.warnings}
                onReslice={sliced ? null : previewSlice.reslice}
                canReslice={previewSlice.canReslice}
                hold={sliceHold}
                onRecheck={check.request === null ? null : check.reload}
                rechecking={check.reading}
                reslicing={previewSlice.reslicing}
                repairs={sliceWaitsForRepair({
                  repairs: repairChoice === true,
                  starting: previewSlice.starting,
                  checkCurrent: check.current,
                  repairPending: check.meshRepairPending,
                })}
              />
            </div>
            </div>
          )}

          {runError &&
            (runWarnings.length > 0 ? (
              // #6737: the plain words lead; the slicer's own text stays, quieter, below them.
              <div role="alert" className="mt-3 text-sm">
                <WarningList warnings={runWarnings} testId="run-warnings" />
                <p className="mt-1 text-xs text-subtle">{runError}</p>
              </div>
            ) : (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {runError}
              </p>
            ))}
          {handingError &&
            (handingWarnings.length > 0 ? (
              // #9476: as the run's refusal, the plain words first.
              <div role="alert" className="mt-3 text-sm" data-testid="quote-error">
                <WarningList warnings={handingWarnings} testId="quote-warnings" />
                <p className="mt-1 text-xs text-subtle">{handingError}</p>
              </div>
            ) : (
              <p role="alert" className="mt-3 text-sm text-destructive" data-testid="quote-error">
                {handingError}
              </p>
            ))}
        </>
      )}
        </div>
        {/* #6885 — outside the scrolling body, so the estimate, the first check that holds
            Print, and Print stay in sight however long the choices grow. */}
        <DialogFooter className="m-0 shrink-0 flex-row flex-wrap items-center justify-end gap-y-2 px-5 py-3">
          {split && choices && (
            <FooterStatus
              estimate={footerEstimate}
              cost={footerCost}
              stale={!sliced && previewSlice.stale}
              slicing={!sliced && previewSlice.slicing}
              plateLabel={multiPlate ? previewLabel : null}
              blocking={footerBlocking}
            />
          )}
          {footer}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
