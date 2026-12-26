/**
 * #6262 — the Filament section's client for `/api/v1/filament/*`
 * (`backend/scadbuddy/api/filament.py`), typed from the generated `schema.d.ts`.
 */
import { ApiError, command, request, requestRaw } from './client'
import type { components, operations } from './schema'

type Schemas = components['schemas']
type Query<Op extends keyof operations> = NonNullable<operations[Op]['parameters']['query']>

export type Spool = Schemas['Spool']
/** #8841 — a tray colour a native print run waits for: the tray chosen for a slot lost its planned material and colour. */
export type AwaitedTray = Schemas['AwaitedTray']
/** The spec lists a field the server always sends (it has a default) as optional; here it is required. */
export type SpoolDetail = Schemas['SpoolDetail'] & Required<Pick<Schemas['SpoolDetail'], 'effective' | 'overridden' | 'names' | 'presets' | 'k_values' | 'low_stock' | 'in_use' | 'type_suppliers'>>
export type SpoolCreate = Schemas['SpoolCreate-Input']
export type SpoolPatch = Schemas['SpoolPatch']
export type SpoolDraft = Schemas['SpoolDraft']
export type SpoolBulkCreate = Schemas['SpoolBulkCreate']
export type SpoolBulkUpdated = Schemas['SpoolBulkUpdated']
export type SpoolsArchived = Schemas['SpoolsArchived']
export type TagBind = Schemas['TagBind']
export type TagBinding = Schemas['TagBinding']
export type PresetInput = Schemas['SpoolPresetCreate']
export type EffectivePreset = Schemas['EffectivePreset']
export type KValueInput = Schemas['SpoolKValueCreate-Input']
export type EffectiveKValue = Schemas['EffectiveKValue']
export type SpoolType = Schemas['SpoolType']
export type SpoolTypeDetail = Schemas['SpoolTypeDetail']
export type SpoolTypeCreate = Schemas['SpoolTypeCreate-Input']
export type SpoolTypePatch = Schemas['SpoolTypePatch']
export type TypePresetInput = Schemas['TypePresetCreate']
export type TypePreset = Schemas['TypePreset']
export type TypeKValueInput = Schemas['TypeKValueCreate']
export type TypeKValue = Schemas['TypeKValue']
export type TypeFill = Schemas['TypeFill']
export type FillRequest = Schemas['FillRequest']
/** The type fields a slicer profile fills (#6714, `filament/profile_fill.py` `Field`). */
export const FILL_FIELDS = ['nozzle_temp_min', 'nozzle_temp_max', 'bed_temp_min', 'bed_temp_max', 'density_g_cm3', 'diameter_mm', 'drying_temp_c', 'drying_hours'] as const
export type FillField = (typeof FILL_FIELDS)[number]
export type Location = Schemas['Location']
export type LocationDetail = Schemas['LocationDetail']
export type PathStep = Schemas['PathStep']
export type PlacedSpool = Schemas['PlacedSpool']
export type Resolved = Schemas['Resolved']
export type PrinterLabels = Schemas['PrinterLabels']
export type LabelTemplates = Schemas['LabelTemplates']
export type LabelTemplate = Schemas['LabelTemplate']
export type LabelSheet = Schemas['LabelSheet']
export type LabelTemplateChoice = Schemas['LabelTemplateChoice']
export type LabelsRequest = Schemas['LabelsRequest']
export type LabelOutput = Schemas['LabelOutput']
export type SavedLabelSheet = Schemas['SavedLabelSheet']
export type SheetLayout = Schemas['SheetLayout']
export type LabelSheetIn = Schemas['LabelSheetIn']
export type PrinterLabel = Schemas['PrinterLabel']
export type LocationNode = Schemas['LocationNode']
export type LocationCreate = Schemas['LocationCreate']
export type LocationPatch = Schemas['LocationPatch']
export type Sensor = Schemas['Sensor']
export type SensorIn = Schemas['SensorIn']
export type SensorPatch = Schemas['SensorPatch']
export type SensorReading = Schemas['SensorReading']
export type SensorNotification = Schemas['SensorNotification']
export type HaEntity = Schemas['HaEntity']
export type AmsSyncResult = Schemas['AmsSyncResult']
export type TagRow = Schemas['TagRow']
export type TagDetail = Schemas['TagDetail']
export type EventPage = Schemas['EventPage']
export type SpoolEvent = Schemas['SpoolEvent']
export type SpoolEventAdd = Omit<Schemas['SpoolEventAdd'], 'source'> & Partial<Pick<Schemas['SpoolEventAdd'], 'source'>>
export type LedgerRow = Schemas['LedgerRow']
export type EventQuery = Query<'list_events_api_v1_filament_events_get'>
export type InventorySummary = Schemas['InventorySummary']
export type SpoolHistory = Schemas['SpoolHistory']
export type TimelineRow = Schemas['TimelineRow']
export type GramsPoint = Schemas['GramsPoint']
export type SpoolMetrics = Schemas['SpoolMetrics']
export type AmsError = Schemas['AmsError']
export type InsertWeightCheck = Schemas['InsertWeightCheck']
export type SpoolArchive = Schemas['SpoolArchive']
export type ArchiveReason = NonNullable<SpoolArchive['reason']>
export type Closing = Schemas['Closing']
export type ClosingPreview = Schemas['ClosingPreview']
export type InsertWeightOffer = Schemas['InsertWeightOffer']
export type InsertWeightAccepted = Schemas['InsertWeightAccepted']
export type Forecast = Schemas['Forecast']
export type SpoolForecast = Schemas['SpoolForecast']
export type TypeForecast = Schemas['TypeForecast']
export type InventoryMetrics = Schemas['InventoryMetrics']
export type PriceSeries = Schemas['PriceSeries']
export type SpendRow = Schemas['SpendRow']
export type MetricsQueryParams = Query<'get_metrics_api_v1_filament_metrics_get'>
export type MaterialNumberStats = Schemas['MaterialNumberStats']
export type MaterialNumberRow = Schemas['MaterialNumberRow']
export type MaterialNumberQueryParams = Query<'get_material_number_stats_api_v1_filament_metrics_material_numbers_get'>
export type CostCalculation = Schemas['CostCalculation']
/**
 * #7152 — the route's query, with money narrowed to exact decimal strings (the spec also
 * allows a number, which would go through a float); `tax`, `shipping` and `quantity` may be left out.
 */
