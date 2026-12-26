import type {
  PrintChoices,
  FilamentProfile,
  ProfilePreview,
  ProcessValues,
  AnalysisReport,
  AnalysisRun,
  AnalyzerDecision,
  ArrangeRequest,
  MeshModelCreate,
  BackgroundTask,
  DecisionCreate,
  FixApply,
  FixPreview,
  FixRequest,
  Asset,
  AssetUsage,
  AttachResult,
  BambuddyStatus,
  BambuddyTargets,
  ChoicesView,
  ConnectionTest,
  CustomizerSchema,
  RevisionSchema,
  DuplicateRequest,
  EditTarget,
  FilamentOptions,
  FontCatalogue,
  FontFamily,
  GlyphCoverage,
  BrowserOriginsSetting,
  ModelSetting,
  ImageSettings,
  MemorySettings,
  PushServices,
  NotifyChannel,
  NotifyChannelInput,
  WorkspaceFile,
  WorkspaceFileList,
  PickerSession,
  WorkspaceSettings,
  AttachmentView,
  AiSessionEdit,
  AiSessionView,
  RenderLimits,
  SessionLimits,
  McpSessionLimit,
  SessionRuntime,
  SessionRuntimeUpdate,
  BlankTemplate,
  SessionResource,
  ResourceRef,
  InstalledFamily,
  Job,
  CatalogueLibrary,
  DependencyReport,
  LibraryFileEntry,
  Association,
  AssociationRequest,
  Associations,
  LibraryFileObjects,
  LibraryCopyResult,
  LibraryCopyRequest,
  LibraryCopyStarted,
  LibraryCopyStatus,
  LibraryDeleteResult,
  LibraryFileName,
  LibraryFolder,
  LibraryFolderCreate,
  LibraryFolderDeleteResult,
  LibraryFolderUpdate,
  LibraryListing,
  LibrarySearch,
  LibraryMoveResult,
  LibraryRenameResult,
  LibraryEntryUpdated,
  LibraryRestoreResult,
  LibraryPinRequest,
  InstalledLibrary,
  LibraryCheck,
  LibraryCheckRequest,
  LibraryRepinRequest,
  LibraryUser,
  MediaView,
  MigrateResult,
  ModelPatch,
  DefaultDestination,
  ModelProjectPut,
  ModelProjects,
  ModelPrintChoices,
  NewBatchFile,
  BatchChoice,
  PrintBatch,
  ModelFacets,
  ModelSummary,
  MakerWorldImported,
  MakerWorldImportRequest,
  MakerWorldResolved,
  MakerWorldStatus,
  ReadmeImage,
  ModelVersion,
  Output,
  RecentOutputsQuery,
  ArchiveOutcome,
  ArchiveQuoteRequest,
  FarmArchivesQuery,
  OutputPlate,
  ParamPreset,
  ParamPresetCreate,
  ParamPresetDuplicate,
  ParamPresetUpdate,
  PastedSource,
  Plate,
  PlateCatalogue,
  PlateFit,
  PrinterBedType,
  PrinterRackAlgorithm,
  PrinterRackUsage,
  RackAlgorithm,
  PrintAttachment,
  PrintDetail,
  LibraryFileSuggestion,
  PrintSources,
  PrintImportRequest,
  PrintTargetRequest,
  AutoImport,
  LanPrintRecord,
  LanPrintSources,
  ImportedPrint,
  TimelapseFrames,
  PrintPage,
  ActivityDetail,
  ActivityFacets,
  ActivityPage,
  Activity,
  PrintProgress,
  PrintersNow,
  PrinterCamera,
  PrinterRow,
  PrinterCreate,
  PrinterPatch,
  DiscoveredPrinter,
  PrinterSyncResult,
  LanLink,
  QueueItem,
  ArchiveStats,
  PrintCheck,
  PreviewStarted,
  SlicePreview,
  TrayAssigned,
  TraySpoolLink,
  FilamentSpool,
  PrintRun,
  WaitingPrint,
  FlowDecided,
  FlowProposal,
  Task,
  TaskQuestion,
  FlowRunQueue,
  FlowCommitMessage,
  FlowDefinition,
  FlowDetails,
  FlowDetailsUpdate,
  FlowGrantRequests,
  FlowGrantSpec,
  FlowGrantView,
  FlowHostInterface,
  FlowRegister,
  FlowRunOptions,
  FlowScriptCheck,
  FlowReset,
  FlowResetPoints,
  FlowResetPreview,
  FlowRun,
  FlowRunStarted,
  FlowRunView,
  FlowState,
  FlowStandingGrant,
  FlowSummary,
  FlowTrigger,
  FlowTriggerCreate,
  FlowTriggerUpdate,
  FlowVersion,
  Operation,
  OperationAccepted,
  PrinterExport,
  WorkflowAccepted,
  PrintRunRequest,
  PrintRunResult,
  PrintOptionsState,
  PrintOptionsUpdate,
  PrintOptionsView,
  Problem,
  ProjectAttach,
  ProjectChoices,
  ProjectFile,
  ProjectRequest,
  ProjectView,
  RememberedChoices,
  RenderAccepted,
  CommandAccepting,
  SendRequest,
  SendResult,
  Settings,
  SettingsUpdate,
  SidebarLink,
  SourceCheck,
  SourceFile,
  StoreUsage,
  GitRemoteStatus,
  AuthSessionView,
  AuthSessionInfo,
  LoginConfigView,
  LoginConfigUpdate,
  LoginDiscoveryReport,
  LegacyCaller,
  ServiceCaller,
  ServiceCallerView,
  ServiceCredentialView,
  AccessTokenCreate,
  AccessTokenCreated,
  AccessTokenView,
  LogoutResult,
  RevokedSessions,
  UpstreamMerge,
  UpstreamStatus,
  UrlImport,
  VersionDiff,
  NeedsBackfillProblem,
  Customer,
  CustomerCreate,
  CustomerPatch,
  Filament,
  FilamentInput,
  FilamentPatch,
  Fulfilment,
  AttemptArchives,
  ArchiveCopy,
  FulfilLine,
  FulfilmentInput,
  OrderAttachment,
  OrderAttachmentPatch,
  OrderAttachmentRole,
  MachineRateEvent,
  MachineRateEventCreate,
  MachineRateEventPage,
  MachineRateEventPatch,
  MachineRateInputs,
  MachineRateView,
  ManualQuoteInput,
  Order,
  OrderCreate,
  OrderDetail,
  OrderItemSource,
  PurchaseRecordInput,
  PurchaseSource,
  PurchaseUpdateInput,
  SourceDownload,
  OrderEstimate,
  UnitCostHistory,
  ProfitReport,
  PartRule,
  PartRuleLine,
  ItemPart,
  ItemPartRow,
  OrderParts,
  OrderCosts,
  TimeEntry,
  TimeEntryCreate,
  CostEntry,
  CostEntryCreate,
  OrderEvent,
  OrderItem,
  OrderItemCreate,
  OrderItemPatch,
  OrderPage,
  OrderPatch,
  Payment,
  PaymentCreate,
  PaymentRequestCreate,
  PaymentRequestView,
  BankKeys,
  BankLinkCreate,
  BankStatus,
  MailPasswordStatus,
  MailStatusView,
  BankUnlinked,
  DepositSuggestion,
  OrderMessage,
  CustomerLinkState,
  OrderMail,
  PolicyUpdate,
  PriceBook,
  StorefrontListing,
  StorefrontListingInput,
  StorefrontListingPage,
  ListingPrepareProgress,
  ListingPrepareStarted,
  ProviderConnect,
  ProviderStatus,
  ProviderPayload,
  WebhookCheck,
  Quote,
  Revision,
  RevisionAnswerInput,
  AcceptForCustomerInput,
  RevisionCreate,
  OrderItemPrintRequest,
  RequotePrintRequest,
  SliceQuoteRequest,
  SpoolImport,
  DensityFill,
  Shipment,
  ShipmentEdit,
  ShipmentInput,
  BambuddyVirtualPrinter,
  VirtualPrinters,
  VirtualPrinterCreate,
  VirtualPrinterUpdate,
  VirtualPrinterDiagnostic,
  KProfileNotes,
  KProfileRemove,
  AmsLabelSaved,
  AmsView,
  SlotPresetChoices,
  SavedSlotPreset,
  SlotCommandSent,
  SlotConfigureBody,
  SlotConfigured,
  SlotPresetBody,
  KProfileSet,
  KProfileTable,
  KProfileWriteResult,
  LanCommandPending,
  ProfileOptions,
  RenderCheck,
  RenderCheckDismissal,
  RenderCheckView,
} from './types'
import type {
  McpAuthSetting,
  McpAuthUpdate,
  McpTokenCreate,
  McpTokenList,
  MintedMcpToken,
} from './mcpTokens'
import type { PluginFeedView } from './pluginFeeds'
import type {
  AiConnectionTest,
  AiCredentialCreate,
  AiCredentialEntry,
  AiCredentialList,
  AiCredentialSave,
} from './aiCredential'
import { apiParams, splitList, type ActivityQuery } from '../lib/activityQuery'
import { unmatchable } from '../lib/catalogueQuery'
import { REQUEST_HEADER } from '../lib/requestHeader'
import { noteIfSignedOut, noteSignedOut, SIGNED_OUT_PROBLEM } from '../lib/signedOut'
import { ordersApiParams, type OrdersQuery } from '../lib/ordersQuery'
import type { PrintFilters } from '../lib/printsQuery'
import type { DefinitionFile } from '../lib/lsp'
import type { JsonObject } from '../lib/inputs'
import type { Within } from '../lib/traceAction'
import { adoptScope, inReadScope, ReadScope, trackRequest } from '../lib/readCursor'

export const API_BASE = '/api/v1'

/**
 * #1424 — the backend's `THUMBNAIL_VERSION` (`api/media.py`): a media thumbnail is
 * cached as `immutable` only when asked for at this version. Bump the two together;
 * `client.test.ts` fails when they differ (#1691).
 */
export const MEDIA_THUMBNAIL_VERSION = 1

/** What a model thumbnail's URL is keyed on (#179). */
export type ThumbnailKeyed = Pick<
  ModelSummary,
  'slug' | 'version' | 'thumbnail_source' | 'thumbnail_output_id' | 'thumbnail_preview_id'
>

/** `backend/scadbuddy/render/thumbnail.py` `ViewName`: the views `GET /jobs/{id}/views/{view}.png` draws. */
export type JobView = 'iso' | 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom'

/** #1289 — `GET /jobs/{id}/colours.png`: tile `i` shows where `colours[i]` goes. */
export interface ColourBreakdown {
  image: Blob
  colours: string[]
  columns: number
}

/** The optional parts of a model upload besides its source (#179). */
export interface UploadExtras {
  /** What the source is called on the wire, which is where the slug comes from. */
  filename?: string
  /** A bundled model's `model.json`. */
  meta?: File
  thumbnail?: File
  readme?: File
}

export class ApiError extends Error {
  readonly status: number
  readonly detail: string
  readonly problem: Problem

  /** A bare `(status, detail)` is the shorthand tests and callers use for a plain refusal. */
  constructor(problemOrStatus: Problem | number, detail?: string) {
    const problem: Problem =
      typeof problemOrStatus === 'number'
        ? { title: detail ?? String(problemOrStatus), status: problemOrStatus, detail }
        : problemOrStatus
    // The detail is the sentence written for a person ("OpenSCAD could not build a
    // customizer schema from this model's source"); the title is the status name.
    super(problem.detail ?? problem.title)
    this.name = 'ApiError'
    this.status = problem.status
    this.detail = problem.detail ?? problem.title
    this.problem = problem
  }
}


/**
 * How long a `GET /settings` in flight is shared. A read that has not answered by then
 * may never (fetch has no timeout): later callers start their own instead of joining
 * it, so one hung request cannot wedge every reader of the settings (#1856).
 */
export const SETTINGS_SHARE_MS = 5_000
/** The `GET /settings` in flight, shared by every caller until it answers (#1039). */
let settingsInFlight: { read: Promise<Settings>; started: number; scope: ReadScope } | undefined
/**
 * Drops the shared `GET /settings`. A test that ends under fake timers with the read held
 * by a mocked delay leaves it unanswered for good, and the next test's callers would join it.
 */
export function forgetSharedSettingsReadForTests(): void {
  settingsInFlight = undefined
}
/** The most `GET /models` answers in one read (`api/models.py` `MAX_PAGE_LIMIT`). */
export const MODELS_PAGE_LIMIT = 500
/** #5596 — the most `subject`s one `GET /activity` takes (`activity/index.py` `MAX_SUBJECTS`). */
export const ACTIVITY_SUBJECTS = 200
/** A slice quote's activity subject is `order_item:<id>`. */
const ORDER_ITEM = 'order_item:'
/** #6324 — a slice quote's activity kinds: the quote, and the render "Quote from a slice…" starts first for
 * an item with a design and no output. */
export const RENDER_KIND = 'operation.order_item_render'
const SLICE_KINDS = ['operation.order_item_quote', RENDER_KIND]

/** #2290 — the catalogue's search and filters, as `GET /models` and `GET /model-facets` take them. */
export interface ModelFilters {
  q: string
  tags: string[]
  origin: 'all' | 'builtin' | 'mine'
  sort: 'updated' | 'name'
}

function modelFilterParams({ q, tags, origin }: Omit<ModelFilters, 'sort'>): URLSearchParams {
  const query = new URLSearchParams()
  if (q.trim()) query.set('q', q.trim())
  // As typed: the route folds them, and the browser cannot fold as it does (#5305 review).
  for (const tag of new Set(tags)) query.append('tag', tag)
  if (origin !== 'all') query.set('origin', origin)
  return query
}

/**
 * #10142 — `GET /prints` with this header at `1` asks for ScadBuddy's own records only.
 * Go core serves the list from them and ignores it; Python's route reads Bambuddy, so it
 * answers 404 (`backend/scadbuddy/api/print_history.py` `RECORDS_ONLY_HEADER`).
 */
export const RECORDS_ONLY_HEADER = 'X-ScadBuddy-Records-Only'

/** A JSON call to `API_BASE` + `path`; a non-2xx answer throws `ApiError`. Feature clients (`api/filament.ts`) build on it. */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await requestWithStatus<T>(path, init)).body
}

/** `request`, keeping the status: a 202 from an operation's or a stock workflow's route is not its body. */
export async function requestWithStatus<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await send(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body instanceof FormData || init?.body instanceof Blob
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    throw new ApiError(await readProblem(response))
  }
  if (response.status === 204) {
    return { status: 204, body: undefined as T }
  }
  return { status: response.status, body: (await response.json()) as T }
}

/**
 * #6949 K1 — a write that may move stock: one `Idempotency-Key` per press, and a 202 is the
 * workflow that still runs (`WorkflowAccepted`), not the body. The page shows it and reads the
 * item again once its `parts_settling` clears. A `null` key sends no header: the write is keyed
 * by its item on the server (`Lifecycle._parts_key`), which ignores the header.
 */
export async function stockWrite<T>(path: string, init: RequestInit, key: string | null = crypto.randomUUID()): Promise<T | WorkflowAccepted> {
  // `new Headers` reads a Headers instance, a pair list and a record alike; a spread reads only a record.
  const headers = Object.fromEntries(new Headers(init.headers).entries())
  const answer = await requestWithStatus<T | WorkflowAccepted>(path, { ...init, headers: key === null ? headers : { ...headers, 'Idempotency-Key': key } })
  return answer.body
}

/** The pause between two sends of a stock write that answered 202 (a test shortens it). */
export const stockFollow = { intervalMs: 2000 }

/**
 * Follows a stock write's 202 to its end: `send` (the same write, with the same
 * `Idempotency-Key`) goes again until it answers with its body. Each send attaches to the
 * workflow and waits on the server, and a send after the run ended reads its result, so the
 * last answer is the write's own. `onAccepted` hears the first 202, for `StillWorking`.
 */
export async function settled<T>(send: () => Promise<T | WorkflowAccepted>, onAccepted?: (accepted: WorkflowAccepted) => void, signal?: AbortSignal): Promise<T> {
  let answer = await send()
  if (isWorkflowAccepted(answer)) onAccepted?.(answer)
  while (isWorkflowAccepted(answer)) {
    await new Promise((resolve) => setTimeout(resolve, stockFollow.intervalMs))
    signal?.throwIfAborted()
    answer = await send()
  }
  return answer
}

/** Whether a stock write's answer is the 202 of a workflow that still runs. */
export function isWorkflowAccepted(answer: unknown): answer is WorkflowAccepted {
  return typeof answer === 'object' && answer !== null && 'workflow_id' in answer && 'kind' in answer && 'started_at' in answer
}

/** A call whose answer is not JSON (a hosted plugin's draft file, #6937), as the `Response`; a non-2xx answer throws `ApiError`. */
export async function requestRaw(path: string, init?: RequestInit): Promise<Response> {
  const response = await send(`${API_BASE}${path}`, init)
  if (!response.ok) throw new ApiError(await readProblem(response))
  return response
}

/**
 * For the routes that answer with a text body rather than JSON: the model's
 * source (`GET /models/{slug}/source`, text/plain) and its README
 * (`GET /models/{slug}/readme`, text/markdown).
 */
async function requestText(path: string): Promise<string> {
  const response = await send(`${API_BASE}${path}`, { headers: { Accept: 'text/plain' } })
  if (!response.ok) {
    throw new ApiError(await readProblem(response))
  }
  return await response.text()
}

/**
 * The `type` of a problem the client wrote itself because ScadBuddy's server never
 * described the failure: a proxy's own error page in front of it (Envoy's 504 at 15 s,
 * Cloudflare's 524 at ~100 s), or no answer at all (#470).
 */
export const UNANSWERED = 'urn:scadbuddy:unanswered'
/** The `type` of the problem for an `/api/v1/ai` read the backend's SPA fallback answered. */
export const AI_NOT_ROUTED = 'urn:scadbuddy:ai-not-routed'
/** The `type` of the problem for a request the offline browser could not send. */
export const OFFLINE = 'urn:scadbuddy:offline'
/**
 * The `type` of the problem `command()` writes when it stops following an operation
 * still running after `printRunPoll.operationFollowMs`. The client writes it, so it is a
 * `urn:scadbuddy:` type like `UNANSWERED`, not a server's `https://scadbuddy.dev/problems/`.
 */
export const OPERATION_UNFINISHED = 'urn:scadbuddy:operation-unfinished'
/**
 * The backend's problem for a Bambuddy call that timed out, dropped or answered an
 * error (`bambuddy/errors.py` `UNAVAILABLE_PROBLEM`): the call may have been the
 * enqueue, and Bambuddy may have done it.
 */
export const BAMBUDDY_UNAVAILABLE = 'https://scadbuddy.dev/problems/bambuddy-unavailable'
/**
 * Several library files asked by id and Bambuddy has none of them (`bambuddy/errors.py`
 * `LIBRARY_FILES_MISSING_PROBLEM`): the names route's 502, told apart from a Bambuddy
 * that failed (`BAMBUDDY_UNAVAILABLE`).
 */
export const BAMBUDDY_LIBRARY_FILES_MISSING = 'https://scadbuddy.dev/problems/bambuddy-library-files-missing'
/** No Bambuddy URL is set (`bambuddy/errors.py` `NOT_CONFIGURED_PROBLEM`). */
export const BAMBUDDY_NOT_CONFIGURED = 'https://scadbuddy.dev/problems/bambuddy-not-configured'
/**
 * #902 — Arrange's refusal of outputs saved before Arrange existed: `code` is
 * `needs_backfill` and `output_ids` names every one, to re-render before arranging.
 */
export const NEEDS_BACKFILL = 'needs_backfill' satisfies NeedsBackfillProblem['code']

/**
 * The failure no problem body explained, said by its status. The detail is what the
 * person reads; the status stays on the problem, and in the sentence, for a bug report.
 * Over HTTP/2 there is no status text, so the title falls back to the code.
 */
function unansweredProblem(status: number, statusText: string): Problem {
  const code = `HTTP ${status}`
  const detail =
    status === 504 || status === 524 || status === 408
      ? `The server took too long to answer (${code}).`
      : status === 502 || status === 503
        ? `The server is not answering right now (${code}).`
        : status === 413
          ? `That is too large for the server to accept (${code}).`
          : status >= 500
            ? `The server hit an error it did not describe (${code}).`
            : `The server refused the request without saying why (${code}).`
  return { type: UNANSWERED, title: statusText || code, status, detail }
}

/** A body is a problem when it says something: a `title` or a `detail`. */
function parsedProblem(body: unknown, status: number, statusText: string): Problem {
  if (typeof body !== 'object' || body === null) return unansweredProblem(status, statusText)
  const problem = body as Partial<Problem>
  if (problem.title === undefined && problem.detail === undefined) {
    return unansweredProblem(status, statusText)
  }
  // Spread first so the standard members win, but the extensions survive.
  return {
    ...problem,
    title: problem.title ?? (statusText || `HTTP ${status}`),
    status: problem.status ?? status,
    detail: problem.detail,
  }
}

/**
 * A 429's or 503's `Retry-After`, in seconds, as `problem.retry_after` (the agent's
 * connection test, #1000). Only the delay form; an HTTP date is left out.
 */
function withRetryAfter(problem: Problem, header: string | null): Problem {
  if (problem.status !== 429 && problem.status !== 503) return problem
  const seconds = Number(header)
  return header && seconds > 0 ? { ...problem, retry_after: seconds } : problem
}

async function readProblem(response: Response): Promise<Problem> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return withRetryAfter(unansweredProblem(response.status, response.statusText), response.headers.get('Retry-After'))
  }
  return withRetryAfter(parsedProblem(body, response.status, response.statusText), response.headers.get('Retry-After'))
}

/** `readProblem` for an `XMLHttpRequest` that has finished. */
function xhrProblem(xhr: XMLHttpRequest): Problem {
  let body: unknown
  try {
    body = JSON.parse(xhr.responseText)
  } catch {
    return withRetryAfter(unansweredProblem(xhr.status, xhr.statusText), xhr.getResponseHeader('Retry-After'))
  }
  const problem = parsedProblem(body, xhr.status, xhr.statusText)
  // #4975 phase 8: as `send` notes a fetch's.
  if (xhr.status === 401 && problem.type === SIGNED_OUT_PROBLEM) noteSignedOut()
  return withRetryAfter(problem, xhr.getResponseHeader('Retry-After'))
}

/** `fetch`, with a request that got no answer as an `ApiError`. An abort is passed through. */
async function send(url: string, init?: RequestInit): Promise<Response> {
  // Read before sending: a connection that goes offline while a long request waits
  // may already have delivered it, so that is "no answer", not "could not send".
  const offline = navigator.onLine === false
  // What the answer saw of the event bus, for the read this request is part of (#1039).
  const answered = trackRequest()
  try {
    const response = await fetch(url, init)
    answered(response.headers)
    // #4975 phase 8: the gate's "sign in" (SCADBUDDY_AUTH_MODE=enforce), noted for the shell.
    noteIfSignedOut(response)
    return response
  } catch (cause) {
    answered(undefined)
    if (init?.signal?.aborted) throw cause
    throw new ApiError(
      offline
        ? {
            type: OFFLINE,
            title: 'Offline',
            status: 0,
            detail: 'This browser is offline, so ScadBuddy could not reach its server.',
          }
        : {
            type: UNANSWERED,
            title: 'No answer',
            status: 0,
            detail:
              'ScadBuddy could not reach its server, or the connection dropped before it answered.',
          },
    )
  }
}

/**
 * Whether a failed request may still have done its work: the server's own answer never
 * arrived, because a proxy gave up waiting (502/504/524) or the connection dropped; or
 * the backend's own call to Bambuddy got no answer, which may have been the enqueue.
 * Or the backend said its start may have reached Temporal (`may_have_started`, on a
 * `temporal-unavailable` or `temporal-refused`), or an operation was still running when
 * `command()` stopped following it. Any other problem the backend wrote, a 503 (nothing
 * upstream took it) and an offline browser all mean it did not. For a request with a
 * physical effect (a print), retrying one of these blind can do it twice. A failed print
 * run (#470) says so itself: its `may_have_queued` is whether it had tried to queue,
 * which `runPrint` carries over.
 */
export function mayHaveRun(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  // Its run may be checking still, and will print once it is accepted (#1052).
  if (error.problem.type === STILL_ACCEPTING) return true
  // Temporal may hold a start of it: only the same key follows it (review #1316 (13) 1a).
  if (error.problem.may_have_started === true) return true
  if (error.problem.type === OPERATION_UNFINISHED) return true
  if (error.problem.type === PRINTER_COMMAND_RUNNING) return true
  if (typeof error.problem.may_have_queued === 'boolean') return error.problem.may_have_queued
  if (error.problem.type === BAMBUDDY_UNAVAILABLE) return bambuddyUnanswered(error.problem)
  if (error.problem.type !== UNANSWERED) return false
  return [0, 502, 504, 524].includes(error.status)
}

