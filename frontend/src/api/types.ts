/**
 * Wire types for the ScadBuddy API.
 *
 * Every one is an alias into `schema.d.ts`, which is generated from
 * `backend/openapi.json` by `pnpm gen:api`. Nothing here is hand-written against the
 * spec any more: the previous version was, and it disagreed with the running backend
 * in a dozen places (`api_key_set` vs `has_api_key`, `job_id` vs `id`, a `{x,y,z}`
 * bounding box that is really `{min,max,size}`, a thumbnail PUT that is multipart).
 * `schema.d.ts` is not committed (#492): typecheck, test and build regenerate it
 * first, so after a backend change `tsc` points at whatever broke.
 */
import type { Origin, Owner, SessionStatus } from '../agent/chat/protocol'
import type { components } from './schema'
import type { SYSTEM_PROMPT_BASES, TOOL_SEARCH_MODES } from './sessionTurn'

type Schemas = components['schemas']

export type ParamValue = boolean | number | string

export type Param = Schemas['Parameter']
export type ParamType = Param['type']
export type ParamOption = Schemas['Option']
export type CustomizerSchema = Schemas['CustomizerSchema']
/** A revision's schema, with that revision's own `ui` declaration (#425). */
export type RevisionSchema = Schemas['RevisionSchema']

/** #204 — an SVG, PNG, STL, 3MF or OBJ uploaded for a `// file` parameter; its `id` is the value. */
export type Asset = Schemas['AssetMeta']
/** #296 — how much the upload store holds, against its caps (0 is no limit). */
export type AssetUsage = Schemas['AssetUsage']
export type StoreUsage = Schemas['StoreUsage']
export type GitRemoteStatus = Schemas['GitRemoteStatus']
export type AuthSessionView = Schemas['AuthSessionView']
export type AuthSessionInfo = Schemas['AuthSessionInfo']
export type LoginConfig = Schemas['LoginConfig']
export type LoginConfigView = Schemas['LoginConfigView']
export type LoginConfigUpdate = Schemas['LoginConfigUpdate']
export type ServiceCredentialView = Schemas['ServiceCredentialView']
export type ServiceCaller = ServiceCredentialView['caller']
export type CredentialProof = ServiceCredentialView['proof']
export type ServiceCallerView = Schemas['ServiceCallerView']
/** The callers that read a sealed credential, the only ones "Rotate now" takes. */
export type LegacyCaller = Schemas['RotateRequest']['caller']
export type AccessTokenView = Schemas['AccessTokenView']
export type AccessTokenCreate = Schemas['AccessTokenCreate']
export type AccessTokenCreated = Schemas['AccessTokenCreated']
export type AccessTokenScope = AccessTokenView['scope']
export type LoginDiscoveryReport = Schemas['LoginDiscoveryReport']
export type LogoutResult = Schemas['LogoutResult']
export type RevokedSessions = Schemas['RevokedSessions']
export type RepositoryLag = Schemas['RepositoryLag']

export type ModelSummary = Schemas['ModelRecord']
/** #5475 — an image stored in a template's `images/` folder for its README. */
export type ReadmeImage = Schemas['ReadmeImage']
/** #2290 — the Models page's filter counts. */
export type ModelFacets = Schemas['ModelFacets']
/** #274 — one image or video of a template, in its order; the first is the cover. */
export type MediaView = Schemas['MediaView']
export type SourceCheck = Schemas['SourceCheck']
/** #1290 — one `.scad` file of a model's directory, `model.scad` (`main`) first. */
export type SourceFile = Schemas['SourceFile']
export type Diagnostic = Schemas['Diagnostic']
export type PinLibraryFix = Schemas['PinLibraryFix']

export type PastedSource = Schemas['PastedSource']

/** #156 — the body of `POST /models/{id}/duplicate`, and what a duplicate records. */
export type DuplicateRequest = Schemas['DuplicateRequest']
export type Upstream = Schemas['Upstream']

/** #157 — where a duplicate stands against its upstream, and the merge it would make. */
export type UpstreamState = Schemas['UpstreamStatus']['state']
export type UpstreamStatus = Schemas['UpstreamStatus']
export type MergePreview = Schemas['MergePreview']
export type UpstreamMerge = Schemas['UpstreamMerge']

/** #153 — a model fetched from a URL rather than uploaded or pasted. */
export type UrlImport = Schemas['UrlImport']

/** #90 — one entry of a model's git history, and a patch between two of them. */
export type ModelVersion = Schemas['ModelVersion']
export type VersionFile = Schemas['VersionFile']
export type VersionDiff = Schemas['VersionDiff']

export type Job = Schemas['JobStatus']
/** #1899 — a print's own support structures, over the template's `print_settings`. */
export type SupportsChoice = Schemas['SupportsChoice']
/** #3628 — a print's own prime tower, over the template's `print_settings`. */
export type PrimeTowerChoice = Schemas['PrimeTowerChoice']
export type JobState = Job['status']
export type BoundingBox = Schemas['BoundingBox']
export type PartInfo = Schemas['PartInfo']
export type RenderAccepted = Schemas['RenderAccepted']
/** #2340 — a command still accepting, answered 202 for the client to follow (spec 2026-10-13). */
export type CommandAccepting = Schemas['CommandAccepting']

export type Output = Schemas['OutputDetail']
/** #4777 — the filters of `GET /outputs`, every model's saved outputs. */
export interface RecentOutputsQuery {
  /** Saved at or after this ISO time. */
  from?: string
  /** Saved before this ISO time. */
  to?: string
  slug?: string[]
  /** A model's catalogue tag. */
  tag?: string
  /** Text in the output's name or its parameters that differ from the defaults. */
  q?: string
  /** `yes`: only outputs an order item names; `no`: only the others. */
  ordered?: 'yes' | 'no'
  /** #6371: also the outputs the storefront's slice run saved; left out by default. */
  include_storefront?: boolean
}
/**
 * #4777 — one Bambuddy archive (a past print, ScadBuddy's or not) and how it went, and
 * (#4698) `scadbuddy_print`: whether a print link names it.
 */
export type ArchiveOutcome = Schemas['FarmArchive']
/** #4777 — the filters `GET /farm/archives` takes; status and name are the browser's. */
export interface FarmArchivesQuery {
  /** First day, inclusive (`YYYY-MM-DD`). */
  date_from?: string
  /** Last day, inclusive (`YYYY-MM-DD`). */
  date_to?: string
  printer_id?: number
  project_id?: number
}
/** #4777 — `POST /orders/{id}/items/{item}/quotes/archive`. */
export type ArchiveQuoteRequest = Defaulted<Schemas['ArchiveQuoteRequest'], 'units'>
export type ArrangeRequest = Schemas['ArrangeRequest']
/** #3637 — one object of an arrange, maybe in other colours. */
export type ArrangeObject = Schemas['ArrangeObject']
/** #2146 — open a library file or an output as an editable mesh model. */
export type MeshModelCreate = Schemas['MeshModelCreate']
export type ManifestObject = Schemas['ManifestObject']
/** #902 — the re-render queued to give an output saved before Arrange its objects. */
export type BackfillState = Schemas['BackfillState']
/** #902 — Arrange's 409 naming every output that needs a re-render first. */
export type NeedsBackfillProblem = Schemas['NeedsBackfillProblem']
export type BomEntry = Schemas['BomEntry']
export type MigrateResult = Schemas['MigrateResult']
export type LibraryCopy = Schemas['LibraryCopy']
export type EditTarget = Schemas['EditTarget']

/** Named parameter sets per template: shipped with it (`template`) or saved (`mine`). */
export type ParamPreset = Schemas['ParamPreset']
export type ParamPresetCreate = Schemas['ParamPresetCreate']
export type ParamPresetUpdate = Schemas['ParamPresetUpdate']
export type ParamPresetDuplicate = Schemas['ParamPresetDuplicate']