export type CostQueryParams = Omit<Query<'get_cost_per_kg_api_v1_filament_cost_per_kg_get'>, 'price' | 'tax' | 'shipping'> & {
  price: string
  tax?: string
  shipping?: string
}
export type FilamentInventoryView = Schemas['FilamentInventoryView']
export type CsvRow = Schemas['CsvRow']
export type ImportPreview = Schemas['ImportPreview']
export type ImportRowResult = Schemas['ImportRowResult']
export type TypeProposals = Schemas['TypeProposals']
export type TypeProposal = Schemas['TypeProposal']
export type UngroupedSpool = Schemas['UngroupedSpool']
export type TypeProposalPick = Schemas['TypeProposalPick']
export type TypeProposalResult = Schemas['TypeProposalResult']

/** Each catalog kind (`filament/catalog.py` `CATALOGS`) and the row it holds. */
export interface CatalogRows {
  materials: Schemas['Material']
  subtypes: Schemas['Subtype']
  brands: Schemas['Brand']
  categories: Schemas['Category']
  effects: Schemas['Effect']
  'insert-materials': Schemas['InsertMaterial']
  'insert-types': Schemas['InsertType']
  colours: Schemas['Colour']
  'location-kinds': Schemas['LocationKind']
}
export type CatalogKind = keyof CatalogRows
/**
 * A catalog row to add or the fields to change. The route takes any object and checks it
 * against the kind's model (`MaterialCreate`, `BrandPatch` …), which the spec does not
 * carry, so this is the row's own fields, all optional, and `archived`.
 */
export type CatalogInput<K extends CatalogKind> = Partial<
  Omit<CatalogRows[K], 'id' | 'created_at' | 'updated_at' | 'archived_at' | 'bb_catalog_id' | 'aliases' | 'source' | 'synced_at' | 'bb_colour_id'>
> & { archived?: boolean }

/**
 * #6706 — the catalogs whose rows have aliases (`filament/catalog.py` `NameTable`): each
 * name and alias is a key (letters and digits, any case) no other name or alias of the
 * catalog has, a subtype's within its material.
 */
export const ALIASED_KINDS = ['materials', 'subtypes', 'brands', 'categories', 'effects'] as const
export type AliasedKind = (typeof ALIASED_KINDS)[number]
export const isAliasedKind = (kind: CatalogKind): kind is AliasedKind => (ALIASED_KINDS as readonly string[]).includes(kind)

const BASE = '/filament'
const seg = encodeURIComponent

function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value != null) search.set(key, String(value))
  const text = search.toString()
  return text ? `?${text}` : ''
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })

// -- spools ---------------------------------------------------------------------------

/** `awaitingHome` (#7167) keeps only the spools asked which spool goes into their home dry box. */
export const listSpools = (options: { includeArchived?: boolean; needsType?: boolean; awaitingHome?: boolean; awaited?: boolean } = {}) =>
  request<Spool[]>(
    `${BASE}/spools${query({ include_archived: options.includeArchived || undefined, needs_type: options.needsType, awaiting_home: options.awaitingHome, awaited: options.awaited })}`,
  )

/** #8841 — the tray colours native print runs wait for (no SB spool named), the oldest first. */
export const listAwaitedTrays = () => request<AwaitedTray[]>(`${BASE}/awaited-trays`)

/** A spool without its suppliers' prices: the server's cost service can take seconds to give them (#11793). */
export const getSpool = (id: string) => request<SpoolDetail>(`${BASE}/spools/${seg(id)}?prices=false`)
/** A spool with its suppliers' prices, for a view that shows them. */
export const getPricedSpool = (id: string) => request<SpoolDetail>(`${BASE}/spools/${seg(id)}`)

/**
 * Spools from CSV rows the browser parsed (no file bytes are sent). `dry_run` answers what
 * each row would do; a write needs `key`, one `Idempotency-Key` per opened preview, so a
 * retry answers the first result and writes nothing.
 */
export const importSpools = (rows: CsvRow[], options: { dryRun: true } | { dryRun: false; key: string }) =>
  request<ImportPreview>(`${BASE}/spools/import`, {
    ...json('POST', { rows, dry_run: options.dryRun }),
    ...(options.dryRun ? {} : { headers: { 'Idempotency-Key': options.key } }),
  })

export const createSpool = (body: SpoolCreate) => request<Spool>(`${BASE}/spools`, json('POST', body))

/**
 * #7150 — `quantity` identical spools, each with its own number, with their place, presets
 * and K values, in one transaction. `key` is one `Idempotency-Key` per opened form, so a
 * retry or a double click answers the first spools and makes no more.
 */