/**
 * A `bambuddy-unavailable` problem is either a timeout or a dropped connection
 * (`errors.py` `map_transport`: 504 or 502, no `bambuddy_status`), or a status Bambuddy
 * answered (`map_response`'s fallback: 502 with `bambuddy_status`). An answer is a "no",
 * unless it is a proxy's in front of Bambuddy that gave up waiting.
 */
function bambuddyUnanswered(problem: Problem): boolean {
  const answered = problem.bambuddy_status
  if (typeof answered === 'number') return [502, 504, 524].includes(answered)
  return problem.status === 502 || problem.status === 504
}

const seg = encodeURIComponent

/** Who sliced a background slice: the `slicer` its start answered with. */
export type Slicer = PreviewStarted['slicer']

/** A Bambuddy read's URL is as it always was; only a native one names its slicer. */
function slicerQuery(slicer: Slicer): string {
  return slicer === 'native' ? '?slicer=native' : ''
}

/** #2329 — a workspace file's route, each path segment encoded (under `API_BASE`). */
const sessionFilePath = (id: string, path: string) =>
  `/ai/sessions/${seg(id)}/files/${path.split('/').map(seg).join('/')}`

/**
 * How often `runPrint` reads a running print run (#470), how many times it tries a
 * request no ScadBuddy answer described again before giving up, and how long it keeps
 * sending one the server is still accepting (#1052: past the accept's own worst case,
 * three 60 s checks); tests shorten them.
 */
/**
 * `followMs` bounds how long a run is followed (review #1061). The server ends a run whose
 * execution is gone within minutes; this is the backstop, past any run's own length.
 * `operationFollowMs` is the same for an operation (review #1063): it must exceed the
 * longest run, `send`'s 3 attempts of `RUN_TIMEOUT` (300 s, backend
 * `workflows/operation.py`) with 3 s of backoff, plus one `LOST_RUN_INTERVAL` (300 s,
 * `main.py`) for the reconciler to end a lost one: 1203 s. The agent does not follow
 * that long: it follows for `COMMAND_FOLLOW_MS` (the backend's answer deadline plus a
 * margin, agent/src/tools/command.ts), then hands back the running operation for
 * `get_operation`.
 */
export const printRunPoll = {
  intervalMs: 1000,
  reattempts: 3,
  acceptingMs: 240_000,
  followMs: 3_600_000,
  operationFollowMs: 1_260_000,
  /**
   * #7276 — how long the page follows a printer command's 202 (`printerCommand`): past a
   * K-profile read's three tries and a write's wait, with room for a slow printer.
   */
  printerCommandFollowMs: 120_000,
}

/** #9479 — how often the batch print dialog reads a batch again while its Queue all runs. */
export const batchQueuePoll = { intervalMs: 1000 }

/**
 * How long the print dialog waits for one rack-algorithm save before counting it as
 * failed. Its saves go one at a time, so an unanswered one would otherwise hold every
 * later one back (#1086 review). Aborting only stops the browser waiting, so the server
 * bounds its database work well below this (`RACK_ALGORITHM_WRITE_TIMEOUT`, 5 s, #1129):
 * once a save reaches the store it commits or fails within twice that bound, one for
 * the pool wait and one for the write (#1264). Time before it reaches
 * the store is not bounded, so a save held up there can still land after the next one:
 * each save's version orders them (#1216), and the server refuses the older one.
 */
export const rackAlgorithmSave = { timeoutMs: 25_000 }

let lastRackAlgorithmVersion = 0
/**
 * #1216 — the version a rack-algorithm save is sent with: the clock, but never less than
 * one above the last, so it grows across saves, dialogs and page loads in this browser.
 * A count that started again at 1 on each load would be refused for good after a reload.
 */
export function nextRackAlgorithmVersion(): number {
  lastRackAlgorithmVersion = Math.max(Date.now(), lastRackAlgorithmVersion + 1)
  return lastRackAlgorithmVersion
}

/**
 * A new `request_id` for one deliberate Print (#470): the server keys the run on it, so
 * a retry of that press re-attaches to its run and the next press is a new print.
 * `getRandomValues`, not `randomUUID`, which only secure contexts have.
 */
export function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** ScadBuddy's 503 while Temporal has not yet answered a print's start (#1052). */
export const STILL_ACCEPTING = 'https://scadbuddy.dev/problems/command-still-accepting'
/** Temporal did not answer: nothing was started, or a start that reached it is unknown. */
export const TEMPORAL_UNAVAILABLE = 'https://scadbuddy.dev/problems/temporal-unavailable'

/**
 * The request never got ScadBuddy's own answer: the connection dropped (`send`'s
 * status 0), or a proxy in front answered 502/503/504/524 with a page of its own.
 * Or ScadBuddy answered that the same request is still being accepted, or that Temporal
 * may hold a start of it (`may_have_started`, review #1066 (10) 4): the same key follows it.
 */
function unanswered(caught: unknown): boolean {
  if (!(caught instanceof ApiError)) return false
  if (caught.problem.type === STILL_ACCEPTING) return true
  if (caught.problem.may_have_started === true) return true
  return caught.problem.type === UNANSWERED && [0, 502, 503, 504, 524].includes(caught.status)
}

/** `promise`, or a rejection with `signal`'s reason when it aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** `ms` of waiting that `signal` cuts short, rejecting with its reason. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * `attempt`, tried again while it goes unanswered: safe only for a request keyed to its run.
 * A still-accepting answer is re-sent for up to `acceptingMs`, unless `bounded`: then it
 * counts toward `reattempts` like any other, for a body too large to send that often.
 * With `finish`, `signal` aborting between re-sends sends once more, at once, instead of
 * giving up: the request may already hold a claim, and that answer names it (review #1066
 * 1.1). Still unanswered then, it gives up. `within` wraps each attempt.
 */
async function reattach<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal,
  { bounded = false, finish = false, within }: { bounded?: boolean; finish?: boolean; within?: Within } = {},
): Promise<T> {
  // Monotonic: the wall clock can step mid-wait (review #1066 (10)).
  const began = performance.now()
  let last = false
  for (let tries = 0; ; ) {
    try {
      return await (within ? within(attempt) : attempt())
    } catch (caught) {
      if (last || !unanswered(caught)) throw caught
      if (signal?.aborted) {
        if (!finish) throw caught
        last = true
        continue
      }
      const accepting = caught instanceof ApiError && caught.problem.type === STILL_ACCEPTING
      if (
        accepting && !bounded
          ? performance.now() - began >= printRunPoll.acceptingMs
          : tries++ >= printRunPoll.reattempts
      ) {
        throw caught
      }
      // The server's Retry-After paces a re-send it answered (review #1061 4a).
      const after = caught instanceof ApiError ? caught.problem.retry_after : undefined
      try {
        await wait(Math.max(printRunPoll.intervalMs, typeof after === 'number' ? after * 1000 : 0), signal)
      } catch (reason) {
        if (!finish) throw reason
        last = true
      }
    }
  }
}

/** #2340 — the Update a 202 `accepting` named is not known: send the request again, same key. */
export const COMMAND_RESEND = 'https://scadbuddy.dev/problems/command-resend'

function isAccepting(body: unknown): body is CommandAccepting {
  return typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'accepting'
}

/**
 * #2340 — a command sent with `Prefer: respond-async` (spec 2026-10-13): a 202
 * `accepting` is followed through its `follow_url` to the answer the route would have
 * given, instead of sending the request again every few seconds. A follow answered 409
 * `command-resend` (the Update was never kept, or a closing run rejected it) sends the
 * request again with its key. Followed for up to `acceptingMs`, as the re-sends were.
 * `signal` aborting sends one last follow at once, which names a claim already made.
 */
async function untilAccepted<T>(
  send: () => Promise<T | CommandAccepting>,
  signal?: AbortSignal,
  within?: Within,
): Promise<T> {
  const answer = await untilAnswered(
    send,
    (sent) => (isAccepting(sent) ? sent : undefined),
    // A POST (#2782 review): a render's follow makes its supersede, a change the
    // cross-site gate must see.
    (url) => request<T | CommandAccepting>(url, { method: 'POST' }),
    signal,
    within,
  )
  return answer as T
}

/**
 * `untilAccepted` over any answer shape: `pending` names the 202 `accepting` in an
 * answer, if it is one, and `follow` reads its `follow_url` (#2794: an operation's answer
 * keeps its status, since its own 202 is a different body).
 */
async function untilAnswered<A>(
  send: () => Promise<A>,
  pending: (answer: A) => CommandAccepting | undefined,
  follow: (url: string) => Promise<A>,
  signal?: AbortSignal,
  within?: Within,
): Promise<A> {
  const began = performance.now()
  let answer = await send()
  let last = false
  let followed = false
  for (let accepting = pending(answer); accepting; accepting = pending(answer)) {
    // The last follow after an abort named no claim yet: the abort it is, so a caller
    // that keeps a superseded action quiet still can (review #2805).
    if (last) throw signal?.reason
    if (performance.now() - began >= printRunPoll.acceptingMs) {
      throw new ApiError({
        type: STILL_ACCEPTING,
        title: 'Still starting',
        status: 503,
        detail: 'ScadBuddy is still starting this. It may start anyway.',
      })
    }
    // The server's `retry_after` is advisory here and not waited: the follow is itself
    // a long-poll that waits for the answer, so waiting first only delays it (review
    // #2849). The first follow goes at once; after
    // a follow that came back 202, `intervalMs` keeps a floor (review #2805).
    if (followed) {
      try {
        await wait(printRunPoll.intervalMs, signal)
      } catch {
        last = true
      }
    } else if (signal?.aborted) {
      last = true
    }
    followed = true
    const url = accepting.follow_url.startsWith(API_BASE)
      ? accepting.follow_url.slice(API_BASE.length)
      : accepting.follow_url
    try {
      // `finish`, as the POST's own re-send has: a follow in flight when the signal aborts
      // may have made the supersede's release, so an unanswered one is sent once more to
      // learn what it claimed, never dropped (#3576).
      answer = await reattach(() => follow(url), last ? undefined : signal, { finish: true, within })
    } catch (caught) {
      if (!(caught instanceof ApiError && caught.problem.type === COMMAND_RESEND)) throw caught
      answer = await send()
    }
  }
  return answer
}

/**
 * A Bambuddy write as an operation (#1053, spec 2026-10-01 §4.2): one `Idempotency-Key`
 * per call, which a re-send after an answer that never arrived keeps, so the server
 * answers it with the first outcome and does nothing twice. The route answers its own
 * body, or 202 with an operation still running, followed here through
 * `GET /operations/{id}` to that body, or to the problem the route would have answered.
 */
export async function command<T>(
  path: string,
  init: RequestInit = {},
  /** Where the operation is followed: the backend's, or the agent's own (`/ai/operations`, #1055). */
  operations = '/operations',
  /**
   * The press's key. A caller offering "Try again" after a failure passes the failed
   * attempt's, so the retry follows a start that may have happened rather than doing it
   * a second time; a new press gets a new one.
   */
  key: string = newRequestId(),
  /**
   * #4693 — told once the server accepted the command as an operation (its 202), before
   * it is followed: a refusal from its check comes before this, a slow run's end after.
   */
  onAccepted?: (operation: OperationAccepted) => void,
): Promise<T> {
  const signal = init.signal ?? undefined
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
    'Idempotency-Key': key,
    // #2794: the backend's operations answer a slow start 202 `accepting`, followed here;
    // the agent's own (`/ai/operations`) do not.
    ...(operations === '/operations' ? { Prefer: 'respond-async' } : {}),
  }
  type Answer = { status: number; body: T | OperationAccepted | CommandAccepting }
  const first = await untilAnswered<Answer>(
    () => reattach(() => requestWithStatus<T | OperationAccepted | CommandAccepting>(path, { ...init, headers }), signal),
    (answer) => (answer.status === 202 && isAccepting(answer.body) ? answer.body : undefined),
    (url) => requestWithStatus<T | OperationAccepted | CommandAccepting>(url, { method: 'POST' }),
    signal,
  )
  if (first.status === 202) onAccepted?.(first.body as OperationAccepted)
  return followOperation<T>(first as { status: number; body: T | OperationAccepted }, signal, operations)
}

/** #7276 P51 — the `type` of the problem `printerCommand` writes when it stops following a command that still runs. */
export const PRINTER_COMMAND_RUNNING = 'urn:scadbuddy:printer-command-running'

export interface PrinterCommandOptions {
  /**
   * The write's key: a new one per press, unless the press repeats a command that may still run
   * (P55: the panel passes that command's key, so the backend joins its run). A read sends none.
   */
  key?: string
  /** Told once, with the command's id, when the route answered 202: the command was sent and runs. */
  onWaiting?: (commandId: string) => void
  /** Stops the request and its follow (the panel closed, or its nozzle changed); the command itself is not stopped. */
  signal?: AbortSignal
}

/**
 * #7276 P44, P51 — a printer command over ScadBuddy's LAN link (backend `printers/native.py`
 * `command_response`). Its route answers 200 with its own model, or 202 `LanCommandPending`
 * while the printer is slow: that 202 is no operation and no result, so it is followed here at
 * `GET /printers/{id}/commands/{command_id}`, which answers the route's own model, or 202 while
 * the command runs. A write sends one `Idempotency-Key`, sent again unchanged after an answer
 * that never arrived, so the printer gets the command once. Past `printerCommandFollowMs` it
 * throws `PRINTER_COMMAND_RUNNING` with the `command_id`: the command may still reach the
 * printer, so a caller never sends it again under a new key.
 */
export async function printerCommand<T>(
  printerId: string,
  path: string,
  init: RequestInit = {},
  { key = newRequestId(), onWaiting, signal: stop }: PrinterCommandOptions = {},
): Promise<T> {
  const signal = stop ?? init.signal ?? undefined
  const write = (init.method ?? 'GET').toUpperCase() !== 'GET'
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
    ...(write ? { 'Idempotency-Key': key } : {}),
  }
  let answer = await reattach(() => requestWithStatus<T | LanCommandPending>(path, { ...init, headers, signal }), signal)
  const began = performance.now()
  let told = false
  while (answer.status === 202) {
    const commandId = (answer.body as LanCommandPending).workflow_id
    if (!told) {
      told = true
      onWaiting?.(commandId)
    }
    if (performance.now() - began >= printRunPoll.printerCommandFollowMs) {
      throw new ApiError({
        type: PRINTER_COMMAND_RUNNING,
        title: 'Still running',
        status: 202,
        detail: write
          ? 'The printer has not answered yet, and it may still take the command. Do not send it again: read the printer again in a minute to see whether it took.'
          : 'The printer has not answered yet. Read it again in a minute.',
        command_id: commandId,
      })
    }
    await wait(printRunPoll.intervalMs, signal)
    answer = await reattach(
      () => requestWithStatus<T | LanCommandPending>(`/printers/${seg(printerId)}/commands/${seg(commandId)}`, { signal }),
      signal,
    )
  }
  return answer.body as T
}

/**
 * A multipart upload as a command (#1054). XHR rather than `fetch`, which reports no
 * upload progress; a video runs to a gigabyte. `onProgress` gets the fraction sent, 0
 * to 1. `form` builds the body afresh for each re-send.
 */