export type FontFamily = Schemas['FontFamily']
/** #2358 — the characters of a text a font has no glyph for (`GET /fonts/glyphs`). */
export type GlyphCoverage = Schemas['GlyphCoverage']
export type FontCatalogue = Schemas['FontCatalogueView']
export type CatalogueFont = Schemas['CatalogueEntry']
export type FontVariant = Schemas['FontVariant']
export type InstalledFamily = Schemas['InstalledFamily']

/** #93 — third-party OpenSCAD libraries: the curated catalogue, and each model's own pins. */
export type CatalogueLibrary = Schemas['CatalogueLibrary']
export type DependencyReport = Schemas['DependencyReport']
export type IncludeTarget = Schemas['IncludeTarget']
export type ModelLibrary = Schemas['ModelLibrary']
/** #217 — a `libraries` entry in model.json that is not a pin, and why. */
export type InvalidLibraryEntry = Schemas['InvalidLibraryEntry']
export type LibraryPinRequest = Schemas['LibraryPinRequest']
/** #169 — the upgrade flow: who pins a library, a candidate ref's check, and a re-pin. */
export type LibraryUser = Schemas['LibraryUser']
export type LibraryCheck = Schemas['LibraryCheck']
export type LibraryCheckRequest = Schemas['LibraryCheckRequest']
export type LibraryRepinRequest = Schemas['LibraryRepinRequest']
export type InstalledLibrary = Schemas['InstalledLibrary']
export type ModelPatch = Schemas['ModelPatch']

export type Settings = Schemas['SettingsView']
export type SettingsUpdate = Schemas['SettingsPatch']
export type ConnectionTest = Schemas['ConnectionTest']
/** #322 — one Bambuddy scope's result in the connection test. */
export type ScopeCheck = Schemas['ScopeCheck']
/** #322 — where an env-seeded setting's value comes from. */
export type SettingSource = NonNullable<Settings['sources']>[string]
export type BootstrapValue = Schemas['BootstrapValue']
export type RememberedChoices = Schemas['RememberedChoices']
export type BambuddyStatus = Schemas['BambuddyStatus']
export type MakerWorldStatus = Schemas['MakerWorldStatus']
export type MakerWorldResolved = Schemas['MakerWorldResolved']
export type MakerWorldImportRequest = Schemas['MakerWorldImportRequest']
export type MakerWorldImported = Schemas['MakerWorldImported']
export type BambuddyTargets = Schemas['BambuddyTargets']
export type BambuddyFolder = Schemas['Folder']
export type BambuddyPrinter = Schemas['Printer']
export type PresetRef = Schemas['PresetRef']
export type SidebarLink = Schemas['SidebarLink']

/** Task 9 R5 — a filament preset a nozzle size takes, for Advanced mode's per-slot override. */
export type FilamentPresetOption = Schemas['FilamentPresetOption']

export type PrintRunRequest = Schemas['PrintRunRequest']
/**
 * #3823 — a run request that also names the registry printer (`printer`, plan 2026-10-16
 * Task 8). Until the backend reads it, `printer_id` (the Bambuddy printer the row links)
 * is what it acts on, and it ignores `printer`: the request model takes no extra keys as
 * errors (`print_run.py` `PrintRunRequest`, pydantic's default `extra='ignore'`).
 */
export type RegistryRunRequest = PrintRunRequest & { printer?: string }
export type PrintRunResult = Schemas['PrintRunResult']
/**
 * #5571, #5627, #2998 — a print's slicer settings for the parts of one filament slot: any
 * Bambu Studio key. Open as the API's `PartSettings` is, with an unset key `null`: the
 * schema's named keys take `null` and its other keys do not, so the dialog keeps one type
 * for all, cast where a request is sent.
 */
export type PartSettings = Record<string, Schemas['PartSettings'][string] | null | undefined>
/** #5627 — the settings per slot, keyed by the slot (from 1) as a string. */
export type PartSettingsMap = Record<string, PartSettings>
/**
 * #2998 — any Bambu Studio process settings for a print, `{key: value}`: every key is
 * accepted, and the slicer judges it (`backend/scadbuddy/bambuddy/process_overrides.py`).
 */
export type ProcessOverrides = NonNullable<PrintRunRequest['process_overrides']>
/**
 * #9179 — any Bambu Studio filament settings for a print, per filament slot (from 1, as a
 * string): `{slot: {key: value}}`, written into that slot's filament file.
 */
export type FilamentSettings = NonNullable<PrintRunRequest['filament_settings']>
/** #2998 — every value of the process preset a print's choices resolve to. */
export type ProcessValues = Schemas['ProcessValues']
/** #755, #760 — what the run would refuse for the dialog's choices, before Print. */
export type PrintCheck = Schemas['PrintCheck']
/** #9992 — one slot's ScadBuddy filament preset and the process values a slice takes from it. */
export type SlotProcessValues = Schemas['SlotProcessValues']
/** #11654 — the slicer settings a library file's author changed: what the print takes, and what it leaves out. */
export type FileSettings = Schemas['FileSettings']
export type FileSettingsLeftOut = Schemas['LeftOut']
/** #6758 — the prime tower judged before the slice, with its fix as process overrides. */
export type TowerCheck = Schemas['TowerCheck']
export type TowerConflict = Schemas['TowerConflict']
export type PrintRun = Schemas['PrintRun']
/** #1053 — a Bambuddy write as an operation: `GET /operations/{id}` reads it. */
export type Operation = Schemas['Operation']

// Flows (#1057, backend `api/flows.py`): a flow's runs and what they wait on.
export type FlowRun = Schemas['Run']
export type FlowRunView = Schemas['RunView']
export type FlowRunStatus = FlowRunView['status']
export type FlowPending = Schemas['PendingEntry']
export type FlowAnswerBy = Schemas['AnswerBy']
/** #7364 — a flow prompt's question as the run page lists it, and the whole task (`GET /tasks/{id}`), with what admitted an agent's answer (#7471). */
export type TaskQuestion = Schemas['TaskQuestion']
export type Task = Schemas['TaskView']
/** One thing wrong with an answer (a 422's `problems`): a property, an item of one (`tags/0`), or '' for the whole. */
export interface AnswerProblem {
  field: string
  message: string
}
/** #2482 — a parent's narrowing beside the call it narrows. */
export type FlowProposal = Schemas['ProposalView']
export type FlowStep = Schemas['FlowStep']
export type FlowDecided = Schemas['Decided']
/** #2350 — a registered flow version, with and without its script. */
export type FlowDefinition = Schemas['Definition']
export type FlowSummary = Schemas['DefinitionSummary']
/** #2503 — one version of a flow's git history. */
export type FlowVersion = Schemas['FlowVersion']
/** #3186 — a flow's display name and description (`flow.json`), and the change of them. */
export type FlowDetails = Schemas['FlowDetails']
export type FlowDetailsUpdate = Schemas['DetailsUpdate']
/** #3186 — what a save is called in the flow's history: its commit message and body. */
export type FlowCommitMessage = Schemas['CommitMessage']
/** #2485 — whether a flow is archived or deleted, and by whom. */
export type FlowState = Schemas['FlowState']
/** #2487 — the editor's Save body, its check, and what it completes. */
export type FlowRegister = Schemas['DefinitionCreate']
export type FlowScriptCheck = Schemas['ScriptCheckResult']
/** A problem with a script or (#2483, `file` inputs.json) its inputs schema; `file` is flow.py when left out. */
export type FlowScriptProblem = Omit<Schemas['ScriptProblem'], 'file'> & Partial<Pick<Schemas['ScriptProblem'], 'file'>>
export type FlowHostInterface = Schemas['HostInterface']
export type FlowRunStarted = Schemas['RunAnswer']
/** #2483 — a run's options: its typed inputs (and its grant, #2481). */
export type FlowRunOptions = Schemas['RunCreate']
export type FlowResetPoints = Schemas['ResetPoints']
export type FlowResetPreview = Schemas['ResetPreview']
export type FlowReset = Schemas['Reset']
/** #2481 — a run's grant: what its outward calls may do without asking, and what it let through. */
export type FlowGrantSpec = Schemas['GrantSpec']
export type FlowGrantRule = Schemas['GrantRule']
export type FlowGrantArg = Schemas['ArgBound']
export type FlowGrantView = Schemas['GrantView']
export type FlowGrantUse = Schemas['GrantUseView']
/** #2484 — a flow trigger: a schedule or an event that starts runs of a pinned version. */
export type FlowTrigger = Schemas['TriggerView']
/** #6399 — the run and trigger grants that wait for a person's decision. */
export type FlowGrantRequests = Schemas['GrantRequests']
export type FlowRunGrantRequest = Schemas['RunGrantRequest']
export type FlowTriggerCreate = Schemas['TriggerCreate']
export type FlowTriggerUpdate = Schemas['TriggerUpdate']
export type FlowTriggerSchedule = Schemas['ScheduleTiming']
export type FlowTriggerEvent = Schemas['EventTiming']
export type FlowTriggerFire = Schemas['Fire']
export type FlowStandingGrant = Schemas['StandingGrantView']
export type FlowRunTrigger = Schemas['RunTrigger']
/** A route's 202: the operation to follow, `repeated` when an earlier press started it. */
export type OperationAccepted = Schemas['OperationAccepted']
/** #10194: a finished export for a printer: where its file is read and what it is saved as. */
export type PrinterExport = Schemas['PrinterExport']
/** #6949 K1 — a stock change still running after the route's wait (its 202): it ends by itself. */
export type WorkflowAccepted = Schemas['WorkflowAccepted']