export const bulkCreateSpools = (body: SpoolBulkCreate, key: string) =>
  request<Spool[]>(`${BASE}/spools/bulk`, { ...json('POST', body), headers: { 'Idempotency-Key': key } })

/** #7150 — a new spool's draft from an existing one: not its number, tags, tray, ledger, weight lock or `added_full`. */
export const copySpool = (id: string) => request<SpoolDraft>(`${BASE}/spools/${seg(id)}/copy`)

/** Only the fields sent change; `null` clears an override. */
export const patchSpool = (id: string, body: SpoolPatch) => request<Spool>(`${BASE}/spools/${seg(id)}`, json('PATCH', body))

/**
 * `archived: false` restores it. An archive (#7684) names its `reason` and may send the final
 * weighing (`final_reading_g` with the spool, or `final_grams` of filament), booked just before
 * the `archived` event, whose `data` keeps the closing. `archived: false` with `undo` takes the
 * archive back with all it booked (#11547); a 409 `undo_stale` once the spool changed since.
 */
export const archiveSpool = (id: string, body: SpoolArchive = { archived: true }) =>
  request<Spool>(`${BASE}/spools/${seg(id)}/archive`, json('POST', body))

/** #7684 — what archiving with these inputs would record, and what disagrees with the reason. Reads only. */
export const closingPreview = (id: string, reason: ArchiveReason | null, finalReadingG: number | null, finalGrams: number | null) => {
  const query = new URLSearchParams()
  if (reason) query.set('reason', reason)
  if (finalReadingG != null) query.set('final_reading_g', String(finalReadingG))
  if (finalGrams != null) query.set('final_grams', String(finalGrams))
  const text = query.toString()
  return request<ClosingPreview>(`${BASE}/spools/${seg(id)}/closing${text ? `?${text}` : ''}`)
}

/**
 * #7151 — the same patch on several spools, all or none: a spool that refuses it refuses
 * the edit (a 422 naming its number). `not_found` lists the ids that name no spool.
 */
export const bulkUpdateSpools = (spoolIds: string[], patch: SpoolPatch) =>
  request<SpoolBulkUpdated>(`${BASE}/spools/bulk-update`, json('POST', { spool_ids: spoolIds, patch }))

export type ConsumedResetDone = Schemas['ConsumedResetDone']

/** #7149: a `consumed_reset` event on each spool named (1 to 500); the grams left stay. */
export const resetSpoolsConsumed = (spoolIds: string[]) =>
  request<ConsumedResetDone>(`${BASE}/spools/reset-consumed`, json('POST', { spool_ids: spoolIds }))

/**
 * #7151 — archive (`true`) or restore several spools in one request; each spool's outcome is in the answer.
 * #8707: a restore with `unplaced` (the caller moves the spools at once) takes each spool out of its old place.
 */
export const bulkArchiveSpools = (spoolIds: string[], archived: boolean, { unplaced = false }: { unplaced?: boolean } = {}) =>
  request<SpoolsArchived>(
    `${BASE}/spools/${archived ? 'bulk-archive' : 'bulk-restore'}`,
    json('POST', { spool_ids: spoolIds, ...(!archived && unplaced ? { unplaced: true } : {}) }),
  )

/** Only a spool that never printed (409 otherwise: archive it). */
export const deleteSpool = (id: string) => request<void>(`${BASE}/spools/${seg(id)}`, { method: 'DELETE' })

export const bindTag = (spoolId: string, body: TagBind) =>
  request<TagBinding>(`${BASE}/spools/${seg(spoolId)}/tags`, json('POST', body))

// -- tags read through Web NFC (#7273) -----------------------------------------------------

export type TagReadIn = Schemas['TagReadIn']
export type TagReadResult = Schemas['TagReadResult']
export type NdefRecord = Schemas['NdefRecord']
export type DecodedSpool = Schemas['DecodedSpool']

/**
 * One phone read: finds or makes the tag by its UID, and answers its spool, what its records
 * decode to, a new spool's draft, and what to do `next`. With `bind_spool_id`, binds it there first.
 */
export const postTagRead = (body: TagReadIn) => request<TagReadResult>(`${BASE}/tags/reads`, json('POST', body))

/** The body of core's OpenPrintTag consumed-weight plan (#8067): the tag's memory as the app read it. */
export interface ConsumedWeightIn {
  uid: string
  spool_id: string
  memory_hex: string
  block_size: number
}

/**
 * Core's plan (`tools/go/core/internal/tagreads` `consumed.go`, typed by hand because Python's
 * spec has no such route): the aux blocks that change, each with the bytes it holds and the
 * bytes it gets. No writes means the tag already holds the weight.
 */
export interface ConsumedWeightPlan {
  tag_id: string
  consumed_weight_g: number
  previous_consumed_weight_g: number | null
  block_size: number
  aux_first_block: number
  aux_last_block: number
  writes: { block: number; old_hex: string; new_hex: string }[]
}

export const planConsumedWeight = (body: ConsumedWeightIn) =>
  request<ConsumedWeightPlan>(`${BASE}/tags/openprinttag/consumed-weight`, json('POST', body))

export type TagBackup = Schemas['TagBackup']
export type TagBackupIn = Schemas['TagBackupIn']
export type TagRecords = Schemas['TagRecords']
export type TagRecordsIn = Schemas['TagRecordsIn']
export type TagWrittenIn = Schemas['TagWrittenIn']

/** Keeps what a tag holds just before a write (G7); the write names the `backup_id`. */
export const createTagBackup = (body: TagBackupIn, signal?: AbortSignal) =>
  request<Schemas['TagBackupMade']>(`${BASE}/tags/backups`, { ...json('POST', body), signal })