export function uploadForm<T>(path: string, form: () => FormData, onProgress?: (fraction: number) => void): Promise<T> {
  // A command (#1054): one key for this upload, kept on a re-send after an answer
  // that never arrived, so the server adds the item once.
  const key = newRequestId()
  const send = () =>
    new Promise<{ status: number; body: T | OperationAccepted }>((resolve, reject) => {
      const body = form()
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${API_BASE}${path}`)
      xhr.setRequestHeader('Accept', 'application/json')
      xhr.setRequestHeader('Idempotency-Key', key)
      // #4975: the CSRF header `lib/requestHeader.ts` adds to every fetch; an XHR is not a fetch.
      xhr.setRequestHeader(REQUEST_HEADER, '1')
      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total)
      })
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({ status: xhr.status, body: JSON.parse(xhr.responseText) as T | OperationAccepted })
          return
        }
        reject(new ApiError(xhrProblem(xhr)))
      }
      // Like a dropped `fetch` (`send`): the server never answered, so the upload may
      // have landed, and `mayHaveRun` says so.
      xhr.onerror = () =>
        reject(
          new ApiError({
            type: UNANSWERED,
            title: 'The upload failed',
            status: 0,
            detail: 'The upload failed',
          }),
        )
      xhr.onabort = () =>
        reject(new ApiError({ title: 'The upload was cancelled', status: 0 }))
      xhr.send(body)
    })
  // Bounded: each re-send streams the whole file again, up to a gigabyte (review 3e final I2).
  return reattach(send, undefined, { bounded: true }).then((first) => followOperation<T>(first))
}

/**
 * A command's first answer to its end: the route's own body, or a 202's operation
 * followed through `GET /operations/{id}` to its result, or to the problem the route
 * would have answered.
 */
async function followOperation<T>(
  first: { status: number; body: T | OperationAccepted },
  signal?: AbortSignal,
  operations = '/operations',
): Promise<T> {
  if (first.status !== 202) return first.body as T
  return followRunning<T>(first.body as OperationAccepted, signal, operations)
}

/**
 * An operation from as it stands to its result, or to the problem it ended with. A read
 * that answers 503 (the server could not tell the operation's state, such as an inventory
 * read while Temporal is out of reach) says nothing of the operation: the follow keeps it
 * as it stands and reads again, within `operationFollowMs`.
 */
async function followRunning<T>(start: Operation, signal?: AbortSignal, operations = '/operations'): Promise<T> {
  let op = start
  const began = performance.now()
  while (op.status === 'running') {
    if (performance.now() - began >= printRunPoll.operationFollowMs) {
      throw new ApiError({
        type: OPERATION_UNFINISHED,
        title: 'Still running',
        status: 504,
        detail: `This is still running as operation ${op.id}. It may have been done anyway: check before trying again.`,
      })
    }
    await wait(printRunPoll.intervalMs, signal)
    const id = op.id
    try {
      op = await reattach(() => request<Operation>(`${operations}/${seg(id)}`, { signal }), signal)
    } catch (caught) {
      if (!(caught instanceof ApiError && caught.status === 503)) throw caught
    }
  }
  if (op.status === 'failed') {
    const error = op.error
    throw new ApiError({
      ...error?.extensions,
      type: error?.type,
      title: error?.title ?? 'Failed',
      status: error?.status ?? 500,
      detail: error?.detail ?? 'The operation ended without a result.',
    })
  }
  return (op.result ?? undefined) as T
}

/** The filament step's read: a Bambuddy printer, and (#3818) the registry printer beside it. */
export type FilamentsQuery = {
  printerId?: number | null
  /** #3818 — the registry printer, the one way to name a printer only the LAN reaches. */
  printer?: string | null
  plateId?: number
  allPlates?: boolean
  plateIds?: readonly number[]
}

function filamentSearch(query: FilamentsQuery): URLSearchParams {
  const search = choicesSearch(query.printerId, query.printer)
  if (query.plateId !== undefined) search.set('plate_id', String(query.plateId))
  if (query.allPlates) search.set('all_plates', 'true')
  for (const plate of query.plateIds ?? []) search.append('plate_ids', String(plate))
  return search
}

/**
 * `printer_id` names a Bambuddy printer; `printer` (#3818) a registry row, the one way to
 * name a printer only the LAN reaches. Both go out when both are known.
 */
function choicesSearch(printerId?: number | null, printer?: string | null): URLSearchParams {
  const search = new URLSearchParams()
  if (printerId !== null && printerId !== undefined) search.set('printer_id', String(printerId))
  if (printer) search.set('printer', printer)
  return search
}

/**
 * A print run to its end (#470, #742): POST `path` (an output's or a library file's
 * `/run`), then follow `GET /print/runs/{id}`. The server answers 202 with a run and
 * slices and queues in the background, since that takes longer than the proxies in
 * front wait. A repeat of the same request (the same `request_id`) is the same run, so
 * re-sending it after an answer that never arrived re-attaches to that run and never
 * queues a second print. `signal` stops following; the run itself goes on. `within`
 * (a traced action's) wraps each attempt at the POST, retries included; the polls are not.
 */
async function followPrintRun(
  path: string,
  body: PrintRunRequest,
  signal?: AbortSignal,
  within?: Within,
): Promise<PrintRunResult> {
  // A run no worker has picked up yet is a 202 to follow, not a 503 to re-POST (#2793).
  const send = () =>
    reattach(
      () =>
        request<PrintRun | CommandAccepting>(path, {
          method: 'POST',
          headers: { Prefer: 'respond-async' },
          body: JSON.stringify(body),
          signal,
        }),
      signal,
      { within },
    )
  let run = await untilAccepted<PrintRun>(send, signal, within)
  const began = performance.now()
  while (run.status === 'running') {
    if (performance.now() - began >= printRunPoll.followMs) {
      throw new ApiError({
        type: 'urn:scadbuddy:print-run-unfinished',
        title: 'Still preparing',
        status: 504,
        detail: 'ScadBuddy is still preparing this print after an hour. Check Bambuddy’s queue before printing it again.',
        // It may be queued by now: the dialog says to check before printing again.
        may_have_queued: true,
      })
    }
    await wait(printRunPoll.intervalMs, signal)
    const id = run.id
    run = await reattach(() => request<PrintRun>(`/print/runs/${seg(id)}`, { signal }), signal)
  }
  if (run.status === 'failed' || !run.result) {
    const error = run.error
    const detail = error?.detail ?? 'The print run ended without a result.'
    throw new ApiError({
      ...error?.extensions,
      // The problem's type, so the failure reads as a synchronous answer would have.
      type: error?.type,
      title: error?.title ?? 'Print failed',
      status: error?.status ?? 500,
      detail,
      // Whether the run had already tried to queue (a queue call that timed out, a
      // later plate failing after an earlier one was queued, or a run lost while
      // queueing): `mayHaveRun` reads it, so the dialog says to check the queue.
      may_have_queued: run.may_have_queued,
    })
  }
  return run.result
}

/**
 * Links a print ScadBuddy did not start to a model or a library file. A new model is made
 * first, as an operation; its result is the model, not the link, so the same request goes
 * again with the same key, which links the print to the model the key made. `field` is one
 * the link's answer has and a model lacks.
 */
async function linkPrint<T extends object>(path: string, body: PrintTargetRequest, field: keyof T & string): Promise<T> {
  const key = newRequestId()
  const send = () => command<T | ModelSummary | null>(path, { method: 'POST', body: JSON.stringify(body) }, '/operations', key)
  // An operation that succeeded with no result is not the link either (#5992).
  const linked = (answer: T | ModelSummary | null): answer is T => answer !== null && typeof answer === 'object' && field in answer
  const first = await send()
  if (linked(first)) return first
  const again = await send()
  if (linked(again)) return again
  throw new Error('The model was made, but the print was not linked to it: import it onto the model again.')
}

export const api = {
  // Flows (#1057): runs, and a person's answers and approvals for them. An answer or
  // a decision is an operation, keyed per call (`command`); a stale one is a 409
  // `stale-entry`.
  listFlowRuns: (query: { session?: string; definition_id?: string; order_id?: string; limit?: number } = {}) => {
    const params = new URLSearchParams()
    if (query.session) params.set('session', query.session)
    if (query.definition_id) params.set('definition_id', query.definition_id)
    if (query.order_id) params.set('order_id', query.order_id)
    if (query.limit) params.set('limit', String(query.limit))
    const search = params.toString()
    return request<FlowRun[]>(`/workflow-runs${search ? `?${search}` : ''}`)
  },

  getFlowRun: (id: string) => request<FlowRunView>(`/workflow-runs/${seg(id)}`),
  /** #2477: one of a run's images, from its blob route. */
  flowRunImageUrl: (id: string, name: string) => `${API_BASE}/workflow-runs/${seg(id)}/images/${seg(name)}`,

  answerFlowRun: (id: string, callId: string, answer: string) =>
    command<FlowDecided>(`/workflow-runs/${seg(id)}/answer`, {
      method: 'POST',
      body: JSON.stringify({ call_id: callId, answer }),
    }),

  /** #8062 — the open tasks at a place, for a code, or for the signed-in person; oldest first. `notify` lists the flows' notices only (#9889). */
  listTasks: (filter: { place?: string; code?: string; assignee?: 'me'; notify?: boolean; state?: 'open'; limit?: number }) => {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(filter)) if (value) params.set(name, String(value))
    const text = params.toString()
    return request<{ tasks: TaskQuestion[] }>(`/tasks${text ? `?${text}` : ''}`).then((body) => body.tasks)
  },

  /** #7364 — a flow prompt's task, its answer too. */
  getTask: (id: string) => request<Task>(`/tasks/${seg(id)}`),

  /**
   * #7364 — answers a prompt. `key` is the answer's own: an answer that may have landed is
   * sent again with it. A followed 202 ends without the task, so read `getTask` after it.
   */
  answerTask: (taskId: string, answer: Record<string, unknown>, key?: string) =>
    command<Task | { run_id: string; task_id: string; outcome: 'answered' }>(
      `/tasks/${seg(taskId)}/answer`,
      { method: 'POST', body: JSON.stringify({ answer }) },
      undefined,
      key,
    ),

  decideFlowRun: (id: string, callId: string, approved: boolean, reason?: string, proposalHash?: string, boundHash?: string) =>
    command<FlowDecided>(`/workflow-runs/${seg(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({
        call_id: callId,
        approved,
        ...(reason ? { reason } : {}),
        // #2482: approve a parent's proposal, exactly the one shown (its hash).
        ...(proposalHash ? { proposal: true, proposal_hash: proposalHash } : {}),
        // #4445: the printer the card named (its entry's `bound_hash`): another is refused.
        ...(boundHash ? { bound_hash: boundHash } : {}),
      }),
    }),

  /** #2482 — a run's one queue, from the agent: its own calls, its child sessions' and its grant request. */
  getFlowRunQueue: (id: string) => request<FlowRunQueue>(`/ai/flow-runs/${seg(id)}/queue`),

  /** #2482 — a parent's proposal beside the call it narrows (the person's only). */
  getFlowProposal: (id: string, callId: string) =>
    request<FlowProposal>(`/workflow-runs/${seg(id)}/proposals/${seg(callId)}`),

  // #2350 — the Flows tab: every registered flow version, one with its script, and a
  // run started from it. #2487: its editor's Save, check, completion, diff and restore.
  // #2485: archived and deleted flows too with `archived`.
  listFlows: ({ archived = false }: { archived?: boolean } = {}) =>
    request<FlowSummary[]>(`/workflows${archived ? '?archived=true' : ''}`),

  /** #2485 — archive a flow (every version): hidden, and never started until unarchived. */
  archiveFlow: (name: string) => request<FlowState>(`/workflows/names/${seg(name)}/archive`, { method: 'POST' }),
  unarchiveFlow: (name: string) => request<FlowState>(`/workflows/names/${seg(name)}/unarchive`, { method: 'POST' }),
  /** #2485 — a commit removing the flow's script; its history keeps every version, and a restore brings it back. */
  deleteFlow: (name: string, message?: FlowCommitMessage) =>
    request<FlowState>(`/workflows/names/${seg(name)}`, {
      method: 'DELETE',
      ...(message ? { body: JSON.stringify(message) } : {}),
    }),
  /** #3186 — a flow's display name and description: one commit of `flow.json`, not a version. */
  updateFlowDetails: (name: string, body: FlowDetailsUpdate) =>
    request<FlowDetails>(`/workflows/names/${seg(name)}`, { method: 'PATCH', body: JSON.stringify(body) }),

  /**
   * One flow's versions, newest first: the one place the page reads them from, its git
   * history (#2503). `GET /workflows` lists only each name's newest version.
   */
  listFlowVersions: (name: string) => request<FlowVersion[]>(`/workflows/names/${seg(name)}/versions`),

  getFlow: (id: string) => request<FlowDefinition>(`/workflows/${seg(id)}`),

  /** #2487 — the editor's Save: a new version (a commit), never an edit. A 422 lists `problems`. */
  registerFlow: (body: FlowRegister) =>
    request<FlowDefinition>('/workflows', { method: 'POST', body: JSON.stringify(body) }),

  /** The check a registration runs, storing nothing; with the inputs schema it would be saved with (#2483). */
  checkFlowScript: (script: string, signal?: AbortSignal, inputsSchema?: Record<string, unknown> | null) =>
    request<FlowScriptCheck>('/workflow-script/check', {
      method: 'POST',
      body: JSON.stringify(inputsSchema ? { script, inputs_schema: inputsSchema } : { script }),
      signal,
    }),

  /** What the editor completes: the host functions the check uses, and the manifest's tools.
   * With a flow's inputs schema, `inputs()` and its `FlowInputs` too (#2651). */
  getFlowHostFunctions: (inputsSchema?: Record<string, unknown> | null) =>
    inputsSchema
      ? request<FlowHostInterface>('/workflow-script/host-functions', {
          method: 'POST',
          body: JSON.stringify({ inputs_schema: inputsSchema }),
        })
      : request<FlowHostInterface>('/workflow-script/host-functions'),

  getFlowVersionSource: (name: string, commit: string) =>
    requestText(`/workflows/names/${seg(name)}/versions/${seg(commit)}/source`),

  /** A new version with the script at `commit`: a new commit, type-checked first. */
  restoreFlowVersion: (name: string, commit: string, message?: FlowCommitMessage) =>
    request<FlowDefinition>(`/workflows/names/${seg(name)}/versions/${seg(commit)}/restore`, {
      method: 'POST',
      ...(message ? { body: JSON.stringify(message) } : {}),
    }),

  /**
   * A start is keyed per press: a re-send after an answer that never arrived reaches the same run.
   * `options.grant` (#2481) is approved as sent; `options.inputs` (#2483) are the run's typed
   * inputs, and a 422 `flow-inputs` lists the ones that do not fit.
   */
  startFlowRun: (id: string, key: string = newRequestId(), options: FlowRunOptions = {}) =>
    reattach(() =>
      request<FlowRunStarted>(`/workflows/${seg(id)}/runs`, {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        body: JSON.stringify(options),
      }),
    ),

  // #2481 — a run's grant: a person approves a requested one (as asked, or edited),
  // declines it, or revokes one. Each is final; a second answers 409 `flow-grant-state`.
  approveFlowGrant: (id: string, spec?: FlowGrantSpec) =>
    request<FlowGrantView>(`/workflow-runs/${seg(id)}/grant/approve`, {
      method: 'POST',
      body: JSON.stringify(spec ? { spec } : {}),
    }),
  declineFlowGrant: (id: string) =>
    request<FlowGrantView>(`/workflow-runs/${seg(id)}/grant/decline`, { method: 'POST' }),
  revokeFlowGrant: (id: string) =>
    request<FlowGrantView>(`/workflow-runs/${seg(id)}/grant/revoke`, { method: 'POST' }),

  // #2484 — flow triggers: a schedule or an event that starts runs of a pinned version,
  // as whoever made it. A standing grant is approved as sent from here; only a person
  // approves or declines an agent's.
  /** The newest 200, the route's most. */
  listFlowTriggers: (name?: string) =>
    request<FlowTrigger[]>(`/flow-triggers?limit=200${name ? `&name=${encodeURIComponent(name)}` : ''}`),
  getFlowTrigger: (id: string) => request<FlowTrigger>(`/flow-triggers/${seg(id)}`),
  createFlowTrigger: (body: FlowTriggerCreate) =>
    request<FlowTrigger>('/flow-triggers', { method: 'POST', body: JSON.stringify(body) }),
  updateFlowTrigger: (id: string, body: FlowTriggerUpdate) =>
    request<FlowTrigger>(`/flow-triggers/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  pauseFlowTrigger: (id: string) => request<FlowTrigger>(`/flow-triggers/${seg(id)}/pause`, { method: 'POST' }),
  resumeFlowTrigger: (id: string) => request<FlowTrigger>(`/flow-triggers/${seg(id)}/resume`, { method: 'POST' }),
  deleteFlowTrigger: (id: string) => request<void>(`/flow-triggers/${seg(id)}`, { method: 'DELETE' }),
  /** `seen` is the trigger's as it was shown: the server refuses (409) when it changed since. */
  attachFlowTriggerGrant: (id: string, spec: FlowGrantSpec, seen: string) =>
    request<FlowStandingGrant>(`/flow-triggers/${seg(id)}/grant`, {
      method: 'POST',
      body: JSON.stringify({ spec, seen }),
    }),
  approveFlowTriggerGrant: (id: string, seen: string, spec?: FlowGrantSpec) =>
    request<FlowStandingGrant>(`/flow-triggers/${seg(id)}/grant/approve`, {
      method: 'POST',
      body: JSON.stringify(spec ? { spec, seen } : { seen }),
    }),
  declineFlowTriggerGrant: (id: string) =>
    request<FlowStandingGrant>(`/flow-triggers/${seg(id)}/grant/decline`, { method: 'POST' }),
  revokeFlowTriggerGrant: (id: string) =>
    request<FlowStandingGrant>(`/flow-triggers/${seg(id)}/grant/revoke`, { method: 'POST' }),
  /** #6399 — every run and trigger grant waiting for a person's decision, the oldest first. */
  flowGrantRequests: () => request<FlowGrantRequests>('/flow-grant-requests'),

  /** Forgets a run: its payload key, its workflow (stopped if open) and its row. */
  deleteFlowRun: (id: string) => request<void>(`/workflow-runs/${seg(id)}`, { method: 'DELETE' }),

  getFlowResetPoints: (id: string) => request<FlowResetPoints>(`/workflow-runs/${seg(id)}/reset-points`),

  previewFlowReset: (id: string, eventId: number) =>
    request<FlowResetPreview>(`/workflow-runs/${seg(id)}/reset-preview?event_id=${eventId}`),

  /** Pinned to the preview the person saw: a 409 `flow-reset-changed` carries the new one. */
  resetFlowRun: (id: string, preview: Pick<FlowResetPreview, 'event_id' | 'as_of_event_id' | 'workflow_run_id'>) =>
    command<FlowReset>(`/workflow-runs/${seg(id)}/reset`, {
      method: 'POST',
      body: JSON.stringify({
        event_id: preview.event_id,
        as_of_event_id: preview.as_of_event_id,
        workflow_run_id: preview.workflow_run_id,
      }),
    }),

  listModels: () => request<ModelSummary[]>('/models'),

  /**
   * #2290 — one page of the catalogue, searched, filtered and sorted on the server.
   * `total` is how many models the filters select (`X-Total-Count`).
   */
  listModelsPage: async (
    filters: ModelFilters,
    page: { limit?: number; after?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: ModelSummary[]; total: number }> => {
    // Tags no model can carry all of select none, and GET /models would refuse them.
    if (unmatchable(filters.tags)) return { items: [], total: 0 }
    const query = modelFilterParams(filters)
    query.set('sort', filters.sort)
    if (page.limit !== undefined) query.set('limit', String(page.limit))
    if (page.after !== undefined) query.set('after', page.after)
    const response = await send(`${API_BASE}/models?${query}`, { headers: { Accept: 'application/json' }, signal })
    if (!response.ok) throw new ApiError(await readProblem(response))
    const items = (await response.json()) as ModelSummary[]
    return { items, total: Number(response.headers.get('X-Total-Count') ?? items.length) }
  },

  /**
   * The first `size` models `filters` select, read in pages of at most
   * `MODELS_PAGE_LIMIT` (the backend's `MAX_PAGE_LIMIT`), each after the last: a window
   * past the cap asked for in one read answers 422 (#5289 review). A chunk whose `after`
   * went away (409) reads the window again from the top, once; `signal` stops it
   * between chunks (#5292 review).
   */
  listModelsWindow: async (
    filters: ModelFilters,
    size: number,
    signal?: AbortSignal,
  ): Promise<{ items: ModelSummary[]; total: number }> => {
    const read = async (): Promise<{ items: ModelSummary[]; total: number }> => {
      const items: ModelSummary[] = []
      let total = 0
      while (items.length < size) {
        signal?.throwIfAborted()
        const limit = Math.min(MODELS_PAGE_LIMIT, size - items.length)
        const page = await api.listModelsPage(filters, { limit, after: items.at(-1)?.slug }, signal)
        items.push(...page.items)
        total = page.total
        if (page.items.length < limit) break
      }
      return { items, total }
    }
    try {
      return await read()
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) return await read()
      throw cause
    }
  },

  /** #2290 — how many models `filters` select, of how many, and their tags' counts. */
  modelFacets: async (filters: Omit<ModelFilters, 'sort'>, signal?: AbortSignal): Promise<ModelFacets> => {
    if (!unmatchable(filters.tags)) {
      return await request<ModelFacets>(`/model-facets?${modelFilterParams(filters)}`, { signal })
    }
    // None selected: only the whole catalogue's count is asked for, and each tag is at 0.
    const every = await request<ModelFacets>(`/model-facets?${modelFilterParams({ ...filters, tags: [] })}`, {
      signal,
    })
    return { total: every.total, matched: 0, tags: [...new Set(filters.tags)].map((tag) => ({ tag, count: 0 })) }
  },

  getModel: (slug: string) => request<ModelSummary>(`/models/${seg(slug)}`),

  /** #2146 — a library file (or an output) opened as an editable mesh model, named `name`. */
  createMeshModel: (body: MeshModelCreate) =>
    command<ModelSummary>('/models/from-mesh', { method: 'POST', body: JSON.stringify(body) }),

  /**
   * `extras` are the other files of a bundled model's directory (#179). `filename`
   * renames the source on the wire, because the server takes the slug from it: a
   * dropped `models/<slug>/` sends `model.scad`, which would otherwise become `model`.
   */
  uploadModel: (file: File, extras: UploadExtras = {}) => {
    const body = new FormData()
    body.append('file', file, extras.filename ?? file.name)
    if (extras.meta) body.append('meta', extras.meta)
    if (extras.thumbnail) body.append('thumbnail', extras.thumbnail)
    if (extras.readme) body.append('readme', extras.readme)
    return command<ModelSummary>('/models', { method: 'POST', body })
  },

  /**
   * #4703 — an uploaded 3MF or STL opened as an editable mesh model
   * (`POST /models/from-mesh/upload`); its type is its name's extension.
   */
  createMeshModelFromUpload: (file: File, name?: string) => {
    const body = new FormData()
    body.append('file', file, file.name)
    if (name) body.append('name', name)
    return command<ModelSummary>('/models/from-mesh/upload', { method: 'POST', body })
  },

  /** Multipart with a `file` part, like the output thumbnail PUT. */
  setThumbnail: (slug: string, png: Blob) => {
    const body = new FormData()
    body.append('file', png, 'thumbnail.png')
    return command<ModelSummary>(`/models/${seg(slug)}/thumbnail`, { method: 'PUT', body })
  },

  /**
   * #5475 — an image into the template's `images/` folder, for its README, as one
   * revision. The answer's `path` is what the README links: `images/<name>`.
   */
  addReadmeImage: (slug: string, file: File) => {
    const body = new FormData()
    body.append('file', file, file.name)
    return command<ReadmeImage>(`/models/${seg(slug)}/images`, { method: 'POST', body })
  },

  /**
   * Removes the model's own thumbnail. The record that comes back may still have one:
   * a generated model falls back to its first output's plate image.
   */
  removeThumbnail: (slug: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/thumbnail`, { method: 'DELETE' }),

  /** The README's Markdown, or null when the model has none. */
  getReadme: async (slug: string): Promise<string | null> => {
    try {
      return await requestText(`/models/${seg(slug)}/readme`)
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) return null
      throw caught
    }
  },

  setReadme: (slug: string, content: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/readme`, {
      method: 'PUT',
      body: JSON.stringify({ content }),
    }),

  removeReadme: (slug: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/readme`, { method: 'DELETE' }),

  /** The template's shipped presets, then the ones saved on it. */
  listPresets: (slug: string) => request<ParamPreset[]>(`/models/${seg(slug)}/presets`),

  createPreset: (slug: string, body: ParamPresetCreate) =>
    command<ParamPreset>(`/models/${seg(slug)}/presets`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updatePreset: (slug: string, id: string, body: ParamPresetUpdate) =>
    command<ParamPreset>(`/models/${seg(slug)}/presets/${seg(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  /** Copies any preset, shipped or saved, to a new saved one with the same values. */
  duplicatePreset: (slug: string, id: string, body: ParamPresetDuplicate) =>
    command<ParamPreset>(`/models/${seg(slug)}/presets/${seg(id)}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deletePreset: (slug: string, id: string) =>
    request<void>(`/models/${seg(slug)}/presets/${seg(id)}`, { method: 'DELETE' }),

  /** The pasted-source twin of `uploadModel`: same route, JSON body, same code path. */
  createModelFromSource: (body: PastedSource) =>
    command<ModelSummary>('/models', { method: 'POST', body: JSON.stringify(body) }),

  /** #153 — fetched on the server, then created through the same path as a paste. */
  importModel: (body: UrlImport) =>
    command<ModelSummary>('/models/import', { method: 'POST', body: JSON.stringify(body) }),

  /** #8585 — whether Bambuddy can download from MakerWorld; 409 when no Bambuddy is configured. */
  makerworldStatus: () => request<MakerWorldStatus>('/makerworld/status'),

  /** #8585 — a MakerWorld link's design and print profiles, read by Bambuddy. Downloads nothing. */
  makerworldResolve: (url: string) =>
    request<MakerWorldResolved>('/makerworld/resolve', { method: 'POST', body: JSON.stringify({ url }) }),

  /** #8585 — import one profile's 3MF into the library, followed as an operation until it ends. */
  makerworldImport: (body: MakerWorldImportRequest, key?: string) =>
    command<MakerWorldImported>('/makerworld/import', { method: 'POST', body: JSON.stringify(body) }, '/operations', key),

  getSource: (slug: string) => requestText(`/models/${seg(slug)}/source`),

  /**
   * Replaces the source as one revision in the model's history, named by `message`
   * when given. Parse-checked server-side unless `force`. With `base`, the version the
   * edit was made against, a model that has moved past it is a 409 whose `current`
   * names where it is now, and nothing is written (#1054).
   */
  replaceSource: (slug: string, source: string, force = false, message?: string, base?: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/source`, {
      method: 'PUT',
      body: JSON.stringify({ source, force, message: message ?? null, base: base ?? null }),
    }),

  /**
   * Parse-only: runs OpenSCAD over the source and saves nothing. `slug` names the
   * model the source belongs to, so its `include` of a sibling file resolves against
   * that model's directory instead of an empty one.
   *
   * `signal` matters here: the server runs these checks under its own small
   * concurrency budget, so a superseded keystroke's check must be abandoned on the
   * wire rather than merely ignored on arrival — otherwise it holds a permit the
   * check the user is waiting for needs.
   */
  checkSource: (source: string, slug?: string, signal?: AbortSignal) =>
    request<SourceCheck>('/models/check', {
      method: 'POST',
      body: JSON.stringify({ source, slug: slug ?? null }),
      signal,
    }),

  /** Metadata: name, description, tags. Libraries have their own routes below. */
  updateModel: (slug: string, patch: ModelPatch) =>
    command<ModelSummary>(`/models/${seg(slug)}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  /** #156 — a new template of mine copied from `slug`, recording it as `upstream`. */
  duplicateModel: (slug: string, name: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/duplicate`, {
      method: 'POST',
      body: JSON.stringify({ name } satisfies DuplicateRequest),
    }),

  /**
   * 409 while duplicates track it (see `trackingDuplicates`); `force` deletes it anyway.
   * #5371 — `deleteInboxCopies` also trashes its outputs' copies in ScadBuddy's own library
   * (each copy still filed under the template's folder, and the per-print copies with their
   * slices), refused with 409 while one of their print runs is open. Never Bambuddy's inbox.
   */
  deleteModel: (slug: string, force = false, deleteInboxCopies = false) => {
    const query = new URLSearchParams()
    if (force) query.set('force', 'true')
    if (deleteInboxCopies) query.set('delete_inbox_copies', 'true')
    const search = query.size ? `?${query.toString()}` : ''
    return command<unknown>(`/models/${seg(slug)}${search}`, { method: 'DELETE' }).then(() => undefined)
  },

  /** #157 — a duplicate's upstream: its state, and on `update` the merge it would make. */
  getUpstream: (slug: string) => request<UpstreamStatus>(`/models/${seg(slug)}/upstream`),

  /** A conflicted merge answers 409 with `merged` and `merge_base` and writes nothing. */
  mergeUpstream: (slug: string) =>
    command<UpstreamMerge>(`/models/${seg(slug)}/upstream/merge`, { method: 'POST' }),

  dismissUpstream: (slug: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/upstream/dismiss`, { method: 'POST' }),

  detachUpstream: (slug: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/upstream/detach`, { method: 'POST' }),

  /**
   * Saves the resolution of a conflicted upstream merge: the same write as
   * `replaceSource`, which also advances the duplicate's `base` to `mergeBase`.
   */
  resolveUpstreamMerge: (slug: string, source: string, mergeBase: string, force = false) =>
    command<ModelSummary>(`/models/${seg(slug)}/source?merge_base=${seg(mergeBase)}`, {
      method: 'PUT',
      body: JSON.stringify({ source, force, message: null }),
    }),

  /** #1290 — the model's `.scad` files, `model.scad` first (`GET /models/{slug}/files`). */
  listSourceFiles: (slug: string) => request<SourceFile[]>(`/models/${seg(slug)}/files`),

  /**
   * #1290 — writes a `.scad` file beside `model.scad` as one revision. With `base`, a
   * 409 naming the `current` revision when the model has moved on since, writing
   * nothing. `model.scad` itself is written with `replaceSource`.
   */
  writeSourceFile: (slug: string, name: string, content: string, base?: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/files/${seg(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ content, message: null, base: base ?? null }),
    }),

  /** #1290 — removes a `.scad` file beside `model.scad` as one revision. */
  deleteSourceFile: (slug: string, name: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/files/${seg(name)}`, { method: 'DELETE' }),


  /**
   * The `v` param is only there to change the URL when the image does: an `<img>`
   * already on the page does not refetch the same URL. It joins the model's
   * revision (a thumbnail set or removed is a commit) with where the image comes
   * from and, for the output fallback, which output -- that fallback moves with no
   * commit when the covering output is deleted or another becomes the first (#179)
   * -- and, for the default-render preview, which render, as a re-render after a
   * source edit is a new image with no commit of its own.
   */
  modelThumbnailUrl: (model: ThumbnailKeyed) => {
    const key = [
      model.version,
      model.thumbnail_source,
      model.thumbnail_output_id,
      model.thumbnail_preview_id,
    ]
      .map((part) => part ?? '')
      .join('.')
    return `${API_BASE}/models/${seg(model.slug)}/thumbnail${key === '...' ? '' : `?v=${seg(key)}`}`
  },

  /** #274 — one image or video of a template. Its id never changes its contents. */
  mediaUrl: (slug: string, item: Pick<MediaView, 'id'>) =>
    `${API_BASE}/models/${seg(slug)}/media/${seg(item.id)}`,

  /** #274 — a video's poster image, or undefined when the item has none. */
  mediaPosterUrl: (slug: string, item: Pick<MediaView, 'id' | 'poster'>) =>
    item.poster ? `${API_BASE}/models/${seg(slug)}/media/${seg(item.id)}/poster` : undefined,

  /**
   * #624 — a small copy of an image or of a video's poster, for a strip of
   * thumbnails; undefined for a video with no poster, which has none. It is
   * cached as `immutable`, so the URL carries the thumbnail version (#1424).
   * `card` asks for a larger copy, sized for a catalogue card's cover (#1034).
   */
  mediaThumbnailUrl: (slug: string, item: Pick<MediaView, 'id' | 'kind' | 'poster'>, size?: 'card') =>
    item.kind === 'video' && !item.poster
      ? undefined
      : `${API_BASE}/models/${seg(slug)}/media/${seg(item.id)}/thumbnail?v=${MEDIA_THUMBNAIL_VERSION}${size ? `&size=${size}` : ''}`,

  /**
   * #274 — adds an image or video as the template's last item. XHR rather than
   * `fetch`, which reports no upload progress; a video runs to a gigabyte.
   * `onProgress` gets the fraction sent, 0 to 1.
   */
  uploadMedia: (
    slug: string,
    file: File,
    options: { caption?: string; poster?: File } = {},
    onProgress?: (fraction: number) => void,
  ): Promise<ModelSummary> =>
    uploadForm<ModelSummary>(
      `/models/${seg(slug)}/media`,
      () => {
        const body = new FormData()
        body.append('file', file)
        if (options.caption) body.append('caption', options.caption)
        if (options.poster) body.append('poster', options.poster)
        return body
      },
      onProgress,
    ),

  patchMedia: (slug: string, id: string, caption: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/media/${seg(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ caption }),
    }),

  /** `ids` names every item once, in the new order; the first is the cover. */
  reorderMedia: (slug: string, ids: string[]) =>
    command<ModelSummary>(`/models/${seg(slug)}/media/order`, {
      method: 'PUT',
      body: JSON.stringify({ ids }),
    }),

  /**
   * #722 — makes `id` the cover: a template of mine's is moved to the front; a
   * built-in's is a choice of its own (`media_cover`), and null goes back to the one
   * it ships.
   */
  setMediaCover: (slug: string, id: string | null) =>
    command<ModelSummary>(`/models/${seg(slug)}/media/cover`, {
      method: 'PUT',
      body: JSON.stringify({ id }),
    }),

  deleteMedia: (slug: string, id: string) =>
    command<ModelSummary>(`/models/${seg(slug)}/media/${seg(id)}`, { method: 'DELETE' }),

  /**
   * #204 — stores an SVG, PNG, STL, 3MF or OBJ for a `// file` parameter (#959). The answer's `id` (the
   * SHA-256 of what the server kept) is the value the render takes.
   */
  uploadAsset: (slug: string, file: File) => {
    const body = new FormData()
    body.append('file', file)
    return command<Asset>(`/models/${seg(slug)}/assets`, { method: 'POST', body })
  },

  getAsset: (slug: string, id: string) =>
    request<Asset>(`/models/${seg(slug)}/assets/${seg(id)}`),

  /** #296 — the upload store's size against its caps, for Settings. */
  getAssetUsage: () => request<AssetUsage>('/assets/usage'),
  getStoreUsage: () => request<StoreUsage>('/store/usage'),
  /** #4974 — how far the off-box git remote is behind the model and flow history. */
  getGitRemote: () => request<GitRemoteStatus>('/settings/git-remote'),
  /** #4975 — whether this browser is signed in, and whether it can be (spec 2026-11-01 §5.1). */
  getAuthSession: () => request<AuthSessionView>('/auth/session'),
  logout: () => request<LogoutResult>('/auth/logout', { method: 'POST' }),
  listAuthSessions: () => request<AuthSessionInfo[]>('/auth/sessions'),
  revokeAuthSession: (id: string) => request<void>(`/auth/sessions/${seg(id)}`, { method: 'DELETE' }),
  revokeAllAuthSessions: () => request<RevokedSessions>('/auth/sessions/revoke-all', { method: 'POST' }),
  getLoginConfig: () => request<LoginConfigView>('/auth/config'),
  putLoginConfig: (body: LoginConfigUpdate) =>
    request<LoginConfigView>('/auth/config', { method: 'PUT', body: JSON.stringify(body) }),
  testLoginConfig: () => request<LoginDiscoveryReport>('/auth/config/test', { method: 'POST' }),
  listServiceCredentials: () => request<ServiceCredentialView[]>('/auth/service-credentials'),
  rotateServiceCredential: (caller: LegacyCaller) =>
    request<ServiceCredentialView[]>('/auth/service-credentials/rotate', {
      method: 'POST',
      body: JSON.stringify({ caller }),
    }),
  revokeServiceCredential: (id: string) =>
    request<ServiceCredentialView[]>(`/auth/service-credentials/${seg(id)}`, { method: 'DELETE' }),
  revokePodServiceCredentials: (podUid: string) =>
    request<ServiceCredentialView[]>(`/auth/service-credentials/pods/${seg(podUid)}`, { method: 'DELETE' }),
  listServiceCallers: () => request<ServiceCallerView[]>('/auth/service-callers'),
  suspendServiceCaller: (caller: ServiceCaller) =>
    request<ServiceCallerView[]>(`/auth/service-callers/${seg(caller)}/suspension`, { method: 'PUT' }),
  resumeServiceCaller: (caller: ServiceCaller) =>
    request<ServiceCallerView[]>(`/auth/service-callers/${seg(caller)}/suspension`, { method: 'DELETE' }),
  listAccessTokens: () => request<AccessTokenView[]>('/auth/access-tokens'),
  createAccessToken: (body: AccessTokenCreate) =>
    request<AccessTokenCreated>('/auth/access-tokens', { method: 'POST', body: JSON.stringify(body) }),
  revokeAccessToken: (id: string) => request<void>(`/auth/access-tokens/${seg(id)}`, { method: 'DELETE' }),

  assetContentUrl: (slug: string, id: string) =>
    `${API_BASE}/models/${seg(slug)}/assets/${seg(id)}/content`,

  /** A PNG of an uploaded STL, 3MF or OBJ (#959); an image is its own picture. */
  assetPreviewUrl: (slug: string, id: string) =>
    `${API_BASE}/models/${seg(slug)}/assets/${seg(id)}/preview`,

  /**
   * A sample file the template ships beside its source (a `file` parameter's
   * `samples`), at `version` when customizing an older revision.
   */
  sampleContentUrl: (slug: string, name: string, version?: string) =>
    `${API_BASE}/models/${seg(slug)}/samples/${seg(name)}${version ? `?version=${seg(version)}` : ''}`,

  /** The editor's openscad-lsp socket: a saved model's directory, or a scratch one. */
  languageServerPath: (slug?: string) =>
    slug ? `${API_BASE}/models/${seg(slug)}/lsp` : `${API_BASE}/lsp`,

  /**
   * #185 — the text of a file a go-to-definition lands in: beside the model, or in a
   * library it pins (`GET /models/{slug}/files/{path}`, `…/libraries/{name}/files/{path}`).
   */
  getDefinitionFile: (slug: string, file: DefinitionFile) => {
    const path = file.path.split('/').map(seg).join('/')
    const base = `/models/${seg(slug)}`
    if (!file.library) return requestText(`${base}/files/${path}`)
    const commit = file.commit ? `?commit=${seg(file.commit)}` : ''
    return requestText(`${base}/libraries/${seg(file.library)}/files/${path}${commit}`)
  },

  /** A `version` reads that revision's schema, and its `ui`, instead of the model's current one. */
  getSchema: (slug: string, version?: string): Promise<CustomizerSchema | RevisionSchema> =>
    version
      ? request<RevisionSchema>(`/models/${seg(slug)}/versions/${seg(version)}/schema`)
      : request<CustomizerSchema>(`/models/${seg(slug)}/schema`),

  listVersions: (slug: string) => request<ModelVersion[]>(`/models/${seg(slug)}/versions`),

  /** `base` omitted diffs against the revision's parent. */
  getVersionDiff: (slug: string, version: string, base?: string) =>
    request<VersionDiff>(
      `/models/${seg(slug)}/versions/${seg(version)}/diff${base ? `?base=${seg(base)}` : ''}`,
    ),

  restoreVersion: (slug: string, version: string) =>
    command<ModelVersion>(`/models/${seg(slug)}/versions/${seg(version)}/restore`, {
      method: 'POST',
    }),

  /**
   * `version` renders an old revision without restoring it ("Customize this version").
   * `supersedes` names the job this render replaces: the server drops it if no worker
   * has started it yet. Refused (503 + `Retry-After`) only when the server sets
   * SCADBUDDY_RENDER_QUEUE_MAX and that many renders already wait. `signal` (a superseded
   * preview) stops the re-sends after one more, sent at once: the request may already
   * hold a claim on a job, and that answer names the job the next render supersedes. A
   * request already sent is never aborted, for the same reason. Unanswered even then, the
   * claim is left to the render it made, which runs to its end (review #1066 1.1).
   * `requestId` is the `Idempotency-Key`: a caller that sends the render again itself
   * passes the same one, so the server counts every send as one claim (review #1066 (7) 3).
   */
  render: (
    slug: string,
    inputs: JsonObject,
    version?: string,
    supersedes?: string,
    signal?: AbortSignal,
    requestId: string = newRequestId(),
  ) => {
    // One `Idempotency-Key` (#1053): the server counts a re-send as this one request's
    // claim. A start still accepting is answered 202 and its Update followed (#2340).
    const headers = { 'Idempotency-Key': requestId, Prefer: 'respond-async' }
    const send = () =>
      reattach(
        () =>
          request<RenderAccepted | CommandAccepting>(`/models/${seg(slug)}/render`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              inputs,
              version: version ?? null,
              ...(supersedes ? { supersedes } : {}),
            }),
          }),
        signal,
        { finish: true },
      )
    return untilAccepted<RenderAccepted>(send, signal)
  },

  getJob: (jobId: string) => request<Job>(`/jobs/${seg(jobId)}`),

  /**
   * #4968 — withdraw this page's claim on a render: the last claim withdrawn cancels it.
   * A command, so a re-send after a lost answer withdraws once. Answers the job as it now
   * stands (a settled one unchanged).
   */
  withdrawJob: (jobId: string) => command<Job>(`/jobs/${seg(jobId)}/withdraw`, { method: 'POST' }),

  previewUrl: (jobId: string) => `${API_BASE}/jobs/${seg(jobId)}/preview.glb`,

  /** The job's preview drawn from a named view (`GET /jobs/{id}/views/{view}.png`), at the route's own size. */
  jobViewUrl: (jobId: string, view: JobView = 'iso') => `${API_BASE}/jobs/${seg(jobId)}/views/${view}.png`,

  /**
   * #1289 — the job drawn once per colour (`GET /jobs/{id}/colours.png`): the grid, and
   * its tiles' colours row by row with the grid's width, from the route's own headers.
   */
  getJobColours: async (jobId: string, view: string, signal?: AbortSignal): Promise<ColourBreakdown> => {
    const response = await send(`${API_BASE}/jobs/${seg(jobId)}/colours.png?view=${encodeURIComponent(view)}`, {
      headers: { Accept: 'image/png' },
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) throw new ApiError(await readProblem(response))
    const colours = (response.headers.get('X-ScadBuddy-Colours') ?? '').split(',').filter(Boolean)
    const columns = Number(response.headers.get('X-ScadBuddy-Colour-Columns'))
    if (colours.length === 0 || !Number.isInteger(columns) || columns < 1) {
      throw new ApiError({ title: 'The colour breakdown came without its legend', status: response.status })
    }
    return { image: await response.blob(), colours, columns }
  },

  /** A file under a template's `ui/` (spec 2026-09-27 §4.1): pinned by revision when there is one. */
  uiFileUrl: (slug: string, version: string | undefined, path: string) =>
    `${API_BASE}/models/${seg(slug)}${version ? `/versions/${seg(version)}` : ''}/ui/${path
      .split('/')
      .map(seg)
      .join('/')}`,

  /**
   * spec 2026-09-27 §7 — objects from saved outputs onto plates again; poll the job.
   * #2280 — sent again with one `Idempotency-Key` while the server is still accepting
   * its start, as a render is, so a slow start is followed rather than failed. An
   * aborted `signal` (a closed dialog) stops the re-sends.
   */
  arrangeOutputs: (body: ArrangeRequest, signal?: AbortSignal, requestId: string = newRequestId()) => {
    const headers = { 'Idempotency-Key': requestId }
    return reattach(
      () => request<Job>('/outputs/arrange', { method: 'POST', headers, body: JSON.stringify(body) }),
      signal,
    )
  },

  /**
   * #902 — re-render an output saved before Arrange; poll the job, then the output's
   * `backfill`. #2280 — its render is started like any other, so it is sent again with
   * the same key while the server is still accepting it, until `signal` aborts.
   */
  backfillOutput: (outputId: string, signal?: AbortSignal, requestId: string = newRequestId()) => {
    const headers = { 'Idempotency-Key': requestId }
    return reattach(() => request<Job>(`/outputs/${seg(outputId)}/backfill`, { method: 'POST', headers }), signal)
  },

  /**
   * `index` picks one of a pipeline job's outputs (spec 2026-09-27 §5.2); the first by
   * default. `key` is a retried press's (`command`), so the retry saves one output.
   */
  createOutput: (slug: string, jobId: string, name?: string, inputs?: JsonObject, index?: number, key?: string) =>
    command<Output>(
      `/models/${seg(slug)}/outputs`,
      {
        method: 'POST',
        body: JSON.stringify({
          job_id: jobId,
          name: name ?? null,
          ...(inputs ? { inputs } : {}),
          ...(index !== undefined ? { index } : {}),
        }),
      },
      undefined,
      key,
    ),

  /** Saved inputs brought up to the template's `INPUTS_VERSION` (spec 2026-09-27 §8.2). */
  migrateInputs: (slug: string, inputs: JsonObject, version?: string) =>
    request<MigrateResult>(`/models/${seg(slug)}/inputs/migrate`, {
      method: 'POST',
      body: JSON.stringify({ inputs, version: version ?? null }),
    }),

  /** An extra file a pipeline wrote beside an output (spec 2026-09-27 §5.2). */
  outputFileUrl: (outputId: string, name: string) =>
    `${API_BASE}/outputs/${seg(outputId)}/files/${encodeURIComponent(name)}`,

  listOutputs: (slug: string) => request<Output[]>(`/models/${seg(slug)}/outputs`),

  /**
   * #2290 — one page of a model's outputs, newest first. `after` is the last output id
   * of the page before; `total` is how many outputs the model has (`X-Total-Count`).
   */
  listOutputsPage: async (
    slug: string,
    page: { limit?: number; after?: string } = {},
  ): Promise<{ items: Output[]; total: number }> => {
    const query = new URLSearchParams()
    if (page.limit !== undefined) query.set('limit', String(page.limit))
    if (page.after !== undefined) query.set('after', page.after)
    const response = await send(`${API_BASE}/models/${seg(slug)}/outputs?${query}`, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new ApiError(await readProblem(response))
    const items = (await response.json()) as Output[]
    // Without the header a full page cannot tell its end: `Infinity` keeps Load more.
    const header = response.headers.get('X-Total-Count')
    const total = header !== null ? Number(header) : page.limit !== undefined && items.length >= page.limit ? Infinity : items.length
    return { items, total }
  },

  /**
   * #4777 — one page of every model's saved outputs, newest first (`GET /outputs`), with
   * its filters: `from`/`to` (ISO times), models, a catalogue tag, text in the name or
   * the changed parameters, and whether an order names the output.
   */
  listRecentOutputs: async (
    filters: RecentOutputsQuery,
    page: { limit?: number; after?: string } = {},
    signal?: AbortSignal,
  ): Promise<{ items: Output[]; total: number }> => {
    const query = new URLSearchParams()
    if (filters.from) query.set('from', filters.from)
    if (filters.to) query.set('to', filters.to)
    for (const slug of filters.slug ?? []) query.append('slug', slug)
    if (filters.tag) query.set('tag', filters.tag)
    if (filters.q) query.set('q', filters.q)
    if (filters.ordered) query.set('ordered', filters.ordered)
    if (filters.include_storefront) query.set('include_storefront', 'true')
    if (page.limit !== undefined) query.set('limit', String(page.limit))
    if (page.after !== undefined) query.set('after', page.after)
    const response = await send(`${API_BASE}/outputs?${query}`, { headers: { Accept: 'application/json' }, signal })
    if (!response.ok) throw new ApiError(await readProblem(response))
    const items = (await response.json()) as Output[]
    const header = response.headers.get('X-Total-Count')
    return { items, total: header !== null ? Number(header) : items.length }
  },

  /** #4777 — every Bambuddy archive, newest first (`GET /farm/archives`); a page shorter than `limit` is the last. */
  listFarmArchives: (filters: FarmArchivesQuery, page: { limit?: number; offset?: number } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    if (filters.date_from) query.set('date_from', filters.date_from)
    if (filters.date_to) query.set('date_to', filters.date_to)
    if (filters.printer_id !== undefined) query.set('printer_id', String(filters.printer_id))
    if (filters.project_id !== undefined) query.set('project_id', String(filters.project_id))
    if (page.limit !== undefined) query.set('limit', String(page.limit))
    if (page.offset !== undefined) query.set('offset', String(page.offset))
    return request<ArchiveOutcome[]>(`/farm/archives?${query}`, { signal })
  },

  getOutput: (id: string) => request<Output>(`/outputs/${seg(id)}`),

  /** Resolves an `/edit/{id}` deep link — from the record, or from the 3MF. */
  getEditTarget: (id: string) => request<EditTarget>(`/outputs/${seg(id)}/edit`),

  /** #2288 — a name for the output, or `null` (or blank) for none. */
  renameOutput: (id: string, name: string | null) =>
    command<Output>(`/outputs/${seg(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) }),

  /** #316 — `deleteInboxCopies` also deletes the output's copies in Bambuddy's inbox folder. */
  deleteOutput: (id: string, deleteInboxCopies = false) =>
    command<void>(`/outputs/${seg(id)}${deleteInboxCopies ? '?delete_inbox_copies=true' : ''}`, {
      method: 'DELETE',
    }),

  downloadUrl: (id: string) => `${API_BASE}/outputs/${seg(id)}/model.3mf`,

  /**
   * #10164: the output as a Bambu Studio project for the default printer, presets packaged.
   * #10194: made as an operation, so no request stays open while a large file is laid out.
   * `onMaking` is told once the server has accepted the export and is making the file. The
   * answer names the finished file: `url` to read it from, `name` to save it under.
   */
  startPrinterExport: (id: string, onMaking?: () => void) =>
    command<PrinterExport>(
      `/print/outputs/${seg(id)}/printer-export`,
      { method: 'POST', body: JSON.stringify({}) },
      '/operations',
      newRequestId(),
      onMaking && (() => onMaking()),
    ),

  /**
   * #311 — one print. `printerMedia` also lists what the printer still holds, which
   * asks the printer, so the page does it only when told to.
   */
  getPrint: (archiveId: number, { printerMedia = false } = {}) =>
    request<PrintDetail>(`/prints/${archiveId}${printerMedia ? '?printer_media=1' : ''}`),

  /**
   * #2360 — a print's timelapse stills and Bambuddy's probe of it, read after the detail:
   * Bambuddy makes them with ffmpeg, which can take tens of seconds.
   */
  getTimelapseFrames: (archiveId: number) => request<TimelapseFrames>(`/prints/${archiveId}/timelapse/frames`),

  /**
   * #4698 — where an unlinked print's 3MF can be. `printer` also lists the printer's own
   * storage, which asks the printer, so the page does it only when told to.
   */
  getPrintSources: (archiveId: number, { printer = false } = {}) =>
    request<PrintSources>(`/print-imports/${archiveId}/sources${printer ? '?printer=true' : ''}`),

  /**
   * #7335 — whether a file of ScadBuddy's own library may still be an import's target: the
   * file, or the import's own refusals (a 404 `library-file-gone` with the `replacement`,
   * a 422 for a run's per-print copy).
   */
  checkImportTarget: (fileId: number) => request<LibraryFileSuggestion>(`/print-imports/library-files/${fileId}`),

  /** #4698 — links an unlinked print to a model or a library file (`linkPrint`). */
  importPrint: (archiveId: number, body: PrintImportRequest) =>
    linkPrint<ImportedPrint>(`/print-imports/${archiveId}`, body, 'archive_id'),

  /**
   * #4699 — the prints the print watcher took, newest archive first: `inbox` is Unsorted
   * imports. Page with `before`, the last `archive_id` read.
   */
  listAutoImports: ({ state, limit, before }: { state?: AutoImport['state']; limit?: number; before?: number } = {}) => {
    const query = new URLSearchParams()
    if (state) query.set('state', state)
    if (limit !== undefined) query.set('limit', String(limit))
    if (before !== undefined) query.set('before', String(before))
    const tail = query.toString()
    return request<AutoImport[]>(`/print-imports/auto${tail ? `?${tail}` : ''}`)
  },

  /** #4699 — takes a print out of Unsorted imports; the watcher never takes it again. */
  dismissAutoImport: (archiveId: number) =>
    request<AutoImport>(`/print-imports/auto/${archiveId}/dismiss`, { method: 'POST' }),

  /**
   * #6041 — the prints the watcher recorded on LAN-only printers, newest record first. Their
   * ids are the records' own, so they page apart from the archives: `before`, the last `id`
   * read. `slug` keeps only the records linked to that model, `linkedFile` those linked to
   * that library file (#11567).
   */
  listLanAutoImports: ({
    state,
    slug,
    linkedFile,
    limit,
    before,
  }: { state?: LanPrintRecord['state']; slug?: string; linkedFile?: number; limit?: number; before?: number } = {}) => {
    const query = new URLSearchParams()
    if (state) query.set('state', state)
    if (slug) query.set('slug', slug)
    if (linkedFile !== undefined) query.set('linked_library_file_id', String(linkedFile))
    if (limit !== undefined) query.set('limit', String(limit))
    if (before !== undefined) query.set('before', String(before))
    const tail = query.toString()
    return request<LanPrintRecord[]>(`/print-imports/auto/lan${tail ? `?${tail}` : ''}`)
  },

  /** #6041 — takes a LAN-only printer's print out of Unsorted imports. */
  dismissLanAutoImport: (recordId: number) =>
    request<LanPrintRecord>(`/print-imports/auto/lan/${recordId}/dismiss`, { method: 'POST' }),

  /** #11567 — what a LAN-only printer's print can be linked to, and its one source: the file the watcher kept. */
  getLanPrintSources: (recordId: number) => request<LanPrintSources>(`/print-imports/auto/lan/${recordId}/sources`),

  /** #6041, #11567 — links a LAN-only printer's print, as `importPrint` links an archive. */
  linkLanAutoImport: (recordId: number, target: PrintTargetRequest) =>
    linkPrint<LanPrintRecord>(`/print-imports/auto/lan/${recordId}/link`, target, 'subtask_name'),

  /** #311 — attaches a timelapse still on the printer to the print. */
  pullTimelapse: (archiveId: number, filename: string) =>
    command<void>(`/prints/${archiveId}/timelapse/pull`, {
      method: 'POST',
      body: JSON.stringify({ filename }),
    }),

  /** #309 — adds a photo or video of the finished object to the print. */
  addPrintAttachment: (
    archiveId: number,
    file: File,
    caption: string,
    onProgress?: (fraction: number) => void,
    /** #9558 — the print's run it shows; left out, the backend takes the newest. */
    runId?: number,
  ): Promise<PrintAttachment> =>
    uploadForm<PrintAttachment>(
      `/prints/${archiveId}/attachments`,
      () => {
        const body = new FormData()
        body.append('file', file)
        if (caption) body.append('caption', caption)
        if (runId !== undefined) body.append('run_id', String(runId))
        return body
      },
      onProgress,
    ),

  /** #309 — an empty caption takes it off. */
  captionPrintAttachment: (archiveId: number, id: number, caption: string) =>
    command<PrintAttachment>(`/prints/${archiveId}/attachments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ caption }),
    }),

  /** #9558 — moves the attachment to another of the print's runs; null for none. */
  movePrintAttachment: (archiveId: number, id: number, runId: number | null) =>
    command<PrintAttachment>(`/prints/${archiveId}/attachments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ run_id: runId }),
    }),

  deletePrintAttachment: (archiveId: number, id: number) =>
    command<void>(`/prints/${archiveId}/attachments/${id}`, { method: 'DELETE' }),

  /** #309 — copies the attachment into the template's gallery. */
  promotePrintAttachment: (archiveId: number, id: number, slug: string) =>
    command<ModelSummary>(`/prints/${archiveId}/attachments/${id}/promote`, {
      method: 'POST',
      body: JSON.stringify({ slug }),
    }),

  /**
   * `version` is the output's `thumbnail_version` (#4841): an `<img>` already on the
   * page does not fetch the same URL again, so a replaced image needs a new one, as
   * `modelThumbnailUrl`'s `v`. Left out, the URL is the bare one.
   */
  outputThumbnailUrl: (id: string, version?: string | null) =>
    `${API_BASE}/outputs/${seg(id)}/thumbnail${version ? `?v=${seg(version)}` : ''}`,

  /** #83 — the 3MF's plates; ScadBuddy's own renders are always one. */
  getOutputPlates: (id: string) => request<OutputPlate[]>(`/outputs/${seg(id)}/plates`),

  outputPlateThumbnailUrl: (id: string, index: number) =>
    `${API_BASE}/outputs/${seg(id)}/plates/${index}/thumbnail`,

  /**
   * #1723 — the output's preview mesh, every part in its colour; with `plate` that one
   * plate of its 3MF (#2169). `version` is the output's `preview_version` (#7256), as
   * `outputThumbnailUrl`'s: it names the mesh, so the browser may keep it. A plate's
   * mesh is cut from the 3MF and takes none.
   */
  outputPreviewGlbUrl: (id: string, plate?: number, version?: string | null) =>
    `${API_BASE}/outputs/${seg(id)}/preview.glb${
      plate !== undefined ? `?plate=${plate}` : version ? `?v=${seg(version)}` : ''
    }`,

  sendOutput: (id: string, body: SendRequest) =>
    command<SendResult>(`/outputs/${seg(id)}/send`, { method: 'POST', body: JSON.stringify(body) }),

  /** Multipart with a `file` part — not a raw PNG body, and no `.png` in the path. */
  putThumbnail: (outputId: string, png: Blob) => {
    const body = new FormData()
    body.append('file', png, 'thumbnail.png')
    return command<void>(`/outputs/${seg(outputId)}/thumbnail`, { method: 'PUT', body })
  },

  /** #78 — replaces this model's remembered printer and spools; empty forgets them. */
  putModelChoices: (slug: string, body: ModelPrintChoices) =>
    request<ModelPrintChoices>(`/print/models/${seg(slug)}/choices`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /**
   * #83 — the plate on this printer, which the picker opens on next; `null` forgets it. The
   * printer is its Bambuddy id or its registry id (#4971).
   */
  putPrinterBedType: (printerId: number | string, bedType: string | null) =>
    request<PrinterBedType>(`/print/printers/${seg(String(printerId))}/bed-type`, {
      method: 'PUT',
      body: JSON.stringify({ bed_type: bedType }),
    }),

  /**
   * #836 — how this printer's rack nozzle is ranked; `null` forgets it (Least used). A save
   * with a lower `version` than the stored one is refused with 409 (#1216).
   */
  putPrinterRackAlgorithm: (
    printerId: number | string,
    algorithm: RackAlgorithm | null,
    version: number = nextRackAlgorithmVersion(),
    signal?: AbortSignal,
  ) =>
    request<PrinterRackAlgorithm>(`/print/printers/${seg(String(printerId))}/rack-algorithm`, {
      method: 'PUT',
      body: JSON.stringify({ algorithm, version }),
      signal,
    }),

  /** #1298 — the recorded use of each hotend on this printer's rack, by position. */
  getPrinterRackUsage: (printerId: number) => request<PrinterRackUsage>(`/print/printers/${printerId}/rack-usage`),

  /**
   * #87 — one read per output, because the join is the server's job. The spool
   * inventory, where each spool is assigned, the printer's live AMS state and the
   * per-nozzle slicer presets are four separate Bambuddy routes; doing that join in the
   * browser would mean four round trips and ScadBuddy's own copy of the rules.
   *
   * `printerId` is what makes `loaded` mean "loaded *here*" and what makes reachability
   * answerable at all — without one the server can say where a spool is but not whether
   * the chosen slot can reach it.
   *
   * `plateId` is what the print dialog reads another plate of a multi-plate 3MF by;
   * plate 1 already arrives inside `getChoices`. `allPlates` reads every plate at once —
   * one row per slot any plate uses — for an all-plates print, and `plateIds` those
   * plates' alone (#3652).
   */
  getFilaments: (
    outputId: string,
    query: FilamentsQuery = {},
  ) => {
    const search = filamentSearch(query)
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<FilamentOptions>(`/print/outputs/${seg(outputId)}/filaments${suffix}`)
  },

  /**
   * spec 2026-09-27 §3 — one read for the whole spool-first print dialog: printers,
   * installed nozzles, quality tiers and processes per nozzle size, plates with the
   * last one used, and the filament step. `printerId` narrows the per-printer bits
   * (mounted nozzles, last plate) the same way `getFilaments`'s does.
   */
  getChoices: (outputId: string, printerId?: number | null, printer?: string | null) => {
    const search = choicesSearch(printerId, printer)
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<ChoicesView>(`/print/outputs/${seg(outputId)}/choices${suffix}`)
  },

  /** #717 — every filament profile, with what it changes and why. */
  listFilamentProfiles: () => request<FilamentProfile[]>('/print/filament-profiles'),

  /** #717 — each profile's changes against the process preset these choices resolve to on a printer of `printerModel`. */
  previewFilamentProfiles: (choices: PrintChoices, profiles: string[], printerModel?: string) =>
    request<ProfilePreview[]>('/print/filament-profiles/preview', {
      method: 'POST',
      body: JSON.stringify({ choices, profiles, printer_model: printerModel }),
    }),

  /**
   * #2998 — every key and value of the process preset these choices resolve to on a printer
   * of `printerModel` (the H2C when it is left out): what the
   * dialog's "Slicer settings" list, and the value each prints with when none is set.
   */
  processValues: (choices: PrintChoices, printerModel?: string) =>
    request<ProcessValues>('/print/process-values', {
      method: 'POST',
      body: JSON.stringify({ choices, printer_model: printerModel }),
    }),

  /**
   * spec 2026-09-27 §4 — the spool-first run: no pipeline is named, every slicer preset
   * is derived server-side from the dialog's spools, nozzles, quality and plate.
   * `signal` stops following the run (the dialog went away); the run itself goes on.
   */
  runPrint: (outputId: string, body: PrintRunRequest, signal?: AbortSignal, within?: Within) =>
    followPrintRun(`/print/outputs/${seg(outputId)}/run`, body, signal, within),

  /**
   * #755 — the check before Print for the body the run would take: `errors` are what
   * it would refuse as a 422, `warnings` its advisories. Reads only.
   */
  /** `processValues` (#5627) also reads the process's part settings, which the dialog's
   * "Settings for this colour" open on: asked only once one is open. */
  checkPrint: (outputId: string, body: PrintRunRequest, processValues = false) =>
    request<PrintCheck>(`/print/outputs/${seg(outputId)}/check${processValues ? '?process_values=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * #2169 — slice the dialog's choices in the background, through the run's own path,
   * without queueing; follow it with `getPreviewSlice`. `fresh` (#4433, the dialog's
   * Reslice) slices again even when a finished slice of the same choices exists.
   */
  previewSlice: (outputId: string, body: PrintRunRequest, fresh = false) =>
    command<PreviewStarted>(`/print/outputs/${seg(outputId)}/preview-slice${fresh ? '?fresh=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * #2169 — how an output's background slice stands, and what it came to once finished.
   * `slicer` is the one its start answered with: a native slice's id is its own
   * slicer's, so it is read with `?slicer=native` (plan 2026-10-16 Task 14).
   */
  getPreviewSlice: (outputId: string, jobId: number, slicer: Slicer = 'bambuddy') =>
    request<SlicePreview>(`/print/outputs/${seg(outputId)}/preview-slices/${jobId}${slicerQuery(slicer)}`),

  /** #2169 — as `getPreviewSlice`, for a library file's. */
  getLibraryPreviewSlice: (fileId: number, jobId: number, slicer: Slicer = 'bambuddy') =>
    request<SlicePreview>(`/print/library/${fileId}/preview-slices/${jobId}${slicerQuery(slicer)}`),

  /** #2072 — a finished background slice's toolpath, for the plate preview's slice views. */
  previewToolpathUrl: (outputId: string, jobId: number, slicer: Slicer = 'bambuddy') =>
    `${API_BASE}/print/outputs/${seg(outputId)}/preview-slices/${jobId}/toolpath${slicerQuery(slicer)}`,

  /** #2072 — as `previewToolpathUrl`, for a library file's. */
  libraryPreviewToolpathUrl: (fileId: number, jobId: number, slicer: Slicer = 'bambuddy') =>
    `${API_BASE}/print/library/${fileId}/preview-slices/${jobId}/toolpath${slicerQuery(slicer)}`,

  /**
   * #2164, #6262 — record which SB spool (by number) is in a tray Bambuddy had no spool
   * for; ScadBuddy also configures the slot over its LAN link (#7641). Sent only
   * on the person's own "yes".
   */
  assignTraySpool: (printerId: number, amsId: number, trayId: number, spoolId: number) =>
    command<TrayAssigned>(`/print/printers/${printerId}/trays/${amsId}/${trayId}/spool`, {
      method: 'POST',
      body: JSON.stringify({ spool_id: spoolId }),
    }),

  /**
   * #284 — judge an output against the request the print dialog would send. Reads only:
   * nothing is uploaded, sliced or queued (`post_run`, backend/scadbuddy/api/analyzers.py).
   */
  runAnalyzers: (body: AnalysisRun) =>
    request<AnalysisReport>('/analyzers/run', { method: 'POST', body: JSON.stringify(body) }),

  /** #10216 — the saved outputs whose background mesh check has a notice that waits. */
  listRenderChecks: () => request<{ checks: RenderCheck[] }>('/render-checks').then((body) => body.checks),

  /** #10216 — an output's background mesh check, with the findings of one plate in full. */
  getRenderCheck: (outputId: string, plate?: number) =>
    request<RenderCheckView>(`/render-checks/${seg(outputId)}?detail=advanced${plate === undefined ? '' : `&plate=${plate}`}`),

  /** #10216 — closes the notice; the findings stay in the print dialog. */
  dismissRenderCheck: (outputId: string) =>
    request<RenderCheckDismissal>(`/render-checks/${seg(outputId)}/dismiss`, { method: 'POST' }),

  /**
   * #284 — ignore or suppress a finding at a scope; a suppression needs a reason. It
   * replaces an earlier decision about the same rule and instance at that scope
   * (`post_decision`, backend/scadbuddy/api/analyzers.py).
   */
  createDecision: (body: DecisionCreate) =>
    request<AnalyzerDecision>('/analyzers/decisions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * #284 — a fix's whole diff, where each line lands, whether it can be applied yet, and
   * the fingerprint an apply confirms against. Changes nothing (`post_preview`).
   */
  previewFix: (body: FixRequest) =>
    request<FixPreview>('/analyzers/fixes/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * #284 — record a previewed fix as accepted at its scope (`post_apply`). A 409
   * `analyzer-fix-stale` means the diff, scope, print or base moved since the preview.
   */
  applyFix: (body: FixApply) =>
    request<AnalyzerDecision>('/analyzers/fixes/apply', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** #284 — remove a decision, so its finding is open again (`delete_decision`). */
  deleteDecision: (id: string) =>
    request<void>(`/analyzers/decisions/${seg(id)}`, { method: 'DELETE' }),

  /**
   * #79 — Bambuddy's projects, each with the library folder that belongs to it, plus
   * the Settings default (`last_project_id`, #3188). ScadBuddy keeps no project
   * membership: which prints belong to a project is on the project's own page. What it
   * remembers per model is only the default the Customize page's picker opens on (#1660).
   */
  getProjects: ({ native = false }: { native?: boolean } = {}) =>
    request<ProjectChoices>(`/print/projects${native ? '?native=true' : ''}`),

  /**
   * #3651 — the project a print of this content opens on: the one project it is all in
   * already, else the Settings default, else none.
   */
  getDefaultProject: (content: {
    outputIds?: readonly string[]
    libraryFileIds?: readonly number[]
    /** A native print: no project, and Bambuddy is not asked (plan 2026-10-18 D6). */
    native?: boolean
  }) => {
    const search = new URLSearchParams()
    if (content.native) search.set('native', 'true')
    for (const id of content.outputIds ?? []) search.append('output_id', id)
    for (const id of content.libraryFileIds ?? []) search.append('library_file_id', String(id))
    const query = search.toString()
    return request<DefaultDestination>(`/print/projects/default${query ? `?${query}` : ''}`)
  },

  /**
   * `project_id` links an existing project; otherwise `name` creates one. Either way the
   * project comes back with a library folder, because it is the folder — not the project
   * row — that makes Bambuddy's project page list the files.
   */
  createProject: (body: ProjectRequest) =>
    command<ProjectView>('/print/projects', { method: 'POST', body: JSON.stringify(body) }),

  /** #1660 — the project this model was last filed into, per preset it was generated with. */
  getModelProjects: (slug: string) => request<ModelProjects>(`/print/models/${seg(slug)}/projects`),

  /** #1660 — remember the project Generate filed this model into; a `null` project forgets it. */
  putModelProject: (slug: string, body: ModelProjectPut) =>
    request<ModelProjects>(`/print/models/${seg(slug)}/project`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /**
   * #317 — put a generated output's editable 3MF in the project's Bambuddy folder.
   * Idempotent: the same project again answers with the file already there.
   */
  fileIntoProject: (outputId: string, projectId: number) =>
    command<ProjectFile>(`/outputs/${seg(outputId)}/project-file`, {
      method: 'POST',
      body: JSON.stringify({ project_id: projectId }),
    }),

  /** #3651 — the same, into a library folder of no project. */
  fileIntoFolder: (outputId: string, folderId: number) =>
    command<ProjectFile>(`/outputs/${seg(outputId)}/project-file`, {
      method: 'POST',
      body: JSON.stringify({ folder_id: folderId }),
    }),

  /** Filed after the run, never during it: a plate's queue item only exists once it has
   * sliced, and an archive only once a print has finished, so the ids come from the
   * progress read (#89). */
  attachToProject: (outputId: string, body: ProjectAttach) =>
    command<AttachResult>(`/print/outputs/${seg(outputId)}/project`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * #89 — how the last print of this output is going. A `null` body is the answer for
   * an output that has never been printed, so it is passed straight through: turning it
   * into an error here would make "not printed yet" indistinguishable from a broken read.
   */
  getPrintProgress: (outputId: string) =>
    request<PrintProgress | null>(`/print/outputs/${seg(outputId)}/progress`),

  /** #981 — the printer's live camera, Bambuddy's MJPEG for an `<img>`: closing the
   * image (unmounting it) ends the stream. */
  printerCameraStreamUrl: (printerId: number) => `${API_BASE}/print/printers/${printerId}/camera/stream`,
  /** #796 — one camera frame; `at` makes each refresh a new request. */
  printerCameraUrl: (printerId: number, at: number) => `${API_BASE}/print/printers/${printerId}/camera?at=${at}`,

  /** #977 — every active printer's live state, whoever started its job. */
  getPrintersNow: () => request<PrintersNow>('/print/printers/now'),
  /** #7330 — a recorded printer's camera: its feed states, and whether the live view is on offer. */
  printerCamera: (id: string) => request<PrinterCamera>(`/printers/${seg(id)}/camera`),
  /** #7330 — asks the relay to restart the printer's camera pull; 409 `camera-not-recorded`. */
  reconnectPrinterCamera: (id: string) =>
    request<unknown>(`/printers/${seg(id)}/camera/reconnect`, { method: 'POST' }),
  /** #7330 — the live view's base: `…/whep` (WebRTC) and `…/hls/index.m3u8` (LL-HLS) under it. */
  cameraLiveUrl: (id: string) => `${API_BASE}/camera/live/${seg(id)}`,

  // #3823 — the printer registry: one row per physical printer, keyed by serial, with
  // its Bambuddy link and its LAN link. The LAN access code is sent once (`PUT /lan`,
  // which tests it on the printer first) and never returned.
  listPrinters: () => request<PrinterRow[]>('/printers'),
  createPrinter: (body: PrinterCreate) =>
    request<PrinterRow>('/printers', { method: 'POST', body: JSON.stringify(body) }),
  patchPrinter: (id: string, body: PrinterPatch) =>
    request<PrinterRow>(`/printers/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deletePrinter: (id: string) => request<void>(`/printers/${seg(id)}`, { method: 'DELETE' }),
  /** Bambuddy's active printers, each with the row linking it, if any. */
  discoverPrinters: () => request<DiscoveredPrinter[]>('/printers/discover'),
  /** #4747: Bambuddy's virtual printers; 409 without a Bambuddy. Never an access code. */
  listVirtualPrinters: () => request<VirtualPrinters>('/printers/virtual'),
  diagnoseVirtualPrinter: (vpId: number) =>
    request<VirtualPrinterDiagnostic>(`/printers/virtual/${vpId}/diagnostic`),
  /** The writes are commands: Bambuddy dedupes none of them. Each answers Bambuddy's own model. */
  createVirtualPrinter: (body: VirtualPrinterCreate) =>
    command<BambuddyVirtualPrinter>('/printers/virtual', { method: 'POST', body: JSON.stringify(body) }),
  updateVirtualPrinter: (vpId: number, body: VirtualPrinterUpdate) =>
    command<BambuddyVirtualPrinter>(`/printers/virtual/${vpId}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteVirtualPrinter: (vpId: number) =>
    command<{ deleted: number }>(`/printers/virtual/${vpId}`, { method: 'DELETE' }),
  /**
   * #7154, #7276: a printer's K table for one nozzle, read from the printer over ScadBuddy's LAN
   * link. Every K-profile and slot command goes through `printerCommand`, which follows a 202.
   */
  listKProfiles: (id: string, nozzle: string, options?: PrinterCommandOptions) =>
    printerCommand<KProfileTable>(
      id,
      `/printers/${seg(id)}/kprofiles?nozzle_diameter=${encodeURIComponent(nozzle)}`,
      {},
      options,
    ),
  kProfileNotes: (id: string) => request<KProfileNotes>(`/printers/${seg(id)}/kprofiles/notes`),
  /** The writes are commands, each sent once under one key (R-7154-5). */
  setKProfile: (id: string, body: KProfileSet, options?: PrinterCommandOptions) =>
    printerCommand<KProfileWriteResult>(
      id,
      `/printers/${seg(id)}/kprofiles`,
      { method: 'POST', body: JSON.stringify(body) },
      options,
    ),
  setKProfilesBatch: (id: string, profiles: KProfileSet[], options?: PrinterCommandOptions) =>
    printerCommand<KProfileWriteResult>(
      id,
      `/printers/${seg(id)}/kprofiles/batch`,
      { method: 'POST', body: JSON.stringify({ profiles }) },
      options,
    ),
  deleteKProfile: (id: string, body: KProfileRemove, options?: PrinterCommandOptions) =>
    printerCommand<KProfileWriteResult>(
      id,
      `/printers/${seg(id)}/kprofiles/delete`,
      { method: 'POST', body: JSON.stringify(body) },
      options,
    ),
  /** A note is ScadBuddy's own, never sent to the printer: the route takes a key and ignores it. */
  setKProfileNote: (id: string, key: string, note: string) =>
    printerCommand<KProfileWriteResult>(id, `/printers/${seg(id)}/kprofiles/notes`, {
      method: 'PUT',
      body: JSON.stringify({ setting_id: key, note }),
    }),
  deleteKProfileNote: (id: string, key: string) =>
    printerCommand<KProfileWriteResult>(id, `/printers/${seg(id)}/kprofiles/notes/${seg(key)}`, { method: 'DELETE' }),
  /** #7153, #7276: a printer's AMS slots and labels, from its latest LAN report. */
  printerAms: (id: string) => request<AmsView>(`/printers/${seg(id)}/ams`),
  /**
   * The slot writes go to the printer over ScadBuddy's LAN link; each reads the printer's latest
   * report first and answers a 409 with a `code` when it is unsafe now (R-7153-3).
   */
  configureSlot: (id: string, ams: number, tray: number, body: SlotConfigureBody, options?: PrinterCommandOptions) =>
    printerCommand<SlotConfigured>(
      id,
      `/printers/${seg(id)}/trays/${ams}/${tray}/configure`,
      { method: 'POST', body: JSON.stringify(body) },
      options,
    ),
  slotCommand: (id: string, ams: number, tray: number, action: SlotCommandSent['action'], options?: PrinterCommandOptions) =>
    printerCommand<SlotCommandSent>(id, `/printers/${seg(id)}/trays/${ams}/${tray}/${action}`, { method: 'POST' }, options),
  /** The presets that fit the slot's printer model and nozzle; `spool_id` adds that spool's preset as `suggested`. */
  slotPresetChoices: (id: string, ams: number, tray: number, query: { spool_id?: string; material?: string }) => {
    const params = new URLSearchParams()
    if (query.spool_id) params.set('spool_id', query.spool_id)
    if (query.material) params.set('material', query.material)
    const qs = params.toString()
    return request<SlotPresetChoices>(`/printers/${seg(id)}/trays/${ams}/${tray}/preset-choices${qs ? `?${qs}` : ''}`)
  },
  setSlotPreset: (id: string, ams: number, tray: number, body: SlotPresetBody) =>
    request<SavedSlotPreset>(`/printers/${seg(id)}/trays/${ams}/${tray}/preset`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  clearSlotPreset: (id: string, ams: number, tray: number) =>
    request<void>(`/printers/${seg(id)}/trays/${ams}/${tray}/preset`, { method: 'DELETE' }),
  setAmsLabel: (id: string, ams: number, label: string) =>
    request<AmsLabelSaved>(`/printers/${seg(id)}/ams/${ams}/label`, { method: 'PUT', body: JSON.stringify({ label }) }),
  clearAmsLabel: (id: string, ams: number) =>
    request<AmsLabelSaved>(`/printers/${seg(id)}/ams/${ams}/label`, { method: 'DELETE' }),
  /** #4439, #4747: import and link Bambuddy's printers and virtual printers; idempotent. */
  syncPrintersFromBambuddy: (dryRun = false) =>
    request<PrinterSyncResult>(`/printers/sync-bambuddy?dry_run=${dryRun}`, { method: 'POST' }),
  /** A link that merges a printer stock names answers 202 while its `MergePrinter` runs (#6949 K1). */
  linkPrinterBambuddy: (id: string, bambuddyPrinterId: number, key?: string) =>
    stockWrite<PrinterRow>(
      `/printers/${seg(id)}/bambuddy`,
      {
        method: 'PUT',
        body: JSON.stringify({ bambuddy_printer_id: bambuddyPrinterId }),
      },
      key,
    ),
  unlinkPrinterBambuddy: (id: string) => request<PrinterRow>(`/printers/${seg(id)}/bambuddy`, { method: 'DELETE' }),
  linkPrinterLan: (id: string, body: LanLink) =>
    request<PrinterRow>(`/printers/${seg(id)}/lan`, { method: 'PUT', body: JSON.stringify(body) }),
  unlinkPrinterLan: (id: string) => request<PrinterRow>(`/printers/${seg(id)}/lan`, { method: 'DELETE' }),
  /**
   * #3818, #6262 Task 4 — the native path's manual link: which SB spool is in an untagged
   * tray; the answer is the spool, now in the tray's place. Writes ScadBuddy, never Bambuddy's
   * assignment; with tag sync on, the tag change is then pushed to Bambuddy.
   */
  linkTraySpool: (printer: string, amsId: number, trayId: number, body: TraySpoolLink) =>
    request<FilamentSpool>(`/printers/${seg(printer)}/trays/${amsId}/${trayId}/spool`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /** #7151 — unassign: the tray's spool moves to no place (a `moved` ledger event); the spool stays. */
  unlinkTraySpool: (printer: string, amsId: number, trayId: number) =>
    request<void>(`/printers/${seg(printer)}/trays/${amsId}/${trayId}/spool`, { method: 'DELETE' }),

  /**
   * #7150 — create from slot: a new SB spool from what the printer last reported in the
   * tray (material, colour, tag), placed in it. `key` is one `Idempotency-Key` per click.
   */
  newTraySpool: (printer: string, amsId: number, trayId: number, key: string) =>
    request<FilamentSpool>(`/printers/${seg(printer)}/trays/${amsId}/${trayId}/new-spool`, {
      method: 'POST',
      headers: { 'Idempotency-Key': key },
    }),

  /** #2351 — Bambuddy's queue in its order; `status` narrows it (finished items stay in it). */
  getPrintQueue: (status?: 'pending' | 'printing' | 'completed' | 'failed' | 'cancelled') =>
    request<QueueItem[]>(`/farm/queue${status ? `?status=${status}` : ''}`),

  /** #3744 — one queue item, in any state; 404 once Bambuddy no longer has it. */
  getQueueItem: (id: number) => request<QueueItem>(`/farm/queue/${id}`),

  /** #2351 — the farm's totals over every Bambuddy archive. */
  getFarmStats: () => request<ArchiveStats>('/farm/stats'),

  /** #308 — the print history, newest first, a page at a time; `cursor` is the last
   * page's `next_cursor`. With `recordsOnly`, the read asks for ScadBuddy's own records only
   * (`RECORDS_ONLY_HEADER`). */
  listPrints: (
    filters: PrintFilters,
    page: { cursor?: string | null; limit?: number } = {},
    options: { recordsOnly?: boolean } = {},
  ) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== '') search.set(key, String(value))
    }
    if (page.limit !== undefined) search.set('limit', String(page.limit))
    if (page.cursor) search.set('cursor', page.cursor)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<PrintPage>(`/prints${suffix}`, options.recordsOnly ? { headers: { [RECORDS_ONLY_HEADER]: '1' } } : undefined)
  },
  /** The activity list, newest first, a page at a time; `cursor` is the last page's
   * `next_cursor`. A `kind` or `status` of several comma-joined values is sent repeated. */
  /** `page.now` is the instant a relative range is read at; a later page passes its first page's. */
  listActivity: (query: ActivityQuery, page: { cursor?: string | null; limit?: number; now?: Date } = {}) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(apiParams(query, page.now))) {
      if (key === 'kind' || key === 'status') {
        for (const one of splitList(value)) search.append(key, one)
      } else search.set(key, value)
    }
    if (page.limit !== undefined) search.set('limit', String(page.limit))
    if (page.cursor) search.set('cursor', page.cursor)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<ActivityPage>(`/activity${suffix}`)
  },
  activityFacets: (range: { since?: string; until?: string } = {}) => {
    const search = new URLSearchParams()
    if (range.since) search.set('since', range.since)
    if (range.until) search.set('until', range.until)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<ActivityFacets>(`/activity/facets${suffix}`)
  },
  getActivity: (id: string, advanced: boolean) =>
    request<ActivityDetail>(`/activity/${seg(id)}${advanced ? '?advanced=1' : ''}`),

  // -- orders (#4249, spec 2026-10-18 §4) -------------------------------------------------
  /** Customers by name, at most `limit`; `q` matches the name, the company and any contact. */
  customers: (query: { q?: string; includeArchived?: boolean; limit?: number } = {}) => {
    const search = new URLSearchParams()
    if (query.q) search.set('q', query.q)
    if (query.includeArchived) search.set('include_archived', 'true')
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<Customer[]>(`/customers${suffix}`)
  },
  customer: (id: string) => request<Customer>(`/customers/${seg(id)}`),
  createCustomer: (body: CustomerCreate) =>
    request<Customer>('/customers', { method: 'POST', body: JSON.stringify(body) }),
  updateCustomer: (id: string, body: CustomerPatch) =>
    request<Customer>(`/customers/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  archiveCustomer: (id: string) => request<Customer>(`/customers/${seg(id)}/archive`, { method: 'POST' }),
  /** Back in the pickers, so a new order can name them again. */
  unarchiveCustomer: (id: string) => request<Customer>(`/customers/${seg(id)}/unarchive`, { method: 'POST' }),
  /** Orders, newest first, a page at a time; `cursor` is the last page's `next_cursor`. */
  orders: (query: OrdersQuery, page: { cursor?: string | null; limit?: number; statuses?: Order['status'][] } = {}) => {
    const search = ordersApiParams(query)
    // #5276: `status` repeated is orders of any of them, filtered by the server.
    for (const status of page.statuses ?? []) search.append('status', status)
    if (page.limit !== undefined) search.set('limit', String(page.limit))
    if (page.cursor) search.set('cursor', page.cursor)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<OrderPage>(`/orders${suffix}`)
  },
  /** #5329 §6.4 — the profit report by model: the orders accepted in `[from, to)`, by
   * default the last 90 days. */
  profitReport: (period: { from?: string; to?: string } = {}) => {
    const search = new URLSearchParams()
    if (period.from) search.set('from', period.from)
    if (period.to) search.set('to', period.to)
    const suffix = search.size > 0 ? `?${search.toString()}` : ''
    return request<ProfitReport>(`/orders/reports/profit${suffix}`)
  },
  order: (id: string) => request<OrderDetail>(`/orders/${seg(id)}`),
  orderEvents: (id: string) => request<OrderEvent[]>(`/orders/${seg(id)}/events`),
  /** #4251 §6.4 — the accepted quotes beside the attempts. */
  orderCosts: (id: string) => request<OrderCosts>(`/orders/${seg(id)}/costs`),
  /** #5326 — time on the order or (with `order_item_id`) one of its items, at today's
   * labour rate, which the entry keeps. Allowed in every order status, except a storefront
   * cart not yet submitted (409 `order_not_submitted`). */
  addTimeEntry: (orderId: string, body: TimeEntryCreate) =>
    request<TimeEntry>(`/orders/${seg(orderId)}/time-entries`, { method: 'POST', body: JSON.stringify(body) }),
  removeTimeEntry: (orderId: string, id: string) =>
    request<void>(`/orders/${seg(orderId)}/time-entries/${seg(id)}`, { method: 'DELETE' }),
  /** #5326 — money the job cost, in the order's currency. */
  addCostEntry: (orderId: string, body: CostEntryCreate) =>
    request<CostEntry>(`/orders/${seg(orderId)}/cost-entries`, { method: 'POST', body: JSON.stringify(body) }),
  removeCostEntry: (orderId: string, id: string) =>
    request<void>(`/orders/${seg(orderId)}/cost-entries/${seg(id)}`, { method: 'DELETE' }),
  /** #6133 — the address of a customer file's preview: untrusted bytes the backend serves
   * as `image/png` with `nosniff`, for an `<img>` only. */
  sourcePreviewUrl: (orderId: string, sourceId: string) => `${API_BASE}/orders/${seg(orderId)}/sources/${seg(sourceId)}/preview`,
  /** #6133 — a presigned GET of a customer's staged file, as an attachment. */
  sourceDownload: (orderId: string, sourceId: string) =>
    request<SourceDownload>(`/orders/${seg(orderId)}/sources/${seg(sourceId)}/download`),
  /** #6133 — "Check again" for a file whose check failed. */
  checkSourceAgain: (orderId: string, sourceId: string) =>
    request<OrderItemSource>(`/orders/${seg(orderId)}/sources/${seg(sourceId)}/check`, { method: 'POST' }),
  /** #6133 — the shop does not print this file or link; the reason is the shop's. */
  declineSource: (orderId: string, sourceId: string, reason: string) =>
    request<OrderItemSource>(`/orders/${seg(orderId)}/sources/${seg(sourceId)}/decline`, { method: 'POST', body: JSON.stringify({ reason }) }),
  /** #6133 — "Retry import" for a file whose import is stuck. */
  retrySourceImport: (orderId: string, sourceId: string) =>
    request<OrderItemSource>(`/orders/${seg(orderId)}/sources/${seg(sourceId)}/retry-import`, { method: 'POST' }),
  /** #6133 — what the shop paid for a thing to buy: a cost entry and a charge together. */
  recordPurchase: (orderId: string, sourceId: string, body: PurchaseRecordInput) =>
    request<PurchaseSource>(`/orders/${seg(orderId)}/purchases/${seg(sourceId)}/record`, { method: 'POST', body: JSON.stringify(body) }),
  updatePurchase: (orderId: string, sourceId: string, body: PurchaseUpdateInput) =>
    request<PurchaseSource>(`/orders/${seg(orderId)}/purchases/${seg(sourceId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  /** #6133 — a thing to buy the shop does not buy; the customer reads `shop_note`. */
  declinePurchase: (orderId: string, sourceId: string, shopNote: string) =>
    request<PurchaseSource>(`/orders/${seg(orderId)}/purchases/${seg(sourceId)}/decline`, { method: 'POST', body: JSON.stringify({ shop_note: shopNote }) }),
  createOrder: (body: OrderCreate) => request<Order>('/orders', { method: 'POST', body: JSON.stringify(body) }),
  updateOrder: (id: string, body: OrderPatch) =>
    request<Order>(`/orders/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  /** #5351 — the charges, replaced whole, on an accepted, in-production or ready order. */
  replaceChargesAfterAcceptance: (id: string, charges: NonNullable<OrderPatch['charges']>) =>
    request<Order>(`/orders/${seg(id)}/charges/after-acceptance`, { method: 'PUT', body: JSON.stringify({ charges }) }),
  acceptOrder: (id: string) => request<Order>(`/orders/${seg(id)}/accept`, { method: 'POST' }),
  cancelOrder: (id: string, reason?: string) =>
    request<Order>(`/orders/${seg(id)}/cancel`, { method: 'POST', body: JSON.stringify({ reason: reason ?? null }) }),
  holdOrder: (id: string) => request<Order>(`/orders/${seg(id)}/hold`, { method: 'POST' }),
  releaseOrder: (id: string) => request<Order>(`/orders/${seg(id)}/release`, { method: 'POST' }),
  closeOrder: (id: string) => request<Order>(`/orders/${seg(id)}/close`, { method: 'POST' }),
  /** Undoes a close or a cancel: a closed order takes the status its items and shipments
   * give it again; a cancelled one the status it was cancelled from, with the items it took. */
  reopenOrder: (id: string) => request<Order>(`/orders/${seg(id)}/reopen`, { method: 'POST' }),
  paymentProviders: () => request<ProviderStatus[]>('/payments/providers'),
  connectPaymentProvider: (id: string, body: ProviderConnect) =>
    request<ProviderStatus>(`/payments/providers/${seg(id)}`, { method: 'PUT', body: JSON.stringify(body) }),
  disconnectPaymentProvider: (id: string) => request<void>(`/payments/providers/${seg(id)}`, { method: 'DELETE' }),
  setDefaultPaymentProvider: (id: string) => request<void>(`/payments/providers/${seg(id)}/default`, { method: 'POST' }),
  paymentProviderWebhook: (id: string) => request<WebhookCheck>(`/payments/providers/${seg(id)}/webhook`),
  /** #8685 — the capture answers and webhook deliveries behind one payment, opened and masked: a person's read. */
  paymentPayloads: (paymentId: string) => request<ProviderPayload[]>(`/payments/order-payments/${seg(paymentId)}/payloads`),
  bankLink: () => request<BankStatus>('/payments/bank'),
  saveBankKeys: (body: BankKeys) => request<BankStatus>('/payments/bank/keys', { method: 'PUT', body: JSON.stringify(body) }),
  forgetBankKeys: () => request<void>('/payments/bank/keys', { method: 'DELETE' }),
  bankLinkToken: () => request<{ link_token: string }>('/payments/bank/link-token', { method: 'POST' }),
  linkBank: (body: BankLinkCreate) => request<BankStatus>('/payments/bank/link', { method: 'POST', body: JSON.stringify(body) }),
  unlinkBank: () => request<BankUnlinked>('/payments/bank/link', { method: 'DELETE' }),
  /** #5283 — whether the storefront's SMTP password is set (and for which connection), and
   * the mail server's last failure; the password is never read back. */
  storefrontMail: () => request<MailStatusView>('/storefront/mail'),
  storefrontMailPassword: () => request<MailPasswordStatus>('/storefront/mail/password'),
  setStorefrontMailPassword: (password: string) =>
    request<MailPasswordStatus>('/storefront/mail/password', { method: 'PUT', body: JSON.stringify({ password }) }),
  forgetStorefrontMailPassword: () => request<MailPasswordStatus>('/storefront/mail/password', { method: 'DELETE' }),
  bankReconnected: () => request<void>('/payments/bank/reconnected', { method: 'POST' }),
  orderBankDeposits: (orderId: string) => request<DepositSuggestion[]>(`/orders/${seg(orderId)}/bank-deposits`),
  recordOrderBankDeposit: (orderId: string, transactionId: string) =>
    request<Payment>(`/orders/${seg(orderId)}/bank-deposits/${seg(transactionId)}/record`, { method: 'POST' }),
  dismissOrderBankDeposit: (orderId: string, transactionId: string) =>
    request<void>(`/orders/${seg(orderId)}/bank-deposits/${seg(transactionId)}/dismiss`, { method: 'POST' }),
  /** #5660 — the order's customer messages, newest first; a stale `sending` one reads `unknown`. */
  orderMessages: (orderId: string) => request<OrderMessage[]>(`/orders/${seg(orderId)}/messages`),
  /** #5660 — a person's word that an `unknown` message reached the customer. */
  markOrderMessageSent: (orderId: string, messageId: string) =>
    request<OrderMessage>(`/orders/${seg(orderId)}/messages/${seg(messageId)}/mark-sent`, { method: 'POST' }),
  /** #5283 — the order's customer mail (the outbox): event, address and state; never a body, link or token. */
  orderMail: (orderId: string) => request<OrderMail[]>(`/orders/${seg(orderId)}/mail`),
  /** #5283 — the state of the order's customer link (whether it is live, where it went,
   * when it was opened or revoked); never the link itself. */
  customerLink: (orderId: string) => request<CustomerLinkState>(`/orders/${seg(orderId)}/customer-link`),
  /** #5283 — mails a new link to `to`, or the customer's email. With `replace`, the live one stops
   * working; without it, a live link is 409 `link_live` and nothing changes. */
  sendCustomerLink: (orderId: string, to?: string, replace = false) =>
    request<CustomerLinkState>(`/orders/${seg(orderId)}/customer-link`, {
      method: 'POST',
      body: JSON.stringify(to ? { to, replace } : { replace }),
    }),
  revokeCustomerLink: (orderId: string) => request<CustomerLinkState>(`/orders/${seg(orderId)}/customer-link`, { method: 'DELETE' }),
  requestPayment: (orderId: string, body: PaymentRequestCreate) =>
    request<PaymentRequestView>(`/orders/${seg(orderId)}/payment-requests`, { method: 'POST', body: JSON.stringify(body) }),
  /** #5281 — the order's deposit (null for none) while draft or quoted; it cancels the
   * deposit requests it replaces and asks for what is not paid yet. */
  setDeposit: (orderId: string, amount_minor: number | null) =>
    request<Order>(`/orders/${seg(orderId)}/deposit`, { method: 'PUT', body: JSON.stringify({ amount_minor }) }),
  /** #5281 — the deposit the shop's policy asks of the order now. */
  applyDepositPolicy: (orderId: string) => request<Order>(`/orders/${seg(orderId)}/deposit/policy`, { method: 'POST' }),
  /** #5281 — "Proceed without deposit", for `reason`. */
  waiveDeposit: (orderId: string, reason: string) =>
    request<Order>(`/orders/${seg(orderId)}/deposit/waive`, { method: 'POST', body: JSON.stringify({ reason }) }),
  /** #5281 — "Ship without full payment", for `reason`, once accepted. */
  waiveBalance: (orderId: string, reason: string) =>
    request<Order>(`/orders/${seg(orderId)}/balance/waive`, { method: 'POST', body: JSON.stringify({ reason }) }),
  /** #5281 — the order's one shipping charge from Settings › Shop › Orders' options (null removes it). */
  setShippingOption: (orderId: string, option_id: string | null) =>
    request<Order>(`/orders/${seg(orderId)}/shipping-option`, { method: 'PUT', body: JSON.stringify({ option_id }) }),
  cancelPaymentRequest: (orderId: string, requestId: string) =>
    request<PaymentRequestView>(`/orders/${seg(orderId)}/payment-requests/${seg(requestId)}/cancel`, { method: 'POST' }),
  linkPaymentRequest: (orderId: string, requestId: string) =>
    request<PaymentRequestView>(`/orders/${seg(orderId)}/payment-requests/${seg(requestId)}/link`, { method: 'POST' }),
  addPayment: (id: string, body: PaymentCreate) =>
    request<Payment>(`/orders/${seg(id)}/payments`, { method: 'POST', body: JSON.stringify(body) }),
  addOrderItem: (orderId: string, body: OrderItemCreate) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items`, { method: 'POST', body: JSON.stringify(body) }),
  /** #5349 — an item added to an accepted, in-production or ready order: it starts unpriced. */
  addOrderItemAfterAcceptance: (orderId: string, body: OrderItemCreate) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/after-acceptance`, { method: 'POST', body: JSON.stringify(body) }),
  /** #4777 — up to 50 items in one request, all or none (`POST /orders/{id}/items/batch`). */
  addOrderItems: (orderId: string, items: OrderItemCreate[]) =>
    request<OrderItem[]>(`/orders/${seg(orderId)}/items/batch`, { method: 'POST', body: JSON.stringify({ items }) }),
  /** #4777 — the batch on an accepted, in-production or ready order (#5349's rules). */
  addOrderItemsAfterAcceptance: (orderId: string, items: OrderItemCreate[]) =>
    request<OrderItem[]>(`/orders/${seg(orderId)}/items/after-acceptance/batch`, { method: 'POST', body: JSON.stringify({ items }) }),
  updateOrderItem: (orderId: string, itemId: string, body: OrderItemPatch) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteOrderItem: (orderId: string, itemId: string) =>
    request<void>(`/orders/${seg(orderId)}/items/${seg(itemId)}`, { method: 'DELETE' }),
  /** Undoes a cancel: the item takes the state its quotes and attempts give it again. */
  reopenOrderItem: (orderId: string, itemId: string) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/reopen`, { method: 'POST' }),
  /** #4952 — undoes a fulfilment: the latest accepted attempt no longer counts as made,
   * and the item goes back to `approved` (or `failed`). */
  unfulfilOrderItem: (orderId: string, itemId: string) =>
    // Keyed by the item on the server (`order_item:<id>:parts:<n>:return`): no Idempotency-Key.
    stockWrite<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/unfulfil`, { method: 'POST' }, null),
  cancelOrderItem: (orderId: string, itemId: string) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/cancel`, { method: 'POST' }),
  /** #4955 — a copy of the item's design, quantity and title, with no quote (a custom item
   * keeps its price); `after_acceptance` on an accepted order, as an add after acceptance. */
  duplicateOrderItem: (orderId: string, itemId: string, body: { after_acceptance?: boolean } = {}) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/duplicate`, { method: 'POST', body: JSON.stringify(body) }),
  /** #4955 — several items made by hand at once: an accepted attempt of each line's quantity,
   * all or none (`POST /orders/{id}/fulfil`). */
  fulfilOrderItems: (orderId: string, items: FulfilLine[], key?: string) =>
    stockWrite<Fulfilment[]>(`/orders/${seg(orderId)}/fulfil`, { method: 'POST', body: JSON.stringify({ items }) }, key),
  // -- an order's files (#4251, spec 2026-10-18 §6.2) ---------------------------------------
  /** Any file, on the order or (with `itemId`) on one of its items; an upload as a command. */
  addOrderAttachment: (
    orderId: string,
    itemId: string | null,
    file: File,
    fields: { role?: OrderAttachmentRole; caption?: string },
    onProgress?: (fraction: number) => void,
    /** #4251 — one of the item's attempts. */
    fulfilmentId?: string | null,
  ): Promise<OrderAttachment> =>
    uploadForm<OrderAttachment>(
      `/orders/${seg(orderId)}${itemId ? `/items/${seg(itemId)}` : ''}${itemId && fulfilmentId ? `/fulfilments/${seg(fulfilmentId)}` : ''}/attachments`,
      () => {
        const body = new FormData()
        body.append('file', file)
        if (fields.role) body.append('role', fields.role)
        if (fields.caption) body.append('caption', fields.caption)
        return body
      },
      onProgress,
    ),
  // -- design revisions (#5280, storefront spec 2026-11-02 §4) -----------------------------
  addOrderItemRevision: (orderId: string, itemId: string, body: RevisionCreate) =>
    request<Revision>(`/orders/${seg(orderId)}/items/${seg(itemId)}/revisions`, { method: 'POST', body: JSON.stringify(body) }),
  /** #5350 — a new design of an accepted item; its accepted price stays until a new quote is accepted. */
  addOrderItemRevisionAfterAcceptance: (orderId: string, itemId: string, body: RevisionCreate) =>
    request<Revision>(`/orders/${seg(orderId)}/items/${seg(itemId)}/revisions/after-acceptance`, { method: 'POST', body: JSON.stringify(body) }),
  sendOrderItemRevision: (orderId: string, itemId: string, revisionId: string) =>
    request<Revision>(`/orders/${seg(orderId)}/items/${seg(itemId)}/revisions/${seg(revisionId)}/send`, { method: 'POST' }),
  answerOrderItemRevision: (orderId: string, itemId: string, revisionId: string, body: RevisionAnswerInput) =>
    request<Revision>(`/orders/${seg(orderId)}/items/${seg(itemId)}/revisions/${seg(revisionId)}/answer`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** A file on one revision: its `render`, a `reference`, or (with `fulfilmentId`) the photo of its test print. */
  addRevisionAttachment: (
    orderId: string,
    itemId: string,
    revisionId: string,
    file: File,
    opts: { role: OrderAttachmentRole; caption?: string; fulfilmentId?: string | null },
    onProgress?: (fraction: number) => void,
  ): Promise<OrderAttachment> =>
    uploadForm<OrderAttachment>(
      `/orders/${seg(orderId)}/items/${seg(itemId)}/revisions/${seg(revisionId)}/attachments`,
      () => {
        const body = new FormData()
        body.append('file', file)
        body.append('role', opts.role)
        if (opts.caption) body.append('caption', opts.caption)
        if (opts.fulfilmentId) body.append('fulfilment_id', opts.fulfilmentId)
        return body
      },
      onProgress,
    ),
  /** A test print of the item's newest revision: one copy, an attempt of purpose `test`. */
  testPrintRevision: (orderId: string, itemId: string, revisionId: string, body: PrintRunRequest) =>
    command<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/revisions/${seg(revisionId)}/test-print`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** A test-print photo of an accepted revision, copied into its template's photos. */
  revisionPhotoToModel: (orderId: string, attachmentId: string) =>
    command<ModelSummary>(`/orders/${seg(orderId)}/attachments/${seg(attachmentId)}/to-model`, { method: 'POST' }),
  updateOrderAttachment: (orderId: string, id: string, body: OrderAttachmentPatch) =>
    request<OrderAttachment>(`/orders/${seg(orderId)}/attachments/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteOrderAttachment: (orderId: string, id: string) =>
    request<void>(`/orders/${seg(orderId)}/attachments/${seg(id)}`, { method: 'DELETE' }),
  /** The file itself: inline for a photo, video or PDF; with `download`, always a download. */
  orderAttachmentUrl: (orderId: string, id: string, download = false) =>
    `${API_BASE}/orders/${seg(orderId)}/attachments/${seg(id)}/content${download ? '?download=true' : ''}`,
  /** A PNG, JPEG or WebP photo shrunk to a WebP; 404 for anything else. */
  orderAttachmentThumbnailUrl: (orderId: string, id: string) =>
    `${API_BASE}/orders/${seg(orderId)}/attachments/${seg(id)}/thumbnail`,
  /** Marks one of the item's images as what was delivered, or with null clears the mark. */
  setItemDelivered: (orderId: string, itemId: string, attachmentId: string | null) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/delivered`, {
      method: 'PUT',
      body: JSON.stringify({ attachment_id: attachmentId }),
    }),
  quoteOrderItem: (orderId: string, itemId: string, body: ManualQuoteInput) =>
    request<Quote>(`/orders/${seg(orderId)}/items/${seg(itemId)}/quotes`, { method: 'POST', body: JSON.stringify(body) }),
  /** #4777 — an `archive` quote: priced from what a past print used, no re-slice. */
  quoteItemFromArchive: (orderId: string, itemId: string, body: ArchiveQuoteRequest) =>
    request<Quote>(`/orders/${seg(orderId)}/items/${seg(itemId)}/quotes/archive`, { method: 'POST', body: JSON.stringify(body) }),
  /** #4250 — the `order_item_quote` operation: render if needed, slice every plate with the
   * dialog's choices, price with the book; followed to the quote as every command is. */
  /** `onAccepted` (#4693): the quote is running as its operation, past its check, with that operation. */
  quoteItem: (orderId: string, itemId: string, body: SliceQuoteRequest, onAccepted?: (operation: OperationAccepted) => void, signal?: AbortSignal) =>
    command<Quote>(
      `/orders/${seg(orderId)}/items/${seg(itemId)}/quote`,
      { method: 'POST', body: JSON.stringify(body), signal },
      undefined,
      undefined,
      onAccepted,
    ),
  /** #6324 — the `order_item_render` operation: the item's design rendered (a finished render
   * of its key reused), its output saved and set on the item, so "Quote from a slice…" has an output to open
   * the print dialog on. Followed to the item as every command is. */
  renderItem: (orderId: string, itemId: string, onAccepted?: (operation: OperationAccepted) => void, signal?: AbortSignal) =>
    command<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/render`, { method: 'POST', signal }, undefined, undefined, onAccepted),
  /** #4719 — the `order_item_print` operation: a print run of the item's output with the
   * dialog's choices, every plate, the quantity still to print; followed to the attempt
   * it recorded, the item `queued`. */
  printItem: (orderId: string, itemId: string, body: OrderItemPrintRequest) =>
    command<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/print`, { method: 'POST', body: JSON.stringify(body) }),
  /** #9090 — the same operation from a settings re-quote: its run accepts the quote with
   * `price_policy`, then prints the quote's own slice; followed to the attempt. */
  printRequotedItem: (orderId: string, itemId: string, quoteId: string, body: RequotePrintRequest) =>
    command<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/quotes/${seg(quoteId)}/print`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /**
   * #4736 — the slice quotes still running, as the activity index lists them: each row's
   * `subject` is `order_item:<id>`, its `id` `operation:<operation id>`. Running quotes are
   * few (each is minutes of slicing), so one page holds them.
   */
  runningQuotes: () =>
    request<ActivityPage>(`/activity?${new URLSearchParams([...SLICE_KINDS.map((kind) => ['kind', kind]), ['status', 'running'], ['limit', '200']])}`),
  /**
   * #5554 — the newest `failed` activity row of each item's slice quotes, by item id: a
   * failure the page did not start (over MCP, in another tab) shows on its item with its
   * start and end. The rows carry no error; `followQuote` reads it. #5585 — filtered by
   * each item's subject, so no other order's failures push one off the page. #5596 — one
   * request per `ACTIVITY_SUBJECTS` items (the route's bound), since the oldest item's
   * `created_at`, one row per subject. #5599 — a request that fails drops its own items
   * only: the map holds the other requests' rows. A failed quote whose row stayed
   * `running` is not here; `useSliceQuotes` finds it.
   */
  failedQuotes: async (items: readonly { id: string; created_at: string }[]) => {
    const newest = new Map<string, Activity>()
    for (let at = 0; at < items.length; at += ACTIVITY_SUBJECTS) {
      const chunk = items.slice(at, at + ACTIVITY_SUBJECTS)
      const since = chunk.reduce((a, b) => (Date.parse(b.created_at) < Date.parse(a) ? b.created_at : a), chunk[0]!.created_at)
      const query = new URLSearchParams([...SLICE_KINDS.map((kind) => ['kind', kind]), ['status', 'failed'], ['since', since], ['limit', '1']])
      for (const item of chunk) query.append('subject', `${ORDER_ITEM}${item.id}`)
      // #5599 — a failed chunk loses its own items' failures only, not the other chunks'.
      let page: ActivityPage
      try {
        page = await request<ActivityPage>(`/activity?${query}`)
      } catch (cause) {
        console.debug('could not read the failed slice quotes of some items; they show none', cause)
        continue
      }
      for (const row of page.items) {
        if (row.subject.startsWith(ORDER_ITEM)) newest.set(row.subject.slice(ORDER_ITEM.length), row)
      }
    }
    return newest
  },
  /**
   * #4736 — a slice quote another page started, followed to its quote as `quoteItem` follows
   * its own (`followRunning`). `onRunning` is told once the first read finds it still
   * running: an activity row can say running of one that has already ended.
   */
  followQuote: async (operationId: string, signal?: AbortSignal, onRunning?: () => void) => {
    const op = await reattach(() => request<Operation>(`/operations/${seg(operationId)}`, { signal }), signal)
    if (op.status === 'running') onRunning?.()
    return followRunning<Quote>(op, signal)
  },
  // -- the price book and the rough estimate (#4250, spec 2026-10-18 §5.1, §5.3) -------------
  /** `includeArchived` lists the archived filaments too, for the editor that unarchives them (#4977). */
  priceBook: (includeArchived = false) => request<PriceBook>(`/orders/price-book${includeArchived ? '?include_archived=true' : ''}`),
  setPriceBook: (body: PolicyUpdate) => request<PriceBook>('/orders/price-book', { method: 'PUT', body: JSON.stringify(body) }),
  createFilament: (body: FilamentInput) =>
    request<Filament>('/orders/price-book/filaments', { method: 'POST', body: JSON.stringify(body) }),
  updateFilament: (id: string, body: FilamentPatch) =>
    request<Filament>(`/orders/price-book/filaments/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  archiveFilament: (id: string) => request<Filament>(`/orders/price-book/filaments/${seg(id)}/archive`, { method: 'POST' }),
  // -- a registry printer's machine rate (#4625, order operations spec 2026-11-07 §6) ----------
  machineRate: (printerId: string) => request<MachineRateView>(`/printers/${seg(printerId)}/machine-rate`),
  /** Replaces the printer's inputs whole; the answer is the rate they give now. */
  setMachineRate: (printerId: string, body: MachineRateInputs) =>
    request<MachineRateView>(`/printers/${seg(printerId)}/machine-rate`, { method: 'PUT', body: JSON.stringify(body) }),
  /** The printer is priced at the price book's machine rate again. */
  deleteMachineRate: (printerId: string) => request<void>(`/printers/${seg(printerId)}/machine-rate`, { method: 'DELETE' }),
  /**
   * #6665 — "Read from Bambuddy": reads the printer's maintenance log now and answers the view.
   * 409 `not_linked` or `no_machine_rate`, 503 `log_unavailable` (the stored events stay).
   */
  importMachineRate: (printerId: string) => request<MachineRateView>(`/printers/${seg(printerId)}/machine-rate/import`, { method: 'POST' }),
  /** #6665 — one row's every event, newest first, a page at a time (`next`: the page after). */
  machineRateEvents: (printerId: string, query: { kind: 'task' | 'part'; name: string; cursor?: string | null }) => {
    const params = new URLSearchParams({ kind: query.kind, name: query.name })
    if (query.cursor) params.set('cursor', query.cursor)
    return request<MachineRateEventPage>(`/printers/${seg(printerId)}/machine-rate/events?${params}`)
  },
  /**
   * #5774 (spec 2026-11-17 §5) — a maintenance task done or a wear part replaced, logged here.
   * With no `hours_at`, the backend fills it from the printer's counter; a retry with the same
   * `source` writes once.
   */
  addMachineRateEvent: (printerId: string, body: MachineRateEventCreate) =>
    request<MachineRateEvent>(`/printers/${seg(printerId)}/machine-rate/events`, { method: 'POST', body: JSON.stringify(body) }),
  /** Corrects a logged event; on one read from Bambuddy, only its minutes, consumables and notes. */
  patchMachineRateEvent: (printerId: string, eventId: string, body: MachineRateEventPatch) =>
    request<MachineRateEvent>(`/printers/${seg(printerId)}/machine-rate/events/${seg(eventId)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  /** A ScadBuddy event only: one read from Bambuddy is 409 `imported_event`. */
  deleteMachineRateEvent: (printerId: string, eventId: string) =>
    request<void>(`/printers/${seg(printerId)}/machine-rate/events/${seg(eventId)}`, { method: 'DELETE' }),
  // -- the storefront's listings (#5282, spec 2026-11-02 §5.3) ---------------------------------
  /** #6157 — one page of the listings: searched, filtered and sorted on the server. */
  storefrontListings: (query: URLSearchParams = new URLSearchParams()) =>
    request<StorefrontListingPage>(`/storefront/listings${query.size ? `?${query}` : ''}`),
  /** #6157 — one listing whole, for its editor. */
  storefrontListing: (id: string) => request<StorefrontListing>(`/storefront/listings/${seg(id)}`),
  /** #6157 — the listing put at `place` (from 1) in the public site's order. */
  moveStorefrontListing: (id: string, place: number) =>
    request<StorefrontListing>(`/storefront/listings/${seg(id)}/move`, { method: 'POST', body: JSON.stringify({ place }) }),
  createStorefrontListing: (body: StorefrontListingInput) =>
    request<StorefrontListing>('/storefront/listings', { method: 'POST', body: JSON.stringify(body) }),
  /** Replaces the listing whole and unpublishes it; `updatedAt` is the `updated_at` the editor read. */
  updateStorefrontListing: (id: string, body: StorefrontListingInput, updatedAt: string) =>
    request<StorefrontListing>(`/storefront/listings/${seg(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ listing: body, updated_at: updatedAt }),
    }),
  /**
   * #6213 — the listing's pictures (ids of its template's images, in order), nothing else
   * changed. A draft stays a draft; a published listing is published again and stays live.
   */
  setStorefrontListingMedia: (id: string, mediaIds: string[], updatedAt: string) =>
    request<StorefrontListing>(`/storefront/listings/${seg(id)}/media`, {
      method: 'PUT',
      body: JSON.stringify({ media_ids: mediaIds, updated_at: updatedAt }),
    }),
  /** #6710 §5.4 — an image for a file listing, kept for it; answers its id, `upload:<sha256>`. */
  uploadStorefrontListingPicture: (id: string, file: File) =>
    uploadForm<{ id: string }>(`/storefront/listings/${seg(id)}/pictures`, () => {
      const body = new FormData()
      body.append('file', file)
      return body
    }),
  /** #6710 §9.3 — plate `plate`'s picture in the copy of the file the listing pins. */
  storefrontListingPlateUrl: (id: string, plate: number) => `${API_BASE}/storefront/listings/${seg(id)}/plates/${plate}.png`,
  publishStorefrontListing: (id: string) =>
    request<StorefrontListing>(`/storefront/listings/${seg(id)}/publish`, { method: 'POST' }),
  unpublishStorefrontListing: (id: string) =>
    request<StorefrontListing>(`/storefront/listings/${seg(id)}/unpublish`, { method: 'POST' }),
  /** #6237 — the listing's colour combinations, the cap, and how many are ready. */
  storefrontListingPrepare: (id: string) => request<ListingPrepareProgress>(`/storefront/listings/${seg(id)}/prepare`),
  /** #6237 — queue a render of every colour combination; 422 over the cap or with no colour. */
  prepareStorefrontListing: (id: string) =>
    request<ListingPrepareStarted>(`/storefront/listings/${seg(id)}/prepare`, { method: 'POST' }),
  /** Every listing's id, in the order the public site shows them. */
  orderStorefrontListings: (ids: string[]) =>
    request<StorefrontListing[]>('/storefront/listings/order', { method: 'PUT', body: JSON.stringify({ ids }) }),
  deleteStorefrontListing: (id: string) => request<void>(`/storefront/listings/${seg(id)}`, { method: 'DELETE' }),
  unarchiveFilament: (id: string) => request<Filament>(`/orders/price-book/filaments/${seg(id)}/unarchive`, { method: 'POST' }),
  /** #4253 §8.3, #9301: the filament records made or updated from ScadBuddy's spools; core's price_book subscriber also runs this import on spool, type and price-setting changes. */
  importSpools: () => request<SpoolImport>('/orders/price-book/import-spools', { method: 'POST' }),
  fillDensities: () => request<DensityFill>('/orders/price-book/fill-densities', { method: 'POST' }),
  /** A rough estimate (§5.3), never a quote: nothing is recorded. */
  orderEstimate: (outputId: string, filamentId: string) =>
    request<OrderEstimate>(`/orders/estimate?${new URLSearchParams({ output_id: outputId, filament_id: filamentId })}`),
  /** #5328, job cost spec §6.3: the model's real cost per unit in its last fulfilled jobs,
   * in `currency`, and whether `unitPrice` warns (`warning`, `below_cost`). Advice only.
   * With `itemId` (#5543), the item's parts at today's unit costs are in the unit cost. */
  unitCostHistory: (slug: string, currency: string, unitPrice: number, itemId?: string) =>
    request<UnitCostHistory>(
      `/orders/history/unit-cost?${new URLSearchParams({ slug, currency, unit_price_minor: String(unitPrice), ...(itemId ? { item_id: itemId } : {}) })}`,
    ),
  // -- order parts and model rules (#5543, job cost spec §11); a part is an inventory item (#7067) --
  partRule: (slug: string) => request<PartRule>(`/parts/rules/${seg(slug)}`),
  setPartRule: (slug: string, lines: PartRuleLine[]) => request<PartRule>(`/parts/rules/${seg(slug)}`, { method: 'PUT', body: JSON.stringify({ lines }) }),
  orderParts: (orderId: string) => request<OrderParts>(`/orders/${seg(orderId)}/parts`),
  setItemParts: (orderId: string, itemId: string, parts: ItemPart[]) =>
    request<ItemPartRow[]>(`/orders/${seg(orderId)}/items/${seg(itemId)}/parts`, { method: 'PUT', body: JSON.stringify({ parts }) }),
  /** #4673 — the image a slice quote's sliced file holds for `plate` (404 when it holds none). */
  quotePlateThumbnailUrl: (orderId: string, itemId: string, quoteId: string, plate: number) =>
    `${API_BASE}/orders/${seg(orderId)}/items/${seg(itemId)}/quotes/${seg(quoteId)}/plates/${plate}/thumbnail`,
  /** #5283 — the shop accepts a revision or a quote for a storefront order's customer, with a reason. */
  acceptForCustomer: (orderId: string, itemId: string, body: AcceptForCustomerInput) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/accept-for-customer`, { method: 'POST', body: JSON.stringify(body) }),
  acceptOrderQuote: (orderId: string, itemId: string, quoteId: string) =>
    request<OrderItem>(`/orders/${seg(orderId)}/items/${seg(itemId)}/quotes/${seg(quoteId)}/accept`, { method: 'POST' }),
  recordFulfilment: (orderId: string, itemId: string, body: FulfilmentInput) =>
    request<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/fulfilments`, { method: 'POST', body: JSON.stringify(body) }),
  updateFulfilment: (orderId: string, itemId: string, fulfilmentId: string, body: FulfilmentInput) =>
    request<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/fulfilments/${seg(fulfilmentId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  acceptFulfilment: (orderId: string, itemId: string, fulfilmentId: string) =>
    // Keyed by the item on the server (`order_item:<id>:parts:<n>`): no Idempotency-Key.
    stockWrite<Fulfilment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/fulfilments/${seg(fulfilmentId)}/accept`, { method: 'POST' }, null),
  /** #4253 §8.2 — the attempt's Bambuddy archives and what each offers to copy. */
  attemptArchives: (orderId: string, itemId: string, fulfilmentId: string) =>
    request<AttemptArchives>(`/orders/${seg(orderId)}/items/${seg(itemId)}/fulfilments/${seg(fulfilmentId)}/archives`),
  /** #4253 §8.2 — the `order_attempt_copy` operation: an archive's finish photo or timelapse
   * kept as the item's attachment. */
  copyArchiveMedia: (orderId: string, itemId: string, fulfilmentId: string, archiveId: number, body: ArchiveCopy) =>
    command<OrderAttachment>(`/orders/${seg(orderId)}/items/${seg(itemId)}/fulfilments/${seg(fulfilmentId)}/archives/${archiveId}/copy`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  addShipment: (orderId: string, body: ShipmentInput) =>
    request<Shipment>(`/orders/${seg(orderId)}/shipments`, { method: 'POST', body: JSON.stringify(body) }),
  updateShipment: (orderId: string, shipmentId: string, body: ShipmentEdit) =>
    request<Shipment>(`/orders/${seg(orderId)}/shipments/${seg(shipmentId)}`, { method: 'PATCH', body: JSON.stringify(body) }),

  /** #313 — Bambuddy's folder tree and one folder's files; `all` adds sliced files and STLs. */
  /** `fileId` in place of `folderId` lists the folder that file is in (#2165). */
  listLibrary: (query: { folderId: number | null; all: boolean; fileId?: number }) => {
    const search = new URLSearchParams()
    if (query.folderId !== null) search.set('folder_id', String(query.folderId))
    else if (query.fileId !== undefined) search.set('file_id', String(query.fileId))
    if (query.all) search.set('all', 'true')
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<LibraryListing>(`/print/library${suffix}`)
  },

  /**
   * #2290 — one page of a folder's files, in the listing's order, with the tree. `after`
   * is the last file id of the page before; `fileId` beside a `folderId` stretches the
   * first page down to that file. `total` is how many files the folder lists.
   */
  listLibraryPage: async (
    query: { folderId: number | null; all: boolean; fileId?: number },
    page: { limit: number; after?: number },
  ): Promise<LibraryListing & { total: number }> => {
    const search = new URLSearchParams({ limit: String(page.limit) })
    if (query.folderId !== null) search.set('folder_id', String(query.folderId))
    if (query.fileId !== undefined) search.set('file_id', String(query.fileId))
    if (query.all) search.set('all', 'true')
    if (page.after !== undefined) search.set('after', String(page.after))
    const response = await send(`${API_BASE}/print/library?${search}`, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new ApiError(await readProblem(response))
    const listing = (await response.json()) as LibraryListing
    return { ...listing, total: Number(response.headers.get('X-Total-Count') ?? (listing.files ?? []).length) }
  },

  /** #3630 — library files whose name or folder holds every word, from every folder. */
  searchLibrary: (query: { q: string; all: boolean; fresh?: boolean; types?: readonly ('3mf' | 'stl')[] }, signal?: AbortSignal) => {
    const search = new URLSearchParams({ q: query.q })
    if (query.all) search.set('all', 'true')
    // #6710 §9.2 — only files of these types; `all` is then ignored.
    for (const type of query.types ?? []) search.append('types', type)
    if (query.fresh) search.set('fresh', 'true')
    return request<LibrarySearch>(`/print/library/search?${search}`, { signal })
  },

  /** #2167 — files to Bambuddy's trash; the ones it skipped come back in `skipped`. */
  deleteLibraryFiles: (fileIds: number[]) =>
    command<LibraryDeleteResult>('/print/library/delete', {
      method: 'POST',
      body: JSON.stringify({ file_ids: fileIds }),
    }),

  /** #2167 — a delete's Undo: the files back from Bambuddy's trash. */
  restoreLibraryFiles: (fileIds: number[]) =>
    command<LibraryRestoreResult>('/print/library/restore', {
      method: 'POST',
      body: JSON.stringify({ file_ids: fileIds }),
    }),

  /** #2670 — files into another folder (`null`, the top level), each under its own id. */
  moveLibraryFiles: (fileIds: number[], folderId: number | null) =>
    command<LibraryMoveResult>('/print/library/move', {
      method: 'POST',
      body: JSON.stringify({ file_ids: fileIds, folder_id: folderId }),
    }),

  /** #2670 — a copy of each file in a folder (`null`, the top level), each a new file. */
  copyLibraryFiles: (fileIds: number[], folderId: number | null) =>
    command<LibraryCopyResult>('/print/library/copy', {
      method: 'POST',
      body: JSON.stringify({ file_ids: fileIds, folder_id: folderId }),
    }),

  /** #5355 — a copy between Bambuddy's library and ScadBuddy's own, started as a job; the same request joins a running one. */
  startLibraryCopy: (body: LibraryCopyRequest) =>
    request<LibraryCopyStarted>('/print/library-copies', { method: 'POST', body: JSON.stringify(body) }),

  /** #5355 — a library copy's counts, whether it runs, and its files' outcomes. */
  getLibraryCopy: (copyId: string) => request<LibraryCopyStatus>(`/print/library-copies/${seg(copyId)}`),

  /** #5355 — Bambuddy's library (every file type) as a copy's source, whichever library the page serves. */
  getBambuddyLibrary: (folderId: number | null) =>
    request<LibraryListing>(`/print/bambuddy-library${folderId === null ? '' : `?folder_id=${folderId}`}`),

  /** #4703 — uploads a file into a library folder (`null` is the top level); its name is the library name. */
  uploadLibraryFile: (file: File, folderId: number | null) => {
    const body = new FormData()
    body.append('file', file, file.name)
    if (folderId !== null) body.append('folder_id', String(folderId))
    return command<LibraryEntryUpdated>('/print/library/files', { method: 'POST', body })
  },

  /** #2670 — a new name for a file, its extension kept. */
  renameLibraryFile: (fileId: number, filename: string) =>
    command<LibraryRenameResult>('/print/library/rename', {
      method: 'POST',
      body: JSON.stringify({ file_id: fileId, filename }),
    }),

  /** #3650 — a folder renamed, or moved under another (`parent_id` 0 is the top level). */
  updateLibraryFolder: (folderId: number, update: LibraryFolderUpdate) =>
    command<LibraryFolder>(`/print/library/folders/${folderId}`, {
      method: 'PATCH',
      body: JSON.stringify(update),
    }),

  /** #3650 — a new folder, at the top level without `parent_id`. */
  createLibraryFolder: (body: LibraryFolderCreate) =>
    command<LibraryFolder>('/print/library/folders', { method: 'POST', body: JSON.stringify(body) }),

  /** #3650 — a folder and everything in it: its files to Bambuddy's trash, then its folders. */
  deleteLibraryFolder: (folderId: number) =>
    command<LibraryFolderDeleteResult>(`/print/library/folders/${folderId}/delete`, { method: 'POST' }),

  libraryThumbnailUrl: (fileId: number) => `${API_BASE}/print/library/${fileId}/thumbnail`,
  /** #5321 — one library file by id, whatever its type, with its folder's path. */
  getLibraryFile: (fileId: number) => request<LibraryFileEntry>(`/print/library/${fileId}`),
  /** #6395 — a library file's associations, both ways, with the implied ones (`id` null). */
  getLibraryAssociations: (fileId: number) => request<Associations>(`/print/library/${fileId}/associations`),
  /** #6395 — the library files associated with a model, with the implied ones. */
  getModelAssociations: (slug: string) => request<Associations>(`/models/${seg(slug)}/associations`),
  /** #6395 — the file is `relation` the target, said from the file's side. */
  associateLibraryFile: (fileId: number, body: AssociationRequest) =>
    request<Association>(`/print/library/${fileId}/associations`, { method: 'POST', body: JSON.stringify(body) }),
  removeAssociation: (id: string) => request<void>(`/print/library/associations/${seg(id)}`, { method: 'DELETE' }),
  /** #1031 — the library file itself, always served as a download. */
  libraryFileUrl: (fileId: number) => `${API_BASE}/print/library/${fileId}/file`,

  libraryPlateThumbnailUrl: (fileId: number, index: number) =>
    `${API_BASE}/print/library/${fileId}/plates/${index}/thumbnail`,

  /** #1723 — one plate of the library file as a preview mesh (#1753). */
  libraryPreviewGlbUrl: (fileId: number, plate: number) =>
    `${API_BASE}/print/library/${fileId}/preview.glb?plate=${plate}`,

  /** #2349 — library files' names by id; `name: null` for one Bambuddy no longer has. */
  libraryFileNames: (ids: readonly number[]) =>
    request<LibraryFileName[]>(`/print/library/names?${ids.map((id) => `ids=${id}`).join('&')}`),
  getLibraryPlates: (fileId: number) => request<OutputPlate[]>(`/print/library/${fileId}/plates`),

  /** #1863 — the objects Arrange reads from a file ScadBuddy did not make. */
  getLibraryObjects: (fileId: number) => request<LibraryFileObjects>(`/print/library/${fileId}/objects`),

  getLibraryChoices: (fileId: number, printerId?: number | null, printer?: string | null) => {
    const search = choicesSearch(printerId, printer)
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<ChoicesView>(`/print/library/${fileId}/choices${suffix}`)
  },

  getLibraryFilaments: (
    fileId: number,
    query: FilamentsQuery = {},
  ) => {
    const search = filamentSearch(query)
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<FilamentOptions>(`/print/library/${fileId}/filaments${suffix}`)
  },

  /** #742 — followed to its end like an output's run (`runPrint`). */
  runLibraryPrint: (fileId: number, body: PrintRunRequest, signal?: AbortSignal, within?: Within) =>
    followPrintRun(`/print/library/${fileId}/run`, body, signal, within),

  /** #1751 — the file's newest print, as `getPrintProgress` is an output's; `null` when
   * ScadBuddy never queued it. */
  getLibraryPrintProgress: (fileId: number) =>
    request<PrintProgress | null>(`/print/library/${fileId}/progress`),

  /** #1751 — as `attachToProject`; without ids, the file's newest run is filed. */
  attachLibraryToProject: (fileId: number, body: ProjectAttach) =>
    command<AttachResult>(`/print/library/${fileId}/project`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  checkLibraryPrint: (fileId: number, body: PrintRunRequest, processValues = false) =>
    request<PrintCheck>(`/print/library/${fileId}/check${processValues ? '?process_values=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** #2169 — slice the dialog's choices for a library file in the background; `fresh` as `previewSlice`'s. */
  previewLibrarySlice: (fileId: number, body: PrintRunRequest, fresh = false) =>
    command<PreviewStarted>(`/print/library/${fileId}/preview-slice${fresh ? '?fresh=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** #2672 — a batch print over library files, opened on the first file's step. */
  createPrintBatch: (files: NewBatchFile[]) =>
    request<PrintBatch>('/print/batches', { method: 'POST', body: JSON.stringify({ files }) }),

  /** #2672 — a batch print as it was left, to resume it. */
  getPrintBatch: (batchId: string) => request<PrintBatch>(`/print/batches/${seg(batchId)}`),

  /** #2718 review — batches kept with a file still being checked, to resume one. */
  listPendingPrintBatches: () => request<PrintBatch[]>('/print/batches'),

  /** #2672 — the step in view: a file's position, or the file count for the review. */
  putPrintBatchStep: (batchId: string, step: number) =>
    request<PrintBatch>(`/print/batches/${seg(batchId)}/step`, {
      method: 'PUT',
      body: JSON.stringify({ step }),
    }),

  /** #2672 — one file's choices, or that it is skipped or removed. */
  putPrintBatchItem: (batchId: string, position: number, choice: BatchChoice) =>
    request<PrintBatch>(`/print/batches/${seg(batchId)}/items/${position}`, {
      method: 'PUT',
      body: JSON.stringify(choice),
    }),

  /**
   * #9479 — starts Queue all, which runs on the server as a workflow: each chosen file's
   * library run in turn. Answers once it has started (`queueing` true); read the batch
   * again until `queueing` is false. Sent again while it runs, it joins that run.
   */
  queuePrintBatch: (batchId: string, signal?: AbortSignal) =>
    request<PrintBatch>(`/print/batches/${seg(batchId)}/queue`, { method: 'POST', signal }),

  /** #2672 — forgets the batch; whatever it queued stays queued. */
  deletePrintBatch: (batchId: string) =>
    request<void>(`/print/batches/${seg(batchId)}`, { method: 'DELETE' }),

  /** #2672 — one run as it stands, for a batch's per-file result. */
  getPrintRun: (runId: string) => request<PrintRun>(`/print/runs/${seg(runId)}`),

  /** #11777 — every print ScadBuddy has still to start, with what each waits for. */
  listWaitingPrints: () => request<WaitingPrint[]>('/print/runs/waiting'),

  /** #11779 — the order one printer's waiting prints start in; answers as `listWaitingPrints`. */
  orderWaitingPrints: (printer: string, runIds: string[]) =>
    request<WaitingPrint[]>('/print/runs/waiting/order', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ printer, run_ids: runIds }),
    }),

  /** #4942 — stops the prints a native run has not started yet; the one printing carries on. */
  stopPrintRun: (runId: string) => request<PrintRun>(`/print/runs/${seg(runId)}/stop`, { method: 'POST' }),

  /** #4939 — the plate is clear, so a native run waiting for it starts its next print. */
  confirmPlateClear: (runId: string) =>
    request<PrintRun>(`/print/runs/${seg(runId)}/plate-cleared`, { method: 'POST' }),

  /** #10167 — a native run held for the supports its slicer asked for may print without them. */
  confirmPrintWithoutSupports: (runId: string) =>
    request<PrintRun>(`/print/runs/${seg(runId)}/supports-confirmed`, { method: 'POST' }),

  putLibraryChoices: (fileId: number, body: ModelPrintChoices) =>
    request<ModelPrintChoices>(`/print/library/${fileId}/choices`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  listFonts: () => request<FontFamily[]>('/fonts'),

  /** #2358 — the characters of `text` the font has no glyph for, which a render leaves out. */
  getGlyphs: (font: string, text: string) =>
    request<GlyphCoverage>(`/fonts/glyphs?${new URLSearchParams({ font, text })}`),

  /** The Google Fonts catalogue, fetched and cached server-side — no API key in the browser. */
  listFontCatalogue: (query: { q?: string; category?: string; limit?: number } = {}) => {
    const search = new URLSearchParams()
    if (query.q) search.set('q', query.q)
    if (query.category) search.set('category', query.category)
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    const suffix = search.size > 0 ? `?${search}` : ''
    return request<FontCatalogue>(`/fonts/catalogue${suffix}`)
  },

  /** Downloads the family onto the data volume so the renderer can resolve it. */
  installFont: (family: string) =>
    command<InstalledFamily>('/fonts/install', {
      method: 'POST',
      body: JSON.stringify({ family }),
    }),

  /** #81 — an absent or unknown model answers with the configured default plate. */
  getPlate: (model: string | null) =>
    request<Plate>(model ? `/plate?${new URLSearchParams({ model })}` : '/plate'),

  /**
   * #81 — whether a model of `size` can be sent to `model`'s printer, judged by the same
   * placement the send runs. `colours` above one needs a prime tower, as it does there.
   */
  getPlateFit: (model: string | null, size: number[], colours: number) => {
    const [x = 0, y = 0, z = 0] = size
    const search = new URLSearchParams({
      x: String(x),
      y: String(y),
      z: String(z),
      colours: String(Math.max(colours, 1)),
    })
    if (model) search.set('model', model)
    return request<PlateFit>(`/plate/fit?${search}`)
  },

  listPlates: () => request<PlateCatalogue>('/plates'),

  /** #93 — the curated catalogue: libraries the server knows, each with a suggested ref. */
  listLibraries: () => request<CatalogueLibrary[]>('/libraries'),

  /**
   * Clones the library at `ref` server-side and pins the resolved commit into this
   * model only. `url`/`ref` default to the catalogue's; re-pinning is the same call.
   * A command (#1054): a clone past the server's deadline is followed to the model.
   */
  pinModelLibrary: (slug: string, name: string, body: LibraryPinRequest) =>
    command<ModelSummary>(`/models/${seg(slug)}/libraries/${seg(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /** #169 — library checkouts on the volume, with the models whose live pins read each. */
  listInstalledLibraries: () => request<InstalledLibrary[]>('/libraries/installed'),

  /** #2770 — removes one checkout from the volume; a 409 while any live pin or running render reads it. */
  removeLibraryCheckout: (name: string, commit: string) =>
    command<void>(`/libraries/${seg(name)}?commit=${encodeURIComponent(commit)}`, { method: 'DELETE' }),

  /** #169 — every model whose live model.json pins `name`; nulls for an unreadable entry. */
  listLibraryUsers: (name: string) => request<LibraryUser[]>(`/libraries/${seg(name)}/users`),

  /**
   * #169 — a dry run of re-pinning: clones `name` at `ref` from the model's own pin URL
   * and parse-checks the model against it. Nothing is recorded. It holds the server's
   * checkout gate for the whole check, so callers run one at a time, on request.
   */
  checkModelLibrary: (slug: string, name: string, body: LibraryCheckRequest, signal?: AbortSignal) =>
    request<LibraryCheck>(`/models/${seg(slug)}/libraries/${seg(name)}/check`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    }),

  /** #169 — re-pins from the URL the model already pins, at `ref`; one commit per model. */
  repinModelLibrary: (slug: string, name: string, body: LibraryRepinRequest) =>
    command<ModelSummary>(`/models/${seg(slug)}/libraries/${seg(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  /**
   * #1285 — what each `include`/`use` of the saved source resolves to, a library that
   * would provide each unresolved one, and the `font = "…"` families not installed.
   * Read-only; nothing is cloned.
   */
  checkDependencies: (slug: string) =>
    request<DependencyReport>(`/models/${seg(slug)}/dependencies`, { method: 'POST' }),

  /** With `index` (#217), only the invalid entry at that position of `libraries`. */
  unpinModelLibrary: (slug: string, name: string, index?: number) =>
    command<ModelSummary>(
      `/models/${seg(slug)}/libraries/${seg(name)}${index === undefined ? '' : `?index=${index}`}`,
      { method: 'DELETE' },
    ),

  /**
   * #1039 — callers that ask at once share one request: the shell's unit and link
   * loaders and the page all read it on the same load. Nothing is kept once it
   * answers, so a later call always reads afresh, and a save stops later callers
   * joining a read that started before it, as does one that has hung past
   * `SETTINGS_SHARE_MS` (#1856). Each caller gets its own copy. `signal` ends this
   * caller's wait with its reason; the shared request goes on for the others.
   */
  getSettings: (signal?: AbortSignal): Promise<Settings> => {
    const now = Date.now()
    if (!settingsInFlight || now - settingsInFlight.started >= SETTINGS_SHARE_MS) {
      const scope = new ReadScope()
      const shared = {
        read: inReadScope(scope, () => request<Settings>('/settings')).finally(() => {
          if (settingsInFlight === shared) settingsInFlight = undefined
        }),
        started: now,
        scope,
      }
      settingsInFlight = shared
    }
    // A caller joining it saw only what it saw.
    adoptScope(settingsInFlight.scope)
    const copy = settingsInFlight.read.then((settings) => structuredClone(settings))
    return signal ? untilAborted(copy, signal) : copy
  },

  putSettings: (body: SettingsUpdate) => {
    settingsInFlight = undefined
    return request<Settings>('/settings', { method: 'PUT', body: JSON.stringify(body) })
  },

  /** #6153, #6574 — the price book's materials, and the filament types a material can name. */
  storefrontSliceOptions: () => request<ProfileOptions>('/storefront/slice-profile/options'),

  getPrintOptions: () => request<PrintOptionsState>('/settings/print-options'),

  /** Replaces one scope wholesale; an all-unset `options` clears it. */
  putPrintOptions: (body: PrintOptionsUpdate) =>
    request<PrintOptionsView>('/settings/print-options', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  /** Tests what is *stored*, so the key never travels back out of the server. */
  testSettings: () => request<ConnectionTest>('/settings/test', { method: 'POST' }),

  getBambuddyTargets: () => request<BambuddyTargets>('/settings/targets'),

  /** #322 — Bambuddy's version and whether it captures a finish photo; read-only. */
  getBambuddyStatus: () => request<BambuddyStatus>('/settings/bambuddy'),

  /** #322 — what the print dialog remembers. Each entry is forgotten by its own route. */
  getRemembered: () => request<RememberedChoices>('/settings/remembered'),

  forgetAllRemembered: () => request<RememberedChoices>('/settings/remembered', { method: 'DELETE' }),

  /** #599 — forgets the printer and nozzle one Bambuddy project last printed on. */
  forgetRememberedProject: (projectId: number | string) =>
    request<RememberedChoices>(`/settings/remembered/projects/${projectId}`, { method: 'DELETE' }),

  registerSidebar: () =>
    command<SidebarLink>('/settings/register-sidebar', { method: 'POST' }),

  /**
   * #982 — the headless browser's allow and deny lists, and the origins approved in each
   * chat, served by the agent service. Fails (404 or 503) without the agent or its database.
   */
  getBrowserOrigins: () => request<BrowserOriginsSetting>('/ai/settings/browser-origins'),

  putBrowserOrigins: (lists: { allow: string[]; deny: string[] }) =>
    request<BrowserOriginsSetting>('/ai/settings/browser-origins', { method: 'PUT', body: JSON.stringify(lists) }),

  /** #982 — "Always allow" on a browser approval card: one origin added to the allow list. */
  allowBrowserOrigin: (rule: string) =>
    request<BrowserOriginsSetting>('/ai/settings/browser-origins/allow', { method: 'POST', body: JSON.stringify({ rule }) }),

  /** #982 — "Allow for this chat": the origin opens without asking for the rest of the session. */
  approveBrowserOrigin: (sessionId: string, origin: string) =>
    request<{ origin: string; scope: 'session' }>(`/ai/sessions/${seg(sessionId)}/browser-origins`, {
      method: 'POST',
      body: JSON.stringify({ origin }),
    }),

  revokeBrowserOrigin: (sessionId: string, origin: string) =>
    request<void>(`/ai/sessions/${seg(sessionId)}/browser-origins?origin=${encodeURIComponent(origin)}`, { method: 'DELETE' }),

  /**
   * #1941 — uploads an image the user attached in the assistant panel; its message then
   * sends the id. #2479 — as bytes: the image and its preview are two file parts, each
   * typed, never base64 in JSON.
   */
  uploadAttachment: (image: { mediaType: string; blob: Blob; preview: { mediaType: string; blob: Blob } }) => {
    const body = new FormData()
    body.append('image', new Blob([image.blob], { type: image.mediaType }), 'image')
    body.append('preview', new Blob([image.preview.blob], { type: image.preview.mediaType }), 'preview')
    return request<AttachmentView>('/ai/attachments', { method: 'POST', body })
  },

  /** #1941 — deletes an upload the user removed from the composer before sending it. */
  deleteAttachment: (id: string) =>
    request<void>(`/ai/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  /** The long edge the assistant panel scales attached images to, served by the agent service. */
  getImageSettings: () => request<ImageSettings>('/ai/settings/images'),

  putImageSettings: (changes: { long_edge?: number; tool_inline_max_bytes?: number }) =>
    request<ImageSettings>('/ai/settings/images', {
      method: 'PUT',
      body: JSON.stringify(changes),
    }),

  /** The automatic Hindsight recall: on or off, and its query's cap in characters. Served by the agent service. */
  getMemorySettings: () => request<MemorySettings>('/ai/settings/memory'),

  putMemorySettings: (changes: { recall_enabled?: boolean; recall_max_query_chars?: number }) =>
    request<MemorySettings>('/ai/settings/memory', {
      method: 'PUT',
      body: JSON.stringify(changes),
    }),

  /** #815 — the push services the agent may send Web Push to. */
  getPushServices: () => request<PushServices>('/ai/settings/push-services'),

  putPushServices: (hosts: string[]) =>
    request<PushServices>('/ai/settings/push-services', { method: 'PUT', body: JSON.stringify({ hosts }) }),

  /** #815 — the notification channels (ntfy, Home Assistant), served by the agent service. */
  listNotifyChannels: () => request<{ channels: NotifyChannel[] }>('/ai/notify/channels'),

  createNotifyChannel: (input: NotifyChannelInput) =>
    request<NotifyChannel>('/ai/notify/channels', { method: 'POST', body: JSON.stringify(input) }),

  updateNotifyChannel: (id: string, patch: Partial<NotifyChannelInput>) =>
    request<NotifyChannel>(`/ai/notify/channels/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),

  deleteNotifyChannel: (id: string) =>
    request<void>(`/ai/notify/channels/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  testNotifyChannel: (id: string) =>
    request<{ ok: boolean; detail?: string }>(`/ai/notify/channels/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  /** #2329 — the caps on the assistant's workspace (bytes), served by the agent service. */
  getWorkspaceSettings: () => request<WorkspaceSettings>('/ai/settings/workspace'),

  putWorkspaceSettings: (caps: { file_max_bytes: number; workspace_max_bytes: number }) =>
    request<WorkspaceSettings>('/ai/settings/workspace', { method: 'PUT', body: JSON.stringify(caps) }),

  /** #2329 — the files in a session's workspace, with its usage and caps. */
  listAiSessionFiles: (id: string) => request<WorkspaceFileList>(`/ai/sessions/${seg(id)}/files`),

  /**
   * #2329 — one workspace file's bytes. The route always answers as an attachment, so
   * the panel fetches it and hands the blob to `downloadBlob` or an object URL.
   */
  getAiSessionFile: async (id: string, path: string): Promise<Blob> => {
    const response = await send(`${API_BASE}${sessionFilePath(id, path)}`)
    if (!response.ok) throw new ApiError(await readProblem(response))
    return await response.blob()
  },

  /**
   * #4703 — the workspace file picker's list: the sessions that touched `resource`, or
   * (without one, "Advanced") every session the user may see, each with the files
   * `accept` takes, searched by `q` (title or file name).
   */
  listWorkspacePicks: (query: { resource?: ResourceRef | null; accept: string; q?: string }) => {
    const params = new URLSearchParams()
    if (query.resource) {
      params.set('resource_type', query.resource.type)
      params.set('resource_id', query.resource.id)
    }
    params.set('accept', query.accept)
    if (query.q) params.set('q', query.q)
    return request<{ sessions: PickerSession[] }>(`/ai/workspace-files?${params}`)
  },

  /**
   * #4703 — a picked workspace file's bytes, as they were at `sha256`. The agent answers
   * 409 when the file has changed since the list was read, and 422 when it holds a saved
   * Claude credential or a plugin secret (a header value or an OAuth token); both throw `ApiError`.
   */
  pickAiSessionFile: async (id: string, path: string, sha256: string): Promise<Blob> => {
    const response = await send(`${API_BASE}${sessionFilePath(id, path)}?expected_sha256=${encodeURIComponent(sha256)}`)
    if (!response.ok) throw new ApiError(await readProblem(response))
    return await response.blob()
  },

  /**
   * #2329 — uploads a file into a session's workspace at `path`. A path that exists is
   * refused (409) unless `expectedSha256` is the sha256 it has now.
   */
  uploadAiSessionFile: (id: string, file: File, path: string, expectedSha256?: string) => {
    const body = new FormData()
    body.set('file', file)
    body.set('path', path)
    if (expectedSha256 !== undefined) body.set('expected_sha256', expectedSha256)
    return request<{ file: WorkspaceFile }>(`/ai/sessions/${seg(id)}/files`, { method: 'POST', body })
  },

  /** #2329 — deletes one file from a session's workspace. */
  deleteAiSessionFile: (id: string, path: string) =>
    request<void>(sessionFilePath(id, path), { method: 'DELETE' }),

  /** A session's background tasks (CronCreate, ScheduleWakeup): the active ones first, then the last ended. */
  listAiBackgroundTasks: (id: string) => request<{ tasks: BackgroundTask[] }>(`/ai/sessions/${seg(id)}/background-tasks`),

  /** Cancels one; the session's owner only. */
  cancelAiBackgroundTask: (id: string, taskId: string) =>
    request<{ task: BackgroundTask }>(`/ai/sessions/${seg(id)}/background-tasks/${seg(taskId)}`, { method: 'DELETE' }),

  /** #1917 — the Claude model the assistant uses (`null`: Claude Code's default), served by the agent service. */
  getModelSetting: () => request<ModelSetting>('/ai/settings/model'),

  putModelSetting: (model: string | null) =>
    request<ModelSetting>('/ai/settings/model', {
      method: 'PUT',
      body: JSON.stringify({ model }),
    }),

  /** #1291 — New model's "Start from blank template", served by the agent service. */
  getBlankTemplate: () => request<BlankTemplate>('/ai/templates/blank'),

  /** #790 — the budget and turn limit new assistant sessions get, served by the agent service. */
  getSessionLimits: () => request<SessionLimits>('/ai/settings/session-limits'),

  putSessionLimits: (limits: SessionLimits) =>
    request<SessionLimits>('/ai/settings/session-limits', {
      method: 'PUT',
      body: JSON.stringify(limits),
    }),

  /** The open MCP sessions one caller may hold, served by the agent service. */
  getMcpSessionLimit: () => request<McpSessionLimit>('/ai/settings/mcp-sessions'),

  /** `null` goes back to the default. */
  putMcpSessionLimit: (max: number | null) =>
    request<McpSessionLimit>('/ai/settings/mcp-sessions', {
      method: 'PUT',
      body: JSON.stringify({ max_sessions_per_caller: max }),
    }),

  /** The park hold, warm process cache and turn limit, served by the agent service. */
  getSessionRuntime: () => request<SessionRuntime>('/ai/settings/session-runtime'),

  putSessionRuntime: (settings: SessionRuntimeUpdate) =>
    request<SessionRuntime>('/ai/settings/session-runtime', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),

  /** How many of the assistant's renders run at once, per caller and in all; read live by the agent. */
  getRenderLimits: () => request<RenderLimits>('/ai/settings/render-limits'),

  putRenderLimits: (limits: RenderLimits) =>
    request<RenderLimits>('/ai/settings/render-limits', {
      method: 'PUT',
      body: JSON.stringify(limits),
    }),

  /**
   * #790, #794 — a new session with this one's transcript and a fresh budget: "Continue in
   * a new chat", Fork, and with `upTo` (a reply's message id) "Fork from here", which
   * keeps the conversation only through that reply.
   */
  forkAiSession: (id: string, options: { upTo?: string } = {}) =>
    request<{ session: AiSessionView }>(`/ai/sessions/${encodeURIComponent(id)}/fork`, {
      method: 'POST',
      ...(options.upTo === undefined ? {} : { body: JSON.stringify({ up_to: options.upTo }) }),
    }),

  /** #795, #1885 — renames a session, marks it done, or archives or unarchives it; only the session's owner can. */
  updateAiSession: (id: string, edit: AiSessionEdit) =>
    request<{ session: AiSessionView }>(`/ai/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(edit),
    }),

  /** #1885 — the archived sessions, newest first: the switcher's Archived view. */
  listArchivedAiSessions: (limit: number) =>
    request<{ sessions: AiSessionView[] }>(`/ai/sessions?archived=true&limit=${limit}`),

  /** #790 — adds to one session's budget; only the user can (it spends money). */
  raiseAiSessionBudget: (id: string, addUsd: number) =>
    request<{ session: AiSessionView }>(`/ai/sessions/${encodeURIComponent(id)}/budget`, {
      method: 'POST',
      body: JSON.stringify({ add_usd: addUsd }),
    }),

  /** #1284 — withdraws the session's live handoff offer; `cancelled` is false when there was none. */
  cancelAiSessionOffer: (id: string) =>
    request<{ cancelled: boolean; session: AiSessionView }>(`/ai/sessions/${encodeURIComponent(id)}/handoff`, {
      method: 'DELETE',
    }),

  /** #1288 — one session, as the browser user sees it; 404 when it is gone or not theirs to show. */
  getAiSession: (id: string) => request<AiSessionView>(`/ai/sessions/${encodeURIComponent(id)}`),

  /** #931 — what a session's tool calls created, changed or deleted, oldest first. */
  listAiSessionResources: (id: string) =>
    request<{ resources: SessionResource[] }>(`/ai/sessions/${encodeURIComponent(id)}/resources`),

  /** #931 — the sessions whose tool calls touched a resource, newest first. */
  listAiResourceSessions: (resource: ResourceRef, limit: number) =>
    request<{ sessions: AiSessionView[] }>(
      `/ai/resources/${encodeURIComponent(resource.type)}/${encodeURIComponent(resource.id)}/sessions?limit=${limit}`,
    ),

  /** #251 — the agent service's MCP bearer tokens: metadata only. */
  listMcpTokens: () => request<McpTokenList>('/ai/mcp-tokens'),

  /** The plaintext token is in this response and nowhere else. */
  createMcpToken: (body: McpTokenCreate) =>
    request<MintedMcpToken>('/ai/mcp-tokens', { method: 'POST', body: JSON.stringify(body) }),

  revokeMcpToken: (id: string) =>
    request<undefined>(`/ai/mcp-tokens/${seg(id)}`, { method: 'DELETE' }),

  /** #6933 — the marketplace feed Claude Code installs plugins from, as Settings shows it. */
  getPluginFeed: (feed: string) => request<PluginFeedView>(`/ai/plugin-feeds/${seg(feed)}`),

  /** #6936 — lists an installed plugin package in the feed (a settings write from the UI only). */
  addPluginFeedPackage: (feed: string, name: string) =>
    request<{ name: string; added: boolean }>(`/ai/plugin-feeds/${seg(feed)}/packages/${seg(name)}`, {
      method: 'PUT',
      body: '{}',
    }),

  /** #6936 — takes a plugin package out of the feed. */
  removePluginFeedPackage: (feed: string, name: string) =>
    request<undefined>(`/ai/plugin-feeds/${seg(feed)}/packages/${seg(name)}`, { method: 'DELETE' }),

  /** #251 — the /mcp auth mode and anonymous cap (AI design spec §8.3). */
  getMcpAuth: () => request<McpAuthSetting>('/ai/mcp/auth'),

  setMcpAuth: (body: McpAuthUpdate) =>
    request<McpAuthSetting>('/ai/mcp/auth', { method: 'PUT', body: JSON.stringify(body) }),

  /**
   * #1000, #1093 — the agent's Claude credentials in priority order: kind, base URL, last
   * four and status only. A non-JSON answer is the backend's SPA fallback (nothing routes
   * `/api/v1/ai/*` to the agent), and rejects with a problem of type `AI_NOT_ROUTED`; a
   * JSON answer that does not parse is a real failure and rejects as it would anywhere.
   */
  listAiCredentials: async (): Promise<AiCredentialList> => {
    const response = await send(`${API_BASE}/ai/credentials/entries`, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new ApiError(await readProblem(response))
    if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
      throw new ApiError({
        type: AI_NOT_ROUTED,
        title: 'Not routed',
        status: response.status,
        detail: 'The agent service did not answer at /api/v1/ai.',
      })
    }
    return (await response.json()) as AiCredentialList
  },

  /** Added last, so it is tried after every existing one. */
  createAiCredential: (body: AiCredentialCreate) =>
    request<AiCredentialEntry>('/ai/credentials/entries', { method: 'POST', body: JSON.stringify(body) }),

  /** Every credential the assistant uses exactly once (no fleet row), first tried first; a stale list or a fleet row answers 409. */
  reorderAiCredentials: (ids: string[]) =>
    request<AiCredentialList>('/ai/credentials/order', { method: 'PUT', body: JSON.stringify({ ids }) }),

  saveAiCredential: (id: string, body: AiCredentialSave) =>
    request<AiCredentialEntry>(`/ai/credentials/entries/${seg(id)}`, { method: 'PUT', body: JSON.stringify(body) }),

  deleteAiCredential: (id: string) =>
    request<AiCredentialList>(`/ai/credentials/entries/${seg(id)}`, { method: 'DELETE' }),

  /** Sets the name (#3710), or clears it with null or ''; the key and its status stay. */
  renameAiCredential: (id: string, name: string | null) =>
    request<AiCredentialEntry>(`/ai/credentials/entries/${seg(id)}/name`, {
      method: 'PUT',
      body: JSON.stringify({ name }),
    }),

  /** Back to `active`, for one disabled or cooling down. */
  resetAiCredential: (id: string) =>
    request<AiCredentialEntry>(`/ai/credentials/entries/${seg(id)}/reset`, { method: 'POST' }),

  /** Spends real tokens; a 429 carries `problem.retry_after` (seconds). */
  testAiCredential: (id: string) =>
    request<AiConnectionTest>(`/ai/credentials/entries/${seg(id)}/test`, { method: 'POST' }),
}