/** spec 2026-09-27 — the spool-first print dialog's own choices. */
export type ChoicesView = Schemas['ChoicesView']
export type PrintChoices = Schemas['PrintChoices']
/** #717 — filament profiles: cited process changes suggested for a spool. */
export type FilamentProfile = Schemas['FilamentProfile']
export type ProfilePreview = Schemas['ProfilePreview']
export type NozzleChoice = Schemas['NozzleChoice']
export type InstalledNozzle = Schemas['InstalledNozzle']
export type TierOption = Schemas['TierOption']
/** #9991 — one of ScadBuddy's own process presets, chosen by its `sb-<id>` ref. */
export type OwnProcessOption = Schemas['OwnProcessOption']
export type PrintOptions = Schemas['PrintOptions']
export type PrintOptionsView = Schemas['PrintOptionsView']
export type PrintOptionsState = Schemas['PrintOptionsState']
export type PrintOptionsUpdate = Schemas['PrintOptionsUpdate']
/** Where an override is remembered. `request` is not one — it is not remembered. */
export type OptionScope = PrintOptionsUpdate['scope']

/** #87 — the filament picker's wire types. */
export type FilamentOptions = Schemas['FilamentOptions']
export type SpoolOption = Schemas['SpoolOption']
export type SlotNeed = Schemas['SlotNeed']
export type SlotChoice = Schemas['SlotChoice']
export type FilamentPlan = Schemas['FilamentPlan']
export type FilamentWarning = Schemas['FilamentWarning']
export type LoadedAt = Schemas['LoadedAt']
/** #78 — a printer's mounted nozzle, and what the picker remembers per model. */
export type NozzleInfo = Schemas['NozzleInfo']
export type ModelPrintChoices = Schemas['ModelPrintChoices']
/** #83 — the plate remembered per printer, and an output's plates. */
export type PrinterBedType = Schemas['PrinterBedType']
/** #836 — the rack nozzle ScadBuddy would pick, its candidates, and what a run sent. */
export type RackPickView = Schemas['RackPickView']
export type RackOption = Schemas['RackOption']
/** #6872 — a rack-side slot whose spool Glow could not be checked on, named. */
export type RackUncheckedSlot = Schemas['RackUncheckedSlot']
export type NozzlePlan = Schemas['NozzlePlan']
export type PlannedSlot = Schemas['PlannedSlot']
export type UnknownTray = Schemas['UnknownTray']
export type PreviewStarted = Schemas['PreviewStarted']
export type SlicePreview = Schemas['SlicePreview']
/** #2671 — what a sliced library file was sliced for, read from the file itself. */
export type SlicedProfile = Schemas['SlicedProfile']
/** #2672 — a batch print, kept in Postgres so a reload resumes it. */
export type PrintBatch = Schemas['PrintBatch']
export type BatchItem = Schemas['BatchItem']
export type BatchChoice = Schemas['BatchChoice']
export type BatchSummary = Schemas['BatchSummary']
export type BatchOutcome = Schemas['BatchOutcome']
export type NewBatchFile = Schemas['NewBatchFile']
export type TrayAssigned = Schemas['TrayAssigned']
/** #3818, #6262 — the native manual link's body: the SB spool (`spool_id`). */
export type TraySpoolLink = Schemas['TraySpoolLink']
/** #6261 — a ScadBuddy spool (`GET /filament/spools/{id}`). */
export type FilamentSpool = Schemas['Spool']
export type RackSentPick = Schemas['RackSentPick']
export type RackAlgorithm = NonNullable<Schemas['ChoicesView']['rack_algorithm']>
export type PrinterRackAlgorithm = Schemas['PrinterRackAlgorithm']
/** #1298, #2170 — each hotend on a printer's rack: its use, what it has loaded, and its serial (the one route that carries one, spec 2026-10-01 §7 amendment). */
export type PrinterRackUsage = Schemas['PrinterRackUsage']
export type RackHotendUsage = Schemas['RackHotendUsage']
export type RackSpoolUse = Schemas['RackSpoolUse']
/** #907, #1862 — Bambu's print sequence, a per-print process override. */
export type PrintSequence = NonNullable<Schemas['PrintRunRequest']['print_sequence']>
export type OutputPlate = Schemas['OutputPlate']

/** #313 — the Library page's listing, and one row of it. */
export type LibraryListing = Schemas['LibraryListing']
/** #2349 — one library file's name by id (`GET /print/library/names`). */
export type LibraryFileName = Schemas['LibraryFileName']
export type LibraryEntry = Schemas['LibraryEntry']
export type LibraryFileEntry = Schemas['LibraryFileEntry']
export type Association = Schemas['Association']
export type AssociationRelation = Association['relation']
export type AssociationRequest = Schemas['AssociationRequest']
export type Associations = Schemas['Associations']
export type LibraryFolderView = Schemas['LibraryFolderView']
export type LibrarySearch = Schemas['LibrarySearch']
export type LibrarySearchHit = Schemas['LibrarySearchHit']
export type LibraryDeleteResult = Schemas['LibraryDeleteResult']
export type LibraryRestoreResult = Schemas['LibraryRestoreResult']
export type LibraryMoveResult = Schemas['LibraryMoveResult']
export type LibraryCopyResult = Schemas['LibraryCopyResult']
/** #5355 — a copy between Bambuddy's library and ScadBuddy's own: its request, start and status. */
export type LibraryCopyRequest = Schemas['LibraryCopyRequest']
export type LibraryCopyStarted = Schemas['LibraryCopyStarted']
export type LibraryCopySummary = Schemas['LibraryCopySummary']
export type LibraryCopyStatus = Schemas['LibraryCopyStatus']
export type LibraryCopyFileResult = Schemas['LibraryCopyFileResult']
export type LibraryRenameResult = Schemas['LibraryRenameResult']
/** #4703 — the file a library upload filed. */
export type LibraryEntryUpdated = Schemas['LibraryEntryUpdated']
export type LibraryFolder = Schemas['LibraryFolder']
export type LibraryFolderCreate = Schemas['LibraryFolderCreate']
export type LibraryFolderDeleteResult = Schemas['LibraryFolderDeleteResult']
export type LibraryFolderUpdate = Schemas['LibraryFolderUpdate']
/** #1863 — the objects Arrange reads from a library file ScadBuddy did not make. */
export type LibraryFileObjects = Schemas['LibraryFileObjects']
export type LibraryFileObject = Schemas['LibraryFileObject']