/** A tag's backups, newest first (the first page, up to 50). */
export const listTagBackups = (tagId: string) => request<TagBackup[]>(`${BASE}/tags/${seg(tagId)}/backups`)

/** The records that put the spool on the tag just read and backed up; the server picks the format (G2). */
export const spoolTagRecords = (spoolId: string, body: TagRecordsIn) =>
  request<TagRecords>(`${BASE}/spools/${seg(spoolId)}/tag-records`, json('POST', body))

/** Checks a write against its read-back and binds the tag to the spool. */
export const spoolTagWritten = (spoolId: string, body: TagWrittenIn) =>
  request<TagReadResult>(`${BASE}/spools/${seg(spoolId)}/tag-written`, json('POST', body))

/** A backup's records, to write back; `body` names a fresh `restore` backup of the tag as just read. */
export const restoreTagBackup = (tagId: string, backupId: string, body: TagRecordsIn) =>
  request<TagRecords>(`${BASE}/tags/${seg(tagId)}/backups/${seg(backupId)}/restore`, json('POST', body))

export type NfcJob = Schemas['NfcJob']
export type NfcJobClaimIn = Schemas['NfcJobClaimIn']
export type NfcJobResultIn = Schemas['NfcJobResultIn']

/** The agents' NFC jobs no page armed yet, oldest first (G4). */
export const listPendingNfcJobs = () => request<NfcJob[]>(`${BASE}/nfc-jobs?state=pending`)

/** One job and its `state`; the page watches the job it armed, as the agent can cancel it (R23). */
export const getNfcJob = (id: string) => request<NfcJob>(`${BASE}/nfc-jobs/${seg(id)}`)

/**
 * Arms a job for this page. A write job's claim names the `records_sha256` of the records the
 * person saw (R22): 409 `records_mismatch` when the job holds others, `job_not_pending` once it ended.
 */
export const claimNfcJob = (id: string, body: NfcJobClaimIn = {}) => request<NfcJob>(`${BASE}/nfc-jobs/${seg(id)}/claim`, json('POST', body))

/** Queues a job for the phone page; the Tags tab's "Read chip" queues a `read` (#8366). */
export const createNfcJob = (body: Schemas['NfcJobIn']) => request<NfcJob>(`${BASE}/nfc-jobs`, json('POST', body))

/**
 * Ends a job as cancelled without arming it; the agent's tool sees `cancelled`. The route also
 * cancels an `armed` job whose write has not begun, so a page that armed it since the last poll
 * stops; 409 `write_begun` once a write's backup is kept. A job that had already ended is answered
 * unchanged.
 */
export const cancelNfcJob = (id: string) => request<NfcJob>(`${BASE}/nfc-jobs/${seg(id)}/cancel`, { method: 'POST' })

/** Ends an armed job with what the tag gave, or with an `error`. */
export const postNfcJobResult = (id: string, body: NfcJobResultIn) => request<NfcJob>(`${BASE}/nfc-jobs/${seg(id)}/result`, json('POST', body))

// -- The RFID override mode (#6264) --------------------------------------------------

export type RfidStatus = Schemas['RfidStatus']
export type RfidReconcileReport = Schemas['RfidReconcileReport']

export const getRfidStatus = () => request<RfidStatus>(`${BASE}/rfid/status`)

/** Waits up to 5 s for the write to land: `pending` with the detail `busy` means it applies on the next refresh. */
export const setOverrideMode = (enabled: boolean) => request<RfidStatus>(`${BASE}/rfid/override-mode`, json('PUT', { enabled }))

/** Runs once what the spool refresh Schedule runs: the mode, the pending tags, the override slots. */
export const reconcileRfid = () => request<RfidReconcileReport>(`${BASE}/rfid/reconcile`, { method: 'POST' })

// -- The Bambuddy sync (#6265) ----------------------------------------------------------

export type SyncStatus = Schemas['SyncStatus']
export type SyncError = Schemas['SyncError']

/** The last pass, the last clean one, its counts, the items whose last write failed, and why no pass runs (`skipped`). */
export const getSyncStatus = () => request<SyncStatus>(`${BASE}/sync/status`)

/**
 * Asks for a full pass now; it runs in the background, and `getSyncStatus` shows how it went.
 * 409 (`code` `no_bambuddy` or `nothing_pushes`) when no pass can run, 503 when it could not be asked for.
 */
export const runSync = () => request<Schemas['SyncRun']>(`${BASE}/sync/run`, { method: 'POST' })

export type PresetImport = Schemas['PresetImport']

export type PullReport = Schemas['PullReport']

/** #6261: a one-time pull of Bambuddy's spools into ScadBuddy's own; it waits for the print worker (up to 4.5 min). */
export const importBambuddySpools = () => request<PullReport>(`${BASE}/bambuddy/import`, { method: 'POST' })

/** #7244 — bring Bambuddy's filament presets into ScadBuddy's own once, whatever the presets direction says. */
export const importBambuddyPresets = () => request<PresetImport>(`${BASE}/presets/bambuddy-import`, { method: 'POST' })

export type SyncPass = Schemas['SyncPass']
export type SyncPassPage = Schemas['SyncPassPage']

/** #6905 — a page of sync passes, newest first, failed ones too; pass `next_cursor` back as `cursor`. */
export const listSyncPasses = (params: Query<'list_filament_sync_passes_api_v1_filament_sync_passes_get'> = {}) =>
  request<SyncPassPage>(`${BASE}/sync/passes${query(params)}`)