/** #6262 Task 9 — ScadBuddy's spools and the registry printers' trays (`GET /filament/inventory`). */
export type FilamentInventoryView = Schemas['FilamentInventoryView']
export type FilamentInventorySpool = Schemas['FilamentInventorySpool']
/** The registry printer and AMS tray an SB spool is in. */
export type TrayPlace = Schemas['TrayPlace']

/**
 * #89 — run tracking.
 *
 * `PrintRoute` and `PrintStage` are named aliases onto the generated members rather
 * than string literals of their own: the backend's vocabulary is the contract, and a
 * hand-kept copy would drift the moment it gains a state.
 */
export type PrintProgress = Schemas['PrintProgress']
/** #4942, #4939 — a native run's prints still to start, and its controls. */
export type LanRunControl = Schemas['LanRunControl']
export type AwaitedSpool = Schemas['AwaitedSpool']
export type WaitingPrint = Schemas['WaitingPrint']
/** #977 — what each printer is doing now, whoever started it. */
export type PrintersNow = Schemas['PrintersNow']
/** #2351 — Bambuddy's print queue and the farm's totals, read through `/farm`. Each item
 * carries `scadbuddy` when ScadBuddy queued it and it is pending or printing (#3741,
 * #5833). */
export type QueueItem = Schemas['FarmQueueItem']
/** #3741 — a queue item or printer job ScadBuddy queued or started. */
export type ScadBuddyJob = Schemas['ScadBuddyJob']
export type ArchiveStats = Schemas['ArchiveStats']
export type PrinterNow = Schemas['PrinterNow']
export type PrinterCamera = Schemas['PrinterCamera']
export type CameraFeed = Schemas['CameraFeed']
/** #3823 — the printer registry: one row per physical printer, keyed by serial. */
export type PrinterRow = Schemas['PrinterRow']
export type PrinterCreate = Schemas['PrinterCreate']
export type PrinterPatch = Schemas['PrinterPatch']
export type PrintPath = PrinterRow['preferred_path']
/** #3823 — a registry printer no run reaches natively, and the server's reasons why. */
export type LanBlock = Schemas['LanBlock']
export type VirtualTarget = Schemas['VirtualTarget']
export type HandedOver = Schemas['HandedOver']
export type DiscoveredPrinter = Schemas['DiscoveredPrinter']
/** #4439, #4747 — the Bambuddy printer sync's summary, and what Bambuddy reports per row. */
export type PrinterSyncResult = Schemas['PrinterSyncResult']
export type PrinterSyncEntry = Schemas['SyncEntry']
export type BambuddyView = Schemas['BambuddyView']
/** #4747 — Bambuddy's virtual printers, managed from Settings > Printers. */
export type VirtualPrinter = Schemas['VirtualPrinterView']
/** A write's answer: Bambuddy's model, without the registry's `target` and `printer_id`. */
export type BambuddyVirtualPrinter = Schemas['VirtualPrinter']
export type VirtualPrinters = Schemas['VirtualPrintersView']
export type VirtualPrinterCreate = Schemas['VirtualPrinterCreate']
export type VirtualPrinterUpdate = Schemas['VirtualPrinterUpdate']
export type VirtualPrinterDiagnostic = Schemas['VirtualPrinterDiagnostic']
/** #7276 P27 — a printer command still running when its route stopped waiting: follow `workflow_id`. */
export type LanCommandPending = Schemas['LanCommandPending']
/** #7154, #7276 — a printer's K-profiles (pressure advance), over ScadBuddy's LAN link. */
export type KProfile = Schemas['KProfile']
export type KProfileTable = Schemas['KProfileTable']
export type KProfileNotes = Schemas['KProfileNotes']
export type KProfileWriteResult = Schemas['KProfileWriteResult']
export type KProfileSet = Schemas['KProfileSet']
export type KProfileRemove = Schemas['KProfileRemove']
/** #7153, #7276: a printer's AMS slots over ScadBuddy's LAN link. */
export type AmsView = Schemas['AmsView']
export type AmsUnitView = Schemas['AmsUnitView']
export type NozzleView = Schemas['NozzleView']
/** #9252: a printer's sensors on its AMS view: a heater, a raw report value, the track switch. */
export type Heater = Schemas['Heater']
export type Reading = Schemas['Reading']
export type TrackSwitchView = Schemas['TrackSwitchView']
/** The presets that fit an AMS slot (`GET /printers/{id}/trays/{ams}/{tray}/preset-choices`). */
export type SlotPresetChoice = Schemas['SlotPresetChoice']
export type SlotPresetChoices = Schemas['SlotPresetChoices']
export type SlotView = Schemas['SlotView']
export type SlotConfigureBody = Schemas['SlotConfigureBody']
export type SlotConfigured = Schemas['SlotConfigured']
export type SlotCommandSent = Schemas['SlotCommandSent']
export type SlotPresetBody = Schemas['SlotPresetBody']
export type SavedSlotPreset = Schemas['SavedSlotPreset']
export type AmsLabelSaved = Schemas['AmsLabelSaved']
/** The LAN link as typed: the access code goes once and never comes back. */
export type LanLink = Schemas['LanLink']
/** #308 — ScadBuddy's print history: one linked Bambuddy archive per print. */
export type PrintSummary = Schemas['PrintSummary']
export type PrintPage = Schemas['PrintPage']
/** Orders (#4249, spec 2026-10-18 §3): customers, orders and their line items. Money is
 * integer minor units (`*_minor`) in the order's `currency`. */
/** A body whose fields `K` the backend defaults, so a caller may leave them out (the
 * generated type lists a defaulted field as required, as `FlowScriptProblem` notes). */
type Defaulted<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>
export type Customer = Schemas['Customer']
export type CustomerContact = Schemas['Contact']
export type CustomerAddress = Schemas['Address']
export type CustomerCreate = Defaulted<Schemas['CustomerCreate'], 'company' | 'notes' | 'tags' | 'contacts' | 'addresses'>
export type CustomerPatch = Partial<Schemas['CustomerPatch']>
export type Order = Schemas['Order']
export type OrderStatus = Order['status']
export type OrderDetail = Schemas['OrderDetail']
/** #6133 — a storefront customer's file or link on a request item, as the back office reads it. */
export type OrderItemSource = Schemas['OrderItemSource']
/** #6133 — the colours an own-model request asked for. */
export type ModelRequestColours = Schemas['ModelRequestColours']
/** #6133 — a thing to buy for the customer (`GET /orders/{id}/purchases`). */
export type PurchaseSource = Schemas['PurchaseSource']
export type PurchaseRecordInput = Defaulted<Schemas['PurchaseRecordInput'], 'cost_kind' | 'note'>
export type PurchaseUpdateInput = Partial<Schemas['PurchaseUpdateInput']>
export type SourceDownload = Schemas['SourceDownload']
export type OrderItem = Schemas['OrderItem']
export type OrderItemStatus = OrderItem['status']
/** An item with its quotes and fulfilment attempts, as `GET /orders/{id}` lists them. */
export type OrderItemDetail = Schemas['ItemDetail']
export type OrderTotals = Schemas['OrderTotals']
export type OrderPage = Schemas['OrderPage']
/** A row of `GET /orders`: the order and its margin (job cost spec §6.2, #5327). */
export type OrderRow = Schemas['OrderRow']
export type MarginState = NonNullable<OrderRow['margin_state']>
export type Quote = Schemas['Quote']
export type Fulfilment = Schemas['Fulfilment']
/** An attempt as `GET /orders/{id}` lists it: `stale` when it printed a design older than the
 * accepted quote's, so its accept is refused (#5592, `lifecycle.py` `stale_attempt`). */