export type LinksResetCounts = Schemas['LinksResetCounts']
export type LinksResetPreview = Schemas['LinksResetPreview']
export type LinksResetDone = Schemas['LinksResetDone']

/**
 * #6773 — what a reset of the Bambuddy links would delete, and the instance they belong to.
 * #6845 — `same_bambuddy`: the Bambuddy set up now is the links' own, so a reset with `expectKept`
 * keeps them. `bambuddy_unreadable`: that Bambuddy could not be read, so only the delete is offered.
 * Reads ScadBuddy and the configured Bambuddy's spools.
 */
export const getResetPreview = () => request<LinksResetPreview>(`${BASE}/sync/reset-links`)

/**
 * #6773 — deletes the Bambuddy links of `confirmInstance` (the preview's `instance`), then a full pass
 * links the configured Bambuddy afresh. #6845 — `expectKept` is the preview's `same_bambuddy`: true
 * reads that Bambuddy again and, while it is still the links' own, deletes nothing (`kept`); false is
 * the confirmed delete, which reads no Bambuddy. 409 with `code` `confirm_mismatch`, `same_instance`,
 * `nothing_to_reset` or `proof_changed` (the Bambuddy could not be read or changed since the preview)
 * when it deletes nothing.
 */
export const resetSyncLinks = (confirmInstance: string, expectKept: boolean) =>
  request<LinksResetDone>(
    `${BASE}/sync/reset-links`,
    json('POST', { confirm_instance: confirmInstance, expect_kept: expectKept }),
  )

/** Takes a tag off its spool; `cleared` when the phone wrote the tag empty first (#8362). */
export const unbindTag = (tagId: string, reason: 'unbound' | 'cleared' = 'unbound') =>
  request<TagBinding>(`${BASE}/tags/${seg(tagId)}/binding${reason === 'unbound' ? '' : `?reason=${reason}`}`, { method: 'DELETE' })

/** The spool's effective presets: its own rows (`overridden`) and its type's for the keys it has none for. */
export const getSpoolPresets = (id: string) => request<EffectivePreset[]>(`${BASE}/spools/${seg(id)}/presets`)

/** `getSpoolPresets` with the `ETag` that names the spool's own rows, for `setSpoolPresets`' `ifMatch` (#9225). */
export async function readSpoolPresets(id: string): Promise<{ rows: EffectivePreset[]; version: string | null }> {
  const response = await requestRaw(`${BASE}/spools/${seg(id)}/presets`, { headers: { Accept: 'application/json' } })
  return { rows: (await response.json()) as EffectivePreset[], version: response.headers.get('ETag') }
}

/**
 * Replaces the spool's own presets; the answer is its effective set. With `ifMatch` (a
 * `readSpoolPresets` version), a change since that read is a 412 `presets_changed` (#9225).
 */
export const setSpoolPresets = (id: string, rows: PresetInput[], ifMatch?: string | null) => {
  const init = json('PUT', rows)
  return request<EffectivePreset[]>(`${BASE}/spools/${seg(id)}/presets`, ifMatch ? { ...init, headers: { 'If-Match': ifMatch } } : init)
}

/** Replaces the spool's own K values; the answer is its effective set. */
export const setSpoolKValues = (id: string, rows: KValueInput[]) =>
  request<EffectiveKValue[]>(`${BASE}/spools/${seg(id)}/k-values`, json('PUT', rows))

/** One spool's ledger, oldest first. */
export const listSpoolEvents = (id: string) => request<SpoolEvent[]>(`${BASE}/spools/${seg(id)}/events`)

/** #6269 — the spool's timeline (newest first), its grams series, its metrics and the burn window. */
export const getSpoolHistory = (id: string) => request<SpoolHistory>(`${BASE}/spools/${seg(id)}/history`)

/** A weighing (`grams`: the filament left, without the empty spool) or a drying (`temp_c`, `hours`). */
export const addSpoolEvent = (id: string, body: SpoolEventAdd) => request<SpoolEvent>(`${BASE}/spools/${seg(id)}/events`, json('POST', body))

/**
 * Whether a scale reading of a new, unused spool offers its insert an empty weight (#7280), or with `empty` a reading of a
 * used-up spool (#7300). Read it before the weighing.
 */
export const insertWeightOffer = (spoolId: string, readingG: number, empty = false) =>
  request<InsertWeightCheck>(`${BASE}/spools/${seg(spoolId)}/insert-weight-offer?reading_g=${encodeURIComponent(String(readingG))}${empty ? '&empty=true' : ''}`)

/**
 * Accepts the offer: the insert's empty weight becomes the mean of its new-spool readings, or with `empty` its empty
 * spools' readings (#7300). Run it before the weighing. `newEmptyWeightG` is the offer's weight; a mean that moved since
 * is a 409 `insert_weight_changed` (#7450-2).
 */
export const acceptInsertWeight = (spoolId: string, readingG: number, newEmptyWeightG?: number, empty = false) =>
  request<InsertWeightAccepted>(`${BASE}/spools/${seg(spoolId)}/insert-weight`, json('POST', { reading_g: readingG, new_empty_weight_g: newEmptyWeightG, ...(empty ? { empty } : {}) }))

/**
 * `null` takes it out of every place. A full dry box is a 409 `box_full` naming `occupant_id`
 * unless `ifOccupied` is `replace` (#7167). `answers` is the unloaded spool whose home-return
 * prompt this move answers: its `home_asked_at` clears (404 for no such spool, 422
 * `not_its_home` when its home is not `locationId`). `expectedOccupantId` is the box's spool the
 * person saw: a replace finds another there and is a 409 `box_full` naming it, archiving nothing.
 * `reopens` (#11547) is the undo of an answer: that unloaded spool's prompt opens again.
 * `restoresHome` (#11547) is the home the spool had (null: none) before the move this one undoes.
 */
/** A replace names the box's spool it expects; without it the server answers 422 `expected_occupant_required` (#7167). */
type MoveOptions = { answers?: string; expectedLocationId?: string | null; reopens?: string; restoresHome?: string | null } & ({ ifOccupied?: 'refuse'; expectedOccupantId?: string } | { ifOccupied: 'replace'; expectedOccupantId: string })

export const moveSpool = (id: string, locationId: string | null, options: MoveOptions = {}) =>
  request<Spool>(
    `${BASE}/spools/${seg(id)}/move`,
    json('POST', {
      location_id: locationId,
      if_occupied: options.ifOccupied,
      ...(options.answers ? { answers: options.answers } : {}),
      ...(options.expectedOccupantId ? { expected_occupant_id: options.expectedOccupantId } : {}),
      ...(options.expectedLocationId !== undefined ? { expected_location_id: options.expectedLocationId } : {}),
      ...(options.reopens ? { reopens: options.reopens } : {}),
      ...(options.restoresHome !== undefined ? { restores_home: options.restoresHome } : {}),
    }),
  )

/**
 * The spool's place now, when `cause` is a 409 `move_stale` (#7168): `expectedLocationId` was not where
 * the spool was, or it is archived. `null` for any other error.
 */
export const staleOf = (cause: unknown): { locationId: string | null; archived: boolean } | null => {
  if (!(cause instanceof ApiError) || cause.status !== 409) return null
  const body = cause.problem as { code?: unknown; location_id?: unknown; archived?: unknown }
  if (body.code !== 'move_stale') return null
  return { locationId: typeof body.location_id === 'string' ? body.location_id : null, archived: body.archived === true }
}

/** Books each loaded spool's AMS remaining percent (#6268); the answer counts what it did and what it skipped. */
export const syncAmsWeights = () => request<AmsSyncResult>(`${BASE}/spools/sync-ams-weights`, { method: 'POST' })

// -- spool types ----------------------------------------------------------------------

export const listTypes = (options: { includeArchived?: boolean } = {}) =>
  request<SpoolType[]>(`${BASE}/types${query({ include_archived: options.includeArchived || undefined })}`)

export const getType = (id: string) => request<SpoolTypeDetail>(`${BASE}/types/${seg(id)}`)

/** Adds a type, or with `id` changes one (only the fields sent). */
export function upsertType(body: SpoolTypeCreate): Promise<SpoolType>
export function upsertType(body: SpoolTypePatch, id: string): Promise<SpoolType>
export function upsertType(body: SpoolTypeCreate | SpoolTypePatch, id?: string): Promise<SpoolType> {
  return id === undefined
    ? request<SpoolType>(`${BASE}/types`, json('POST', body))
    : request<SpoolType>(`${BASE}/types/${seg(id)}`, json('PATCH', body))
}

/** #7703 — only a type's cost (`null` clears it), not checked for required properties: a one-field action. */
export const setTypeCost = (id: string, costPerKg: string | null) => request<SpoolType>(`${BASE}/types/${seg(id)}/cost-per-kg`, json('PUT', { cost_per_kg: costPerKg }))

export const setTypePresets = (id: string, rows: TypePresetInput[]) =>
  request<TypePreset[]>(`${BASE}/types/${seg(id)}/presets`, json('PUT', rows))

export const setTypeKValues = (id: string, rows: TypeKValueInput[]) =>
  request<TypeKValue[]>(`${BASE}/types/${seg(id)}/k-values`, json('PUT', rows))

/**
 * #6714 — fills the type's empty fields from its slicer profile. `refresh` answers the profile's
 * values that differ and writes nothing; `apply` writes the fields a person confirmed (409 when
 * the profile no longer gives one), and with `k_values` the K values the refresh showed, sent back
 * as `shown_k_values` (409 when Bambuddy now gives others).
 */
export const fillTypeFromProfile = (id: string, body: FillRequest = {}) =>
  request<TypeFill>(`${BASE}/types/${seg(id)}/fill-from-profile`, json('POST', body))

/** #6714 — fills every type's empty fields from its slicer profile; `refresh` only compares. */
export const fillTypesFromProfile = (body: { refresh?: boolean } = {}) =>
  request<TypeFill[]>(`${BASE}/types/fill-from-profile`, json('POST', body))

/** #6701 — the types proposed for the spools that need one, and the spools in no group. */
export const listTypeProposals = () => request<TypeProposals>(`${BASE}/type-proposals`)

/** #6701 — makes (or reuses) each picked group's type and types its spools, in one transaction. */
export const confirmTypeProposals = (groups: TypeProposalPick[]) =>
  request<TypeProposalResult>(`${BASE}/type-proposals/confirm`, json('POST', { groups }))

// -- 3DFP preset fetch (#6625) ---------------------------------------------------------

export type ProfileFetch = Schemas['ProfileFetch']
export type ProfileFetchStarted = Schemas['ProfileFetchStarted']
export type ProfileFetchStatus = Schemas['ProfileFetchStatus']
export type MissingKey = Schemas['MissingKey']

export type TdfpSearchAsk = Schemas['SearchAsk']
export type TdfpCandidate = Schemas['Candidate']
export type TdfpSearchAnswer = Schemas['SearchAnswer']
export type TdfpCreateRequest = Schemas['TdfpCreateRequest']
export type TdfpCreated = Schemas['TdfpCreated']