export type ItemAttempt = Schemas['ItemAttempt']
/** Storefront phase 1 (#5280, spec 2026-11-02 §4): one design of an item, and how it is approved. */
export type Revision = Schemas['Revision']
export type RevisionAnswer = Revision['answer']
export type Approval = OrderItem['approval']
export type RevisionCreate = Defaulted<Schemas['RevisionCreate'], 'note'>
export type RevisionAnswerInput = Defaulted<Schemas['RevisionAnswerInput'], 'note'>
/** #5283 — the shop's "Accept for the customer" on a storefront order. */
export type AcceptForCustomerInput = Schemas['AcceptForCustomerBody']
export type AttemptArchives = Schemas['AttemptArchives']
export type ArchiveOffer = Schemas['ArchiveOffer']
export type ArchiveCopy = Schemas['ArchiveCopy']
export type OrderProject = Schemas['OrderProject']
/** #4251 — any file on an order or a line item (spec 2026-10-18 §6.2). */
export type OrderAttachment = Schemas['Attachment']
export type OrderAttachmentRole = OrderAttachment['role']
export type OrderAttachmentPatch = Partial<Schemas['AttachmentPatch']>
export type Shipment = Schemas['Shipment']
export type Payment = Schemas['Payment']
export type OrderCharge = Schemas['Charge']
export type OrderEvent = Schemas['OrderEvent']
// #4251 §6.4 — `GET /orders/{id}/costs`.
export type OrderCosts = Schemas['OrderCosts']
export type ItemCost = Schemas['ItemCost']
export type AttemptCost = Schemas['AttemptCost']
// #5326 — job cost: the time and the other costs a job took.
export type TimeEntry = Schemas['TimeEntry']
export type CostEntry = Schemas['CostEntry']
export type TimeEntryCreate = Defaulted<Schemas['TimeEntryInput'], 'note' | 'order_item_id' | 'started_at' | 'source'>
export type CostEntryCreate = Defaulted<Schemas['CostEntryInput'], 'note' | 'order_item_id' | 'source'>
export type AddressSnapshot = Schemas['AddressSnapshot']
export type OrderCreate = Defaulted<Schemas['OrderCreate'], 'notes' | 'due_at'>
export type OrderPatch = Partial<Schemas['OrderPatch']>
export type OrderItemCreate = Defaulted<
  Schemas['ItemCreate'],
  'notes' | 'title' | 'slug' | 'commit' | 'inputs' | 'output_id' | 'kind' | 'sku' | 'unit_price_minor' | 'requires_printing'
>
export type OrderItemPatch = Partial<Schemas['ItemPatch']>
export type ManualQuoteInput = Defaulted<Schemas['ManualQuoteInput'], 'label'>
export type FulfilmentInput = Defaulted<Schemas['FulfilmentInput'], 'notes' | 'failure_reason' | 'started_at' | 'finished_at'>
/** #4955 — one line of a bulk fulfil: how many of the item were made. */
export type FulfilLine = Schemas['FulfilLine']
export type ShipmentInput = Partial<Schemas['ShipmentInput']>
/** `PATCH …/shipments/{shipment}`: only what is sent changes. */
export type ShipmentEdit = Schemas['ShipmentEdit']
/** #4957 — the payments seam: providers, and requests for money. `provider` left out
 * takes the default provider; null collects by hand. */
export type PaymentRequestView = Schemas['PaymentRequestView']
export type ProviderStatus = Schemas['ProviderStatus']
/** #8676: the webhook URL ScadBuddy expects, and the one the provider holds. */
export type WebhookCheck = Schemas['WebhookCheck']
/** #8685 — a provider's own details of one payment, and the payloads behind it. */
export type PaymentDetails = Schemas['PaymentDetails']
export type ProviderPayload = Schemas['ProviderPayload']
export type ProviderConnect = Schemas['ProviderConnect']
/** #4961 — the shop's bank account linked through Plaid, beside the providers. */
export type BankStatus = Schemas['BankStatus']
export type MailPasswordStatus = Schemas['MailPasswordStatus']
export type MailStatusView = Schemas['MailStatusView']
export type BankKeys = Schemas['BankKeys']
export type BankLinkCreate = Schemas['BankLinkCreate']
export type BankUnlinked = Schemas['BankUnlinked']
/** A deposit of the linked account suggested for an order; it records nothing by itself. */
export type DepositSuggestion = Schemas['DepositSuggestion']
/** #5660 — a message to an order's customer, sent (or tried) through the bound messaging plugin. */
export type OrderMessage = Schemas['OrderMessage']
/** #5283 — the state of an order's newest customer link; never its token. */
export type CustomerLinkState = Schemas['LinkState']
/** #5283 — one of an order's customer mail rows (the outbox); never its body, link or token. */
export type OrderMail = Schemas['OrderMail']
/** #5660 — the messaging plugin tool bound to customer messages (`orders_customer_messaging`). */
export type MessagingBinding = Schemas['MessagingBinding']
export type PaymentRequestCreate = Partial<Omit<Schemas['PaymentRequestCreate'], 'provider'>> & { provider?: string | null }
export type PaymentCreate = Defaulted<Schemas['PaymentCreate'], 'notes' | 'method' | 'reference' | 'received_at'>
/** #5281 — the shop's money rules (Settings › Shop › Orders): a rule of the deposit policy, and a
 * way an order reaches its customer at a fixed price. */
export type DepositRule = Schemas['DepositRule']
export type ShippingOption = Schemas['ShippingOption']
/** #6153 — the shop slice profile: a printer and a filament type per material (#6574). */
export type StorefrontSliceProfile = Schemas['StorefrontSliceProfile']
export type ProfileOptions = Schemas['ProfileOptions']
export type ProfileType = Schemas['ProfileType']
/** Orders phase 2 (#4250, spec 2026-10-18 §5): the price book, the slice quote and the
 * rough estimate. Rates are decimal strings; `minor_exponent` is the minor unit's decimal
 * places, the backend's (ISO 4217) and never `Intl`'s. */
export type QuoteLine = Schemas['QuoteLine']
export type Filament = Schemas['Filament']
export type FilamentInput = Defaulted<Schemas['FilamentInput'], 'subtype' | 'brand' | 'colour_name' | 'density_g_cm3' | 'alpha'>
export type FilamentPatch = Partial<Schemas['FilamentPatch']>
/** #4625 (order operations spec 2026-11-07 §6) — a registry printer's machine rate: its
 * inputs (null with no profile) and the rate they give now, with each part of the sum. */
export type MachineRateView = Schemas['MachineRateView']
export type MachineRateBreakdown = Schemas['MachineRateBreakdown']
export type MaintenancePart = Schemas['MaintenancePart']
export type WearPartRate = Schemas['WearPartRate']
/** #5774 (spec 2026-11-17 §5): a printer's logged maintenance and replaced parts, each row's
 * actual over its window, and its print-hour counter. */