/** #7025: searches 3dfilamentprofiles.com on the profile-fetch worker; it reads only and stores nothing. */
export const searchTdfp = (ask: TdfpSearchAsk) => request<TdfpSearchAnswer>(`${BASE}/tdfp/search`, json('POST', ask))

/**
 * #7025: adds a filament to 3dfilamentprofiles.com, once per `key` (the same key and body answer the
 * first outcome). `status` `duplicate` saved nothing; `type_id`, when sent, takes the new id.
 */
export const createTdfpFilament = (body: TdfpCreateRequest, key: string) =>
  request<TdfpCreated>(`${BASE}/tdfp/filaments`, { ...json('POST', body), headers: { 'Idempotency-Key': key } })

/**
 * Starts a fetch of the type's presets from 3dfilamentprofiles.com (its saved `tdfp_id`),
 * or joins the one that runs (`joined`). 422 `no_tdfp_id` or `no_printer_models`; 503 when
 * the fetch could not be started.
 */
export const startProfileFetch = (typeId: string) =>
  request<ProfileFetchStarted>(`${BASE}/types/${seg(typeId)}/profile-fetch`, { method: 'POST' })

/** The type's last fetch (`run`, null when it never had one) and the keys it has no preset for (`gaps`). */
export const getProfileFetch = (typeId: string) => request<ProfileFetchStatus>(`${BASE}/types/${seg(typeId)}/profile-fetch`)

// -- catalogs, locations ----------------------------------------------------------------

/** A catalog in sort order; `q` keeps the rows where every word matches some text (a colour's maker, material and hex too, #6907). */
export const listCatalog = <K extends CatalogKind>(kind: K, options: { includeArchived?: boolean; q?: string } = {}) =>
  request<CatalogRows[K][]>(`${BASE}/catalog/${seg(kind)}${query({ include_archived: options.includeArchived || undefined, q: options.q?.trim() || undefined })}`)

// -- the colour catalog's syncs (#6907) -------------------------------------------------

export type ColourSync = Schemas['ColourSync']
export type ColourSyncSource = ColourSync['source']

export type ColourCode = Schemas['ColourCode']

/** #6907: Bambu Studio's colour table by the `code` digits of a Bambu SKU; 404 for an unknown code, 503 with no table. */
export const lookupBambuColourCode = (code: string) =>
  request<ColourCode>(`${BASE}/bambu-colour-codes?code=${encodeURIComponent(code)}`)

/** Each source's newest run, with its progress while it runs. */
export const listColourSyncs = () => request<ColourSync[]>(`${BASE}/colour-syncs`)

/** Runs a sync as a command (followed past its 202); a failed read is a run with `state: 'failed'`, not an error. */
export const startColourSync = (source: ColourSyncSource, force = false) =>
  command<ColourSync>(`${BASE}/colour-syncs`, json('POST', { source, force }))

/** Adds a row, or with `id` changes one (only the fields sent). */
/** Replace a row's aliases; a key another name or alias holds is a 409 that names the holder. */
export const setCatalogAliases = <K extends AliasedKind>(kind: K, id: string, aliases: string[]) =>
  request<CatalogRows[K]>(`${BASE}/catalog/${seg(kind)}/${seg(id)}/aliases`, json('PUT', { aliases }))

/** The row whose name or alias has `name`'s key (a subtype: `materialId`'s own, else one for every material); 404 for none. */
export const resolveCatalog = <K extends AliasedKind>(kind: K, name: string, materialId?: string) =>
  request<CatalogRows[K]>(`${BASE}/catalog/${seg(kind)}/resolve${query({ name, material_id: materialId })}`)

export const upsertCatalog = <K extends CatalogKind>(kind: K, body: CatalogInput<K>, id?: string) =>
  id === undefined
    ? request<CatalogRows[K]>(`${BASE}/catalog/${seg(kind)}`, json('POST', body))
    : request<CatalogRows[K]>(`${BASE}/catalog/${seg(kind)}/${seg(id)}`, json('PATCH', body))

/** With `station`, only the stations for flow tasks (#8062), flat and by name. */
export const listLocations = (options: { includeArchived?: boolean; station?: boolean } = {}) =>
  request<LocationNode[]>(`${BASE}/locations${query({ include_archived: options.includeArchived || undefined, station: options.station || undefined })}`)

/** #6955 — one place with its code, kind, path, children and spools; an archived place still answers. */
export const getLocation = (id: string) => request<LocationDetail>(`${BASE}/locations/${seg(id)}`)

/** #6955 — what a short code (`L-12`, `S-142`) names; the route is `/api/v1/codes/{code}`, outside `BASE`. */
export const resolveCode = (code: string) => request<Resolved>(`/codes/${seg(code)}`)

/** #6955 — the printers' place labels; `null` is every printer. */
export const printerLabels = (printerIds: string[] | null) =>
  request<PrinterLabels>(`${BASE}/printer-labels`, json('POST', { printer_ids: printerIds }))

/** #7157 — the label templates, and a custom label's bounds. */
export const listLabelTemplates = () => request<LabelTemplates>(`${BASE}/label-templates`)

/** #7216 — saves a new sheet grid (409 `label_sheet_name_taken` or `too_many_label_sheets`, 422 for a grid that does not fit its page). */
export const createLabelSheet = (body: LabelSheetIn) => request<SavedLabelSheet>(`${BASE}/label-sheets`, json('POST', body))

/** #7216 — replaces a saved sheet's name and layout; the next print uses the new grid. */
export const replaceLabelSheet = (id: string, body: LabelSheetIn) => request<SavedLabelSheet>(`${BASE}/label-sheets/${seg(id)}`, json('PUT', body))

/** #7216 — deletes a saved sheet; a choice that still names it is refused `label_sheet_gone` at the next print. */
export const deleteLabelSheet = (id: string) => request<void>(`${BASE}/label-sheets/${seg(id)}`, { method: 'DELETE' })

/**
 * #7157, #7216 — the labels file of these spools, then these places (`POST /filament/labels`), as the answer's bytes for
 * `downloadBlob`: a PDF, one PNG, or a ZIP of PNGs (R-7216-6). A refusal throws `ApiError` with the sentence for
 * the person (`no_label_base`, `png_too_large`, an unknown id).
 */
export async function labelsFile(body: LabelsRequest): Promise<Blob> {
  const response = await requestRaw(`${BASE}/labels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/pdf, image/png, application/zip' },
    body: JSON.stringify(body),
  })
  return response.blob()
}

/** #7216 — the name to save a labels file under, from its type (R-7216-6). */
export function fileName(blob: Blob): string {
  if (blob.type === 'image/png') return 'labels.png'
  if (blob.type === 'application/zip') return 'labels.zip'
  return 'labels.pdf'
}

/** Adds a place, or with `id` changes one (only the fields sent). */
export function upsertLocation(body: LocationCreate): Promise<Location>
export function upsertLocation(body: LocationPatch, id: string): Promise<Location>
export function upsertLocation(body: LocationCreate | LocationPatch, id?: string): Promise<Location> {
  return id === undefined
    ? request<Location>(`${BASE}/locations`, json('POST', body))
    : request<Location>(`${BASE}/locations/${seg(id)}`, json('PATCH', body))
}

// -- tags, the ledger, the totals ------------------------------------------------------------

export const listTags = (options: { includeUnbound?: boolean } = {}) =>
  request<TagRow[]>(`${BASE}/tags${query({ include_unbound: options.includeUnbound || undefined })}`)

export const getTag = (id: string) => request<TagDetail>(`${BASE}/tags/${seg(id)}`)

/**
 * #8271 — a tag's raw dump: the `tag_dump` blob its `raw_blob` names, as the blob store holds it.
 * The route is core's (Go, `internal/tagreads/dump.go`), so its shape is written here by hand.
 * Key trailers (blocks 3, 7, … 63) are never stored; `missing_blocks` are data blocks not read.
 */
export interface TagDump {
  format: string
  uid: string
  tag_type: string | null
  blocks: { index: number; data_hex: string }[]
  missing_blocks: number[]
}

export const getTagDump = (id: string) => request<TagDump>(`${BASE}/tags/${seg(id)}/dump`)

/** A page of the ledger, newest first; pass `next_cursor` back as `cursor`. */
export const listEvents = (filters: EventQuery = {}) => request<EventPage>(`${BASE}/events${query(filters)}`)

export const getSummary = () => request<InventorySummary>(`${BASE}/summary`)

/** #6269 — each unarchived spool's burn and empty day, and each type's days of stock and reorder day. */
export const getForecast = () => request<Forecast>(`${BASE}/forecast`)

/** #6269 — stock now, and the consumption and waste from `since` to `until` (both days included). */
export const getMetrics = (params: MetricsQueryParams = {}) => request<InventoryMetrics>(`${BASE}/metrics${query(params)}`)

/** #7152 — stock, use in the range and value by material number (a type code, case folded). */
export const getMaterialNumberStats = (params: MaterialNumberQueryParams = {}) =>
  request<MaterialNumberStats>(`${BASE}/metrics/material-numbers${query(params)}`)

/** #7152 — what a price, tax, shipping and net weight come to per kg, in the shop's currency; writes nothing. */
export const calculateCostPerKg = (params: CostQueryParams) => request<CostCalculation>(`${BASE}/cost-per-kg${query(params)}`)

/** Every spool with the tray it is in, and each registry printer's trays (Task 9). */
export const getInventory = (options: { includeArchived?: boolean } = {}) =>
  request<FilamentInventoryView>(`${BASE}/inventory${query({ include_archived: options.includeArchived || undefined })}`)

// -- location sensors (#6268) -------------------------------------------------------------

export const listSensors = (locationId?: string) => request<Sensor[]>(`${BASE}/sensors${query({ location_id: locationId })}`)

/** A Home Assistant sensor; the AMS ones are made by ScadBuddy and cannot be added by hand. */
export const createSensor = (body: SensorIn) => request<Sensor>(`${BASE}/sensors`, json('POST', body))

/** Only the fields sent change; the source, kind and entity stay as made. */
export const patchSensor = (id: string, body: SensorPatch) => request<Sensor>(`${BASE}/sensors/${seg(id)}`, json('PATCH', body))

/** Takes the sensor off the lists; its readings are kept. */
export const archiveSensor = (id: string) => request<void>(`${BASE}/sensors/${seg(id)}/archive`, { method: 'POST' })

/** The newest `limit` readings since `since`, oldest first. */
export const listSensorReadings = (id: string, options: { since?: string; limit?: number } = {}) =>
  request<SensorReading[]>(`${BASE}/sensors/${seg(id)}/readings${query({ since: options.since, limit: options.limit })}`)

/** The Home Assistant entities Bambuddy can read (409 when no Bambuddy is set up). */
export const listHaEntities = (search?: string) => request<HaEntity[]>(`${BASE}/sensors/entities${query({ search: search || undefined })}`)