export type RowActuals = Schemas['RowActuals']
export type SkippedGap = Schemas['SkippedGap']
export type CounterView = Schemas['CounterView']
export type LanCount = Schemas['LanCount']
export type MachineRateEvent = Schemas['MachineRateEvent']
export type MachineRateEventCreate = Schemas['MachineRateEventCreate']
export type MachineRateEventPatch = Schemas['MachineRateEventPatch']
export type MachineRateEventPage = Schemas['MachineRateEventPage']
/** The inputs as sent: a field with a default may be left out. Decimals are strings. */
export type MachineRateInputs = {
  profile: Partial<Schemas['CostProfile']>
  wear_parts: Schemas['WearPart'][]
  maintenance: Defaulted<Schemas['MaintenanceCost'], 'minutes' | 'consumables'>[]
}
/** #5282 (spec 2026-11-02 §5.3) — a storefront listing, as the back office's Storefront page edits it. */
/** Every field is always sent: the ones the spec marks optional have defaults. */
export type StorefrontListing = Required<Schemas['Listing']>
export type StorefrontListingInput = Defaulted<
  Schemas['ListingInput'],
  'description' | 'params' | 'fixed' | 'colours' | 'media_ids' | 'materials'
>
/** #6710 §4.2 — what publish read from a file listing's library file. */
export type StorefrontFileSnapshot = Schemas['FileSnapshot']
/** #6237 — a listing's colour combinations and how far their renders are; a prepare's answer. */
export type ListingPrepareProgress = Schemas['PrepareProgress']
export type ListingPrepareStarted = Schemas['PrepareStarted']
export type ListingBound = Schemas['NumberBound'] | Schemas['ChoiceBound'] | Schemas['TextBound']
/** #6157 — one row of the back office's list, and a page of them. */
export type StorefrontListingRow = Schemas['ListingRow']
export type StorefrontListingPage = Schemas['ListingPage']
export type PricingPolicy = Schemas['PricingPolicy']
/** `PUT /orders/price-book`: the whole policy, and the estimate's factor when sent. */
export type PolicyUpdate = Defaulted<Schemas['PolicyUpdate'], 'rough_estimate_factor'>
export type PriceBook = Schemas['PriceBook']
export type SpoolImport = Schemas['SpoolImport']
export type DensityFill = Schemas['DensityFill']
export type DensityFillRow = Schemas['DensityFillRow']
export type SpoolImportRow = Schemas['SpoolImportRow']
/** `POST …/items/{item}/quote`: the print dialog's choices, and a price-book filament per
 * colour slot (`colours[].slot`, from 0); with `inputs` or `commit`, a new design first
 * (#4673). */
export type SliceQuoteRequest = Schemas['ItemSliceQuoteRequest']
/** #4719 — `POST …/items/{item}/print`: the print dialog's printer, spools and choices; the
 * item's copies, plates and request id are the server's. `part_settings` (#5627): the dialog
 * sends the quote's own, so the body matches the background slice's; the server refuses
 * others (`requote_needed`), and a body with none prints with the quote's. `process_overrides`
 * (#2998) the same. The rack choice (#9476) is the dialog's; the server does not compare it. The tower, supports and
 * sequence (#9476) are compared as `choices` is, and so are `accepted_fixes` (#9492): none sent applies the quote's. */
export type OrderItemPrintRequest = Pick<
  RegistryRunRequest,
  | 'printer'
  | 'printer_id'
  | 'filament_plan'
  | 'choices'
  | 'part_settings'
  | 'process_overrides'
  | 'filament_settings'
  | 'rack_position'
  | 'rack_algorithm'
  | 'prime_tower'
  | 'supports'
  | 'print_sequence'
  | 'accepted_fixes'
>
/** #9090 — what a settings re-quote's accept does to the item's price (setting
 * `order_requote_price`): `absorb` keeps the agreed price, `update_charge` charges the new. */
export type RequotePrice = NonNullable<Schemas['RequotePrintRequest']['price_policy']>
/** #9090 — `POST …/items/{item}/quotes/{quote}/print`: an item's print body, printed from a
 * settings re-quote that the print's run accepts first with `price_policy`. */
export type RequotePrintRequest = OrderItemPrintRequest & { price_policy?: RequotePrice }
export type OrderEstimate = Schemas['OrderEstimate']
/** #5328, job cost spec §6.3 — `GET /orders/history/unit-cost`: the quote warning's history. */
export type UnitCostHistory = Schemas['UnitCostHistory']
/** #5329, job cost spec §6.4 — `GET /orders/reports/profit`: the profit report by model. */
export type ProfitReport = Schemas['ProfitReport']
export type ProfitRow = Schemas['ProfitRow']
/** #5543, job cost spec §11 — an order item's parts and a model's parts rule. A part is an
 * inventory item of a kind tracked in lots (#7067, `pages/inventory/api.ts`). */
export type PartRule = Schemas['PartRule']
export type PartRuleLine = Schemas['PartRuleLine']
export type ItemPart = Schemas['ItemPart']
export type ItemPartRow = Schemas['ItemPartRow']
export type OrderParts = Schemas['OrderParts']
export type PartNeed = Schemas['PartNeed']

/** The API's `ActivityItem`: the backend's `ActivityRow` as answered (advanced fields only with `?advanced=1`). */
export type Activity = Schemas['ActivityItem']
export type ActivityPage = Schemas['ActivityPage']
export type ActivityFacets = Schemas['ActivityFacets']
export type ActivityDetail = Schemas['ActivityDetail']
export type PrintDetail = Schemas['PrintDetail']
/** #4698 — where an unlinked print's 3MF can be, and the models it may be a print of. */
export type PrintSources = Schemas['PrintSources']
export type LibraryFileSuggestion = Schemas['LibraryFileSuggestion']
export type FoundSource = Schemas['FoundSource']
export type SourceChoice = Schemas['SourceChoice']
export type PrintImportRequest = Schemas['ImportRequest']
/** What a print is imported onto: exactly one target. */
export type PrintTargetRequest = Schemas['ImportTarget']
export type ImportedPrint = Schemas['ImportedPrint']
/** #4699 — a print the print watcher took: linked to a model, in Unsorted imports, or dismissed. */
export type AutoImport = Schemas['AutoImport']
/** #6041 — a LAN-only printer's print the watcher recorded: its own id, apart from the archive ids. */
export type LanPrintRecord = Schemas['LanPrintRecord']
export type LanPrintSources = Schemas['LanPrintSources']
export type ModelSuggestion = Schemas['ModelSuggestion']
export type TimelapseFrames = Schemas['TimelapseFrames']
/** #311 — the print detail page's two writes. */
export type PrintAgain = Schemas['PrintAgain']
export type PrintAttachment = Schemas['PrintAttachment']
export type PrinterMedia = Schemas['PrinterMedia']
export type CopyProgress = Schemas['CopyProgress']
export type PrintRoute = PrintProgress['route']
export type PrintStage = PrintProgress['stage']

/**
 * #79 — projects. A project here is one of Bambuddy's plus the library folder that
 * belongs to it; ScadBuddy stores only which project a model's prints are filed under.
 */
export type ProjectView = Schemas['ProjectView']
export type ProjectChoices = Schemas['ProjectChoices']
/** #3651 — a library folder of no project, a destination of its own. */
export type FolderView = Schemas['FolderView']
/** #3651 — how the destination picker orders projects and folders. */
export type DestinationSort = Schemas['ProjectChoices']['sort']
/** #3651 — where some content is filed by default, and why. */
export type DefaultDestination = Schemas['DefaultDestination']
export type ProjectRequest = Schemas['ProjectRequest']
export type ProjectAttach = Schemas['ProjectAttach']
export type ProjectFile = Schemas['ProjectFile']
export type ModelProjects = Schemas['ModelProjects']
export type ModelProjectPut = Schemas['ModelProjectPut']
export type AttachResult = Schemas['AttachResult']

/** #81 — the build volume the preview draws and checks the model against. */
export type Plate = Schemas['PlateView']
export type PlateCatalogue = Schemas['PlateCatalogue']
export type PlateFit = Schemas['PlateFit']

/**
 * #284 — the print analyzers (#461, `backend/scadbuddy/api/analyzers.py`): a run over
 * the request the print dialog would send, and the report it answers with.
 */
export type AnalysisRun = Schemas['AnalysisRun']
export type AnalysisTarget = Schemas['AnalysisTarget']
/** #10216 — the background mesh check of one saved output's model file. */
export type RenderCheck = Schemas['RenderCheck']
export type RenderCheckView = Schemas['RenderCheckView']
export type RenderCheckDismissal = Schemas['RenderCheckDismissal']
export type AnalysisRequest = Schemas['AnalysisRequest']
export type AnalysisReport = Schemas['AnalysisReport']
export type AnalyzerDiagnostic = Schemas['AnalyzerDiagnostic']
export type AnalyzerSeverity = AnalyzerDiagnostic['severity']
export type AnalyzerSource = Schemas['Source']
export type DiagnosticLocation = Schemas['DiagnosticLocation']
/** #10195 — one place of a finding that has several (`DiagnosticLocation.places`). */
export type AnalyzerPlace = Schemas['MeshPlace']
/** #10230 — where an analysis's places are on its plate's preview mesh. */
export type MeshFrame = Schemas['MeshFrame']
export type ScopeRef = Schemas['ScopeRef']
/** A decision about a finding at a scope; `DecisionCreate` records an ignore or a suppression. */
export type AnalyzerDecision = Schemas['Decision']
export type DecisionCreate = Schemas['DecisionCreate']
/** A fix a finding offers: a diff against the print's base, line by line. */
export type AnalyzerFix = Schemas['Fix']
export type SettingChange = Schemas['SettingChange']
export type FixRequest = Schemas['FixRequest']
export type FixPreview = Schemas['FixPreview']
export type FixApply = Schemas['FixApply']

export type SendRequest = Schemas['SendRequest']
export type SendResult = Schemas['SendResult']

/**
 * A view model, not a wire type: the API returns a flat `parameters` list plus the
 * group names in source order, and the panel wants them bucketed.
 */
export interface ParamGroup {
  name: string
  params: Param[]
}

/**
 * RFC 9457 problem details. The backend adds extensions alongside the standard
 * members — `required_scope` on a missing Bambuddy scope, `bambuddy_body` carrying
 * Bambuddy's own refusal verbatim — so unknown keys are kept, not dropped.
 */
export interface Problem {
  type?: string
  title: string
  status: number
  detail?: string
  instance?: string
  required_scope?: string
  bambuddy_status?: number
  bambuddy_body?: unknown
  [extension: string]: unknown
}

/** #982 — an origin the user let one chat's headless browser open (`once`: one navigation, `session`: the chat). */
export interface ApprovedBrowserOrigin {
  session_id: string
  title: string
  origin: string
  scope: 'once' | 'session'
  approved_at: string
}

/**
 * #982 — the headless browser's lists (`GET/PUT /api/v1/ai/settings/browser-origins`,
 * agent `src/routes/browserOrigins.ts`): rules are an origin, a host, `*.host` or an
 * address range; deny wins over allow, and an origin on neither list asks the user.
 */
export interface BrowserOriginsSetting {
  allow: string[]
  deny: string[]
  defaults: { allow: string[]; deny: string[] }
  approved: ApprovedBrowserOrigin[]
}

/**
 * #1917 — the Claude model every assistant turn and the connection test use
 * (`GET/PUT /api/v1/ai/settings/model`, agent `src/routes/model.ts`): an alias such as
 * `opus` or a full model id; `null` is Claude Code's own default.
 */
export interface ModelSetting {
  model: string | null
}

/**
 * #1291 — the blank starter template (`GET /api/v1/ai/templates/blank`, agent
 * `src/routes/templates.ts`), the source the agent's create_from_template writes.
 */
export interface BlankTemplate {
  source: string
}

/**
 * #790 — what a new assistant session may spend in all (USD) and how many turns one
 * reply may take (`GET/PUT /api/v1/ai/settings/session-limits`, agent
 * `src/routes/sessionLimits.ts`). Applies to sessions started after a change.
 */
export interface SessionLimits {
  budget_usd: number
  max_turns: number
}

/**
 * The open MCP sessions one caller may hold (`GET/PUT /api/v1/ai/settings/mcp-sessions`,
 * agent `src/routes/mcpSessionLimit.ts`). `default` applies while nothing is stored
 * (`stored` false); a change applies to the next session a client opens.
 */
export interface McpSessionLimit {
  max_sessions_per_caller: number
  default: number
  max: number
  stored: boolean
}

/**
 * The session runtime settings (`GET/PUT /api/v1/ai/settings/session-runtime`, agent
 * `src/routes/sessionRuntime.ts`): how long a parked call is held, the warm process
 * cache's size (0: every turn is cold) and idle time, and the most a turn may run.
 */
export interface SessionRuntime {
  park_hold_seconds: number
  warm_max_per_replica: number
  warm_idle_seconds: number
  turn_max_seconds: number
  /** Tool search (agent `harness/toolSearch.ts`): off loads every tool upfront; auto defers past 10% of the context; always defers. */
  tool_search: (typeof TOOL_SEARCH_MODES)[number]
  /** What the system prompt is built on: Claude Code's preset, or the SDK's minimal default. */
  system_prompt_base: (typeof SYSTEM_PROMPT_BASES)[number]
  /** The user's own instructions, after ScadBuddy's fixed part. */
  system_prompt_append: string
  /** ScadBuddy's fixed part, read-only: it always goes in, whatever the settings say. */
  system_prompt_fixed: string
}

/** What a PUT may change: everything but the read-only fixed part. */
export type SessionRuntimeUpdate = Partial<Omit<SessionRuntime, 'system_prompt_fixed'>>

/**
 * How many of the assistant's renders run at once (`GET/PUT /api/v1/ai/settings/render-limits`,
 * agent `src/routes/renderLimits.ts`). Past a concurrency limit a render waits for a slot,
 * up to the tool's own wait; a call is refused past 100 waiting per caller, or past
 * `per_window`, which counts waiting renders. Read live by the agent, so a change
 * applies to waiting renders too.
 */
export interface RenderLimits {
  /** Each caller's renders at once, unless an override names it. */
  per_principal: number
  /** Every caller's together; 0 is no limit. */
  global: number
  /** Renders one caller may start in 10 minutes; 0 is no limit. */
  per_window: number
  /** By principal id: `browser` (you and your chats), `token:<id>`, `oidc:<issuer>#<sub>`, `anonymous` (every anonymous MCP session together). */
  overrides: { principal: string; concurrent: number }[]
}

/**
 * The assistant's image settings (`GET/PUT /api/v1/ai/settings/images`, agent
 * `src/routes/imageSettings.ts`): the long edge, in pixels, the panel scales an attached
 * image to before sending it (`min`..`max`), and the largest image, in bytes, a tool shows
 * the model inline (`tool_inline_min`..`tool_inline_max`; a larger one goes to the session's
 * files, #7745). The PUT sends only the fields that changed.
 */
export interface ImageSettings {
  long_edge: number
  min: number
  max: number
  tool_inline_max_bytes: number
  tool_inline_min: number
  tool_inline_max: number
}

/**
 * The automatic Hindsight recall (`GET/PUT /api/v1/ai/settings/memory`, agent
 * `src/routes/memorySettings.ts`). `recall_enabled` is whether memories are added to a
 * message at all (#11559); `recall_max_query_chars` is the longest recall query, the Claude
 * Code Hindsight plugin's `recallMaxQueryChars`, and `0` sends the whole query. `default` and
 * `max` come from the agent; the PUT sends one or both of the other two.
 */
export interface MemorySettings {
  recall_enabled: boolean
  recall_max_query_chars: number
  default: number
  max: number
}

/**
 * #815 — the push services the agent may send Web Push to (`GET/PUT
 * /api/v1/ai/settings/push-services`, agent `src/routes/push.ts`): host names, or `*.` and
 * one for its subdomains. `default` is the browsers' own services.
 */
export interface PushServices {
  hosts: string[]
  default: string[]
}

/**
 * #815 — a notification channel out of the browser (agent `src/routes/notifyChannels.ts`):
 * an ntfy topic, or a Home Assistant notify service. The token is never returned.
 */
export interface NotifyChannel {
  id: string
  kind: 'ntfy' | 'home_assistant'
  name: string
  url: string
  target: string | null
  enabled: boolean
  has_token: boolean
  token_last4: string
  last_error: string | null
  last_sent_at: string | null
}

/** What a new channel is made of; `token` and `target` as each kind needs. */
export interface NotifyChannelInput {
  kind: NotifyChannel['kind']
  name: string
  url: string
  target?: string | null
  token?: string | null
  enabled?: boolean
}

/**
 * #2329 — the caps on the assistant's workspace, in bytes (agent
 * `routes/workspaceSettings.ts`), with the bounds the form may save.
 */
export interface WorkspaceSettings {
  file_max_bytes: number
  workspace_max_bytes: number
  min: number
  file_max: number
  workspace_max: number
}

/** #2329 — one file in a session's workspace (agent `routes/sessionFiles.ts`). */
export interface WorkspaceFile {
  path: string
  media_type: string
  size: number
  sha256: string
  /** Where it came from: an upload (`kind: 'upload'`), or the tool and its ids, or a URL. */
  source: Record<string, string | number | boolean | null> | null
  created_at: string
  updated_at: string
}

/**
 * A session's background task (the agent's `routes/backgroundTasks.ts`): what its
 * CronCreate or ScheduleWakeup left running, which sends `prompt` to the session when due.
 */
export interface BackgroundTask {
  id: string
  kind: 'cron' | 'wakeup' | 'monitor' | 'workflow'
  description: string
  /** The schedule as words: "Every 5 minutes", "once, 1200 s after it was set". */
  schedule: string
  prompt: string
  state: 'active' | 'done' | 'cancelled' | 'failed'
  next_at: string | null
  fired: number
  last_fired_at: string | null
  expires_at: string | null
  detail: string | null
  created_at: string
}

/** #4703 — a file the workspace file picker lists (agent `routes/workspacePicker.ts`). */
export interface PickerFile extends WorkspaceFile {
  /** Why it cannot be read now (a sealed blob this agent cannot open); null when it can. */
  unavailable: string | null
}

/** #4703 — one session in the workspace file picker, with the files the target takes. */
export interface PickerSession {
  id: string
  title: string
  status: SessionStatus
  archived: boolean
  updated_at: string
  /** Why none of its files the target takes can be read now; null when they can, or it has none. */
  unavailable: string | null
  /** Its files the target does not take. */
  other_files: number
  files: PickerFile[]
}

export interface WorkspaceFileList {
  files: WorkspaceFile[]
  usage: { files: number; bytes: number }
  limits: { file_max_bytes: number; workspace_max_bytes: number }
}

/**
 * #1941 — an image the composer uploaded when it was attached (agent `POST
 * /api/v1/ai/attachments`, `src/routes/attachments.ts`): the id a message sends, and the
 * names the image and its preview take in the session (#2479: pointers, never bytes).
 * Unsent, it expires after an hour.
 */
export interface AttachmentView {
  id: string
  name: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  preview: { name: string; mediaType: 'image/png' | 'image/jpeg' | 'image/webp' }
}

/** One assistant session as the agent's HTTP routes answer it (agent `routes/sessions.ts` `SessionView`). */
/** #795, #1885 — one edit `PATCH /api/v1/ai/sessions/:id` takes. */
export type AiSessionEdit = { title: string } | { done: true } | { archived: boolean }

export interface AiSessionView {
  id: string
  title: string
  origin: Origin
  status: SessionStatus
  updated_at: string
  parent_id: string | null
  turns: number
  cost_usd: number
  budget_usd: number
  running: boolean
  /** #1885 — archived by its owner: out of the panel's list, and read-only. Absent from an older agent. */
  archived?: boolean
  archived_at?: string | null
  /** #1284 — a live handoff offer: to whom, until when. */
  offer?: { to: Pick<Owner, 'kind' | 'label'> & { id?: string }; until: string } | null
}

/** #2482 — a run's step, as a queue entry names it. */
export interface FlowQueueStep {
  seq: number
  fn: string
}

/** #2482 — one hop action on an entry (`hops`), as the run page lists it. */
export interface FlowQueueHop {
  hop: string
  action: string
  actor: string
  at: string
  reason?: string | null
}

interface FlowQueueCommon {
  id: string
  hop: 'parent' | 'person' | null
  hop_until: string | null
  reason: string | null
  hops: FlowQueueHop[]
  step: FlowQueueStep | null
}

/**
 * #2482 — one entry of a flow run's one queue (agent `flows/queue.ts` QueueEntry,
 * `GET /api/v1/ai/flow-runs/:id/queue`): the run's own call, a child session's call
 * (answered by `POST /api/v1/ai/pending-input/{id}`), or its requested grant. A child's
 * `reasoning` is its model's text before the call: untrusted.
 */
export type FlowQueueEntry =
  | (FlowQueueCommon & {
      source: 'flow'
      kind: 'approval' | 'answer'
      call_id: string
      fn: string
      prompt: string | null
      since: string | null
      proposed: boolean
    })
  | (FlowQueueCommon & {
      source: 'child'
      kind: 'approval' | 'answer'
      session_id: string
      tool: string
      summary: string
      input_hash: string | null
      created_at: string
      expires_at: string
      /** Past its timer, not yet resolved by its worker: no one can decide it now. */
      expiring: boolean
      reasoning: string
    })
  | { source: 'grant'; id: string; status: 'requested'; created_at: string }

/** #2482 — a flow run's one queue (agent `flows/queue.ts` RunQueue). */
export interface FlowRunQueue {
  run_id: string
  name: string
  status: string
  starter_session: string | null
  entries: FlowQueueEntry[]
}

/**
 * #931 — one resource a session's tool call created, changed or deleted (agent
 * `sessions/touched.ts` TouchedRecord, `GET /api/v1/ai/sessions/:id/resources`).
 * `model` is the model it belongs to; `before`/`after` are what it was and became
 * where that has an id (a revision's parent and new commit). `print` is a Bambuddy
 * queue item id; `print_run` is ScadBuddy's own run.
 */
export interface SessionResource {
  type:
    | 'model'
    | 'revision'
    | 'preset'
    | 'asset'
    | 'render_job'
    | 'output'
    | 'print_run'
    | 'print'
    | 'library'
    | 'font'
    | 'setting'
    | 'project'
    | 'bambuddy_file'
    | 'print_archive'
    | 'library_file'
    | 'unclassified'
  /** Null only for `unclassified`. */
  id: string | null
  action: 'created' | 'modified' | 'deleted'
  model: string | null
  before: string | null
  after: string | null
  /** The tool whose call touched it. */
  tool: string
  at: string
}

/**
 * #931 — a resource to find the sessions of (agent `sessions/touched.ts` ResourceRef,
 * `GET /api/v1/ai/resources/:type/:id/sessions`). A `model` matches anything of that
 * model; any other kind matches its own id.
 */
export interface ResourceRef {
  type: Exclude<SessionResource['type'], 'unclassified'>
  id: string
}
