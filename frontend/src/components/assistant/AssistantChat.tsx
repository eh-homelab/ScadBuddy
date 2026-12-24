import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { useLocation } from 'react-router'
import {
  IMAGE_ACCEPT,
  IMAGES_BYTES_TOTAL_MAX,
  IMAGES_MAX,
  composerImages,
  prepareImage,
  type PreparedImage,
} from '../../agent/chat/images'
import { statusLabel } from '../../agent/chat/labels'
import { ChatPageContext } from '../../agent/chat/page'
import { pageContext, suggestedPrompts } from '../../agent/chat/pageContext'
import { isDone, QUEUE_MAX, TAG_SCANS_MAX } from '../../agent/chat/protocol'
import { askedBy, isBusy, isOwnedByBrowser, type SessionPatch, type SessionState } from '../../agent/chat/state'
import { feedBlocks, stopReasonText, stoppedBy, toolStatus } from '../../agent/chat/toolGroups'
import type { ChatTransportFactory } from '../../agent/chat/transport'
import { useAgentChat } from '../../agent/chat/useAgentChat'
import { useSpeakReplies } from '../../agent/chat/voice'
import { api, ApiError } from '../../api/client'
import type { AiSessionEdit, AiSessionView } from '../../api/types'
import { useAsync } from '../../lib/useAsync'
import { ChevronDownIcon, ImagePlusIcon, PanelRightIcon, SquareArrowOutUpRightIcon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { Toggle } from '@/components/ui/toggle'
import { OriginBadge } from './badges'
import { FeedItemView } from './FeedItemView'
import type { Attached, AttachedScan, ChatHandover } from './handover'
import { QueuedMessages } from './QueuedMessages'
import { ToolGroup } from './ToolGroup'
import { BudgetMeter, BudgetSpent, usd } from './SessionBudget'
import { ArchivedSessions } from './ArchivedSessions'
import { SessionSwitcher } from './SessionSwitcher'
import { useSkillMenu } from './SkillMenu'
import { rememberSession, rememberedSession, sessionToRestore } from './panelMemory'
import { SessionBackgroundTasks } from './SessionBackgroundTasks'
import { SessionFiles } from './SessionFiles'
import { RunsWaiting } from './RunsWaiting'
import { ApprovalsWaiting } from './ApprovalsWaiting'
import { SessionFlowRuns } from './SessionFlowRuns'
import { SessionTouched } from './SessionTouched'
import { useDictation, useSpokenReplies } from './useVoice'
import { MicButton, SpeakRepliesToggle, VoiceDisclosure } from './VoiceControls'
import { Tip } from './Tip'
import { TagScanChip } from './TagScanChip'
import { TagScanPicker, type PickedScan } from './TagScanPicker'
import { browserOptions, browserProblem, EMPTY_BROWSER, type BrowserDraft } from '../../agent/chat/browserDraft'
import { NewChatBrowserNotice, NewChatBrowserPanel, NewChatBrowserToggle } from './NewChatBrowser'

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function formatCost(amount: number): string {
  return amount < 0.01 ? '<$0.01' : usd(amount)
}

/** What a failed agent call says, for the budget card. */
function reason(caught: unknown): Error {
  return new Error(caught instanceof ApiError ? caught.detail : 'The assistant service did not answer; try again.')
}

/** #792 — a session route's answer, as the panel's state keeps it. */
function patchOf(view: AiSessionView): SessionPatch {
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    origin: view.origin,
    parentId: view.parent_id,
    updatedAt: view.updated_at,
    costUsd: view.cost_usd,
    budgetUsd: view.budget_usd,
    ...(view.archived === undefined ? {} : { archived: view.archived }),
    ...(view.offer === undefined ? {} : { offer: view.offer }),
  }
}

/**
 * #11491 — where the chat is shown, and how it moves to the other place: "Pop out" from the
 * panel to a window of its own, "Pop in" from there back to the panel.
 */
export interface ChatPlacement {
  where: 'panel' | 'window'
  /** Moves it, as it is; absent where it cannot go (over a phone's page, or with the page closed). */
  move?: ((chat: ChatHandover) => void) | undefined
  /** Given the way to read the chat as it is now, for a window that is being closed; null once the chat goes. */
  onReader?: (read: (() => ChatHandover) | null) => void
  /** The title of the chat on screen, null for a new one; the window is named by it. */
  onTitle?: (title: string | null) => void
}

interface Props {
  factory: ChatTransportFactory
  /** Absent in a window of its own, which has the browser's Close. */
  onClose?: (() => void) | undefined
  /** Bumped each time the panel opens, so the composer takes focus. */
  focusKey: number
  /** Inside Bambuddy's iframe, where the microphone may be blocked (#257). */
  embedded?: boolean
  /** #931 — a session a page asked to open; selected once, then `onOpenHandled` clears it. */
  openRequest?: OpenRequest | null
  onOpenHandled?: () => void
  /**
   * #3164 — whether this tab came back from a reload (`panelMemory`'s `reloaded`), read by
   * the shell before it saves the panel as open. Without it the chat opens as a new tab.
   */
  reloaded?: boolean
  placement?: ChatPlacement | undefined
  /** #11491 — the chat as the other place left it, taken up at mount. */
  initial?: ChatHandover | null | undefined
}

export interface OpenRequest {
  sessionId: string
}

/**
 * #2479 — an attached image's thumbnail, drawn from its preview blob by a blob URL (the
 * page's CSP allows `blob:` images, inside Bambuddy's frame too), revoked when it goes.
 */
function AttachedThumb({ blob, alt }: { blob: Blob; alt: string }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    const made = URL.createObjectURL(blob)
    setUrl(made)
    return () => URL.revokeObjectURL(made)
  }, [blob])
  return url ? <img src={url} alt={alt} className="h-14 w-14 rounded-md border border-border object-cover" /> : null
}

/** The first key free after those `list` came with (#11491). */
const keyAfter = (list: readonly { key: number }[] | undefined): number =>
  Math.max(-1, ...(list ?? []).map((one) => one.key)) + 1

/** The assistant panel's body: sessions, the stream and action feed, and the composer. */

/** How many sessions the picker's model filter asks the agent for: its list route's maximum (agent routes/sessions.ts LIST_LIMIT_MAX). */
const PICKER_FILTER_LIMIT = 500

/** The panel's Advanced switch, remembered per browser as the Library page's is. */
const ADVANCED_KEY = 'scadbuddy.assistant.advanced'

function readAdvanced(): boolean {
  try {
    return window.localStorage.getItem(ADVANCED_KEY) === '1'
  } catch {
    return false
  }
}

export function AssistantChat({
  factory,
  onClose,
  focusKey,
  embedded = false,
  openRequest,
  onOpenHandled,
  reloaded = false,
  placement,
  initial,
}: Props) {
  const page = useContext(ChatPageContext)
  const chat = useAgentChat(factory, page.tabId)
  const { state } = chat
  const { pathname } = useLocation()
  const [draft, setDraft] = useState(initial?.draft ?? '')
  const [pickerOpen, setPickerOpen] = useState(false)
  // #1885 — the picker lists the chats, or the archived ones.
  const [pickerView, setPickerView] = useState<'chats' | 'archived'>('chats')
  const pageModel = pageContext(pathname).modelSlug ?? null
  // The model the filter was turned on for. Every page starts unfiltered, a page left and
  // come back to included (#1340).
  const [filteredModel, setFilteredModel] = useState<string | null>(null)
  const [filterPage, setFilterPage] = useState(pageModel)
  if (filterPage !== pageModel) {
    setFilterPage(pageModel)
    setFilteredModel(null)
  }
  const filterBy = pageModel !== null && filteredModel === pageModel ? pageModel : null
  const filtering = filterBy !== null && pickerOpen
  // Read again each time the picker opens or the filter is turned on, and while it is open,
  // on the model's changes and on every tool result the panel sees, so a session that
  // changes the model meanwhile is listed (#1340).
  const touching = useAsync(
    async () =>
      filtering
        ? new Set(
            (await api.listAiResourceSessions({ type: 'model', id: filterBy }, PICKER_FILTER_LIMIT)).sessions.map(
              (s) => s.id,
            ),
          )
        : null,
    [filterBy, pickerOpen],
    filtering ? [`model:${filterBy}`] : [],
  )
  const toolResults = useMemo(
    () =>
      Object.values(state.sessions).reduce(
        (count, s) => count + (s?.items.filter((item) => item.kind === 'tool' && item.result).length ?? 0),
        0,
      ),
    [state.sessions],
  )
  const refreshTouching = touching.refresh
  useEffect(() => {
    if (filtering) refreshTouching()
    // Only a new tool result re-reads; opening the picker or the filter reads through `touching`'s deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolResults])
  // #931 — the active session's "Touched" panel.
  const [touchedOpen, setTouchedOpen] = useState(false)
  // #2329 — the active session's Files (its workspace).
  const [filesOpen, setFilesOpen] = useState(false)
  const [advanced, setAdvanced] = useState(readAdvanced)
  function toggleAdvanced() {
    setAdvanced((was) => {
      const next = !was
      try {
        window.localStorage.setItem(ADVANCED_KEY, next ? '1' : '0')
      } catch {
        // Private mode or blocked storage: the switch still works for this page.
      }
      return next
    })
  }
  const composer = useRef<HTMLTextAreaElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const takeOverButton = useRef<HTMLButtonElement>(null)
  const feedEnd = useRef<HTMLDivElement>(null)
  const touchedId = useId()
  const filesId = useId()
  const voiceNoteId = useId()
  const archivedNoteId = useId()
  const filterId = useId()
  /** #1885 — a refused Archive (#3738) or Unarchive, shown for that chat only. */
  const [archiveError, setArchiveError] = useState<{ id: string; message: string } | null>(null)
  const [doneError, setDoneError] = useState<{ id: string; message: string } | null>(null)

  const active: SessionState | undefined = state.activeId ? state.sessions[state.activeId] : undefined
  const busy = isBusy(active) || state.awaitingStart
  const owned = !active || isOwnedByBrowser(active)
  // #1885 — an archived chat is read-only: the composer is locked until it is unarchived.
  const archived = active?.archived === true
  const canSend = owned && !archived
  // #6386 — a message sent while the chat's turn runs waits in its queue; a new chat's first
  // turn is still on its way, so nothing is sent until it has started.
  const queued = active?.queued ?? []
  const queueFull = queued.length >= QUEUE_MAX
  // #7027 — a new chat's browser options, sent with its first message. Kept through a refused
  // start (the agent's `invalid_browser` notice), so they can be fixed; cleared once a chat is on screen.
  const [newChatBrowser, setNewChatBrowser] = useState<BrowserDraft>(initial?.browser ?? EMPTY_BROWSER)
  const [browserOpen, setBrowserOpen] = useState(false)
  const browserPanelId = useId()
  const browserNoticeId = useId()
  const browserHeld = !active && !browserOpen && browserProblem(newChatBrowser) !== null
  useEffect(() => {
    if (!state.activeId) return
    setNewChatBrowser(EMPTY_BROWSER)
    setBrowserOpen(false)
  }, [state.activeId])
  const holdSend = state.awaitingStart || (busy && (!active || queueFull)) || (!active && browserProblem(newChatBrowser) !== null)
  const streaming = active?.items.some((i) => i.kind === 'assistant' && !i.done) ?? false
  const pendingApproval = active?.items.some((i) => i.kind === 'approval' && i.state === 'pending') ?? false
  const pendingQuestion = active?.items.some((i) => i.kind === 'question' && i.state === 'pending' && !i.attention) ?? false
  // A `done` summary (#815 §4) asks nothing of the user: it is not announced as needing them.
  const pendingAttention =
    active?.items.some((i) => i.kind === 'question' && i.state === 'pending' && i.attention && !isDone(i.attention)) ?? false
  const itemCount = active?.items.length ?? 0
  const finishedTools = active?.items.filter((i) => i.kind === 'tool' && i.result).length ?? 0

  // Voice (#257): dictation fills the draft for the user to review; replies can be read aloud.
  // Kept in step with every write, so dictation reconciles against typing that hasn't
  // rendered yet rather than a stale value.
  const draftNow = useRef(initial?.draft ?? '')
  const writeDraft = useCallback((text: string) => {
    draftNow.current = text
    setDraft(text)
  }, [])
  const getDraft = useCallback(() => draftNow.current, [])

  // #1866 — images pasted, dropped or attached, sent with the next message. Kept in a
  // ref too, as the draft is, so images prepared at once all count against the caps.
  const [attached, setAttached] = useState<Attached[]>(initial?.images ?? [])
  const attachedNow = useRef<Attached[]>(initial?.images ?? [])
  const writeAttached = useCallback((next: Attached[]) => {
    attachedNow.current = next
    setAttached(next)
  }, [])
  const [preparing, setPreparing] = useState(0)
  const preparingNow = useRef(0)
  /** #2119 — bytes of images still uploading, which count against the total like attached ones. */
  const uploadingBytes = useRef(0)
  const nextKey = useRef(keyAfter(initial?.images))
  const [imageErrors, setImageErrors] = useState<string[]>([])
  const [dropping, setDropping] = useState(false)
  const filePicker = useRef<HTMLInputElement>(null)
  // The long edge images are scaled to, from Settings; the default until it answers, or if it cannot.
  const imageEdge = useAsync(() => api.getImageSettings(), []).data?.long_edge
  const addImages = async (files: File[]) => {
    if (files.length === 0) return
    const room = Math.max(0, IMAGES_MAX - attachedNow.current.length - preparingNow.current)
    const taken = files.slice(0, room)
    const errors = files
      .slice(room)
      .map((file) => `At most ${IMAGES_MAX} images per message: ${file.name} was not added.`)
    preparingNow.current += taken.length
    setPreparing(preparingNow.current)
    const results = await Promise.allSettled(taken.map((file) => prepareImage(file, undefined, imageEdge)))
    const ready: { name: string; image: PreparedImage }[] = []
    let total = attachedNow.current.reduce((sum, a) => sum + a.image.blob.size, uploadingBytes.current)
    results.forEach((result, index) => {
      const name = taken[index]?.name ?? 'image'
      if (result.status === 'rejected') {
        errors.push(result.reason instanceof Error ? result.reason.message : `${name} could not be added.`)
      } else if (total + result.value.blob.size > IMAGES_BYTES_TOTAL_MAX) {
        errors.push(`${name} was not added: this message's images would be too large together.`)
      } else {
        total += result.value.blob.size
        ready.push({ name, image: result.value })
      }
    })
    // #2119 — held until the uploads settle, so an attach started meanwhile counts them.
    const reserved = ready.reduce((sum, { image }) => sum + image.blob.size, 0)
    uploadingBytes.current += reserved
    // #1941 — each image goes to the agent now, and the message sends its id.
    const uploads = await Promise.allSettled(ready.map(({ image }) => api.uploadAttachment(image)))
    uploadingBytes.current -= reserved
    preparingNow.current -= taken.length
    setPreparing(preparingNow.current)
    const added: Attached[] = []
    uploads.forEach((upload, index) => {
      const { name, image } = ready[index]!
      if (upload.status === 'rejected') {
        const why = upload.reason instanceof ApiError ? upload.reason.detail : 'the assistant service did not answer'
        errors.push(`${name} could not be uploaded: ${why}`)
      } else {
        added.push({ key: nextKey.current++, name, image, id: upload.value.id })
      }
    })
    writeAttached([...attachedNow.current, ...added])
    setImageErrors(errors)
  }
  const removeImage = (key: number) => {
    const removed = attachedNow.current.find((a) => a.key === key)
    // Best effort: an upload left behind expires on its own.
    if (removed) api.deleteAttachment(removed.id).catch(() => {})
    writeAttached(attachedNow.current.filter((a) => a.key !== key))
    setImageErrors([])
    composer.current?.focus()
  }

  // #7905 — tag scans attached to the next message, by core's read id, no more than
  // TAG_SCANS_MAX. The first scan of a tag stays: a later one of the same read, or of the same
  // tag (each scan records a new read), is dropped with a note. Ids compare case-insensitively.
  const [scans, setScans] = useState<AttachedScan[]>(initial?.scans ?? [])
  const scansNow = useRef<AttachedScan[]>(initial?.scans ?? [])
  const writeScans = useCallback((next: AttachedScan[]) => {
    scansNow.current = next
    setScans(next)
  }, [])
  const [scanNote, setScanNote] = useState<string | null>(null)
  const nextScanKey = useRef(keyAfter(initial?.scans))
  const addScan = ({ ref, view, tagId }: PickedScan) => {
    const now = scansNow.current
    const readId = ref.id.toLowerCase()
    const tag = tagId?.toLowerCase()
    const attached = now.some((one) => one.ref.id.toLowerCase() === readId || (tag !== undefined && one.tagId?.toLowerCase() === tag))
    if (attached) setScanNote('This tag is already attached.')
    else if (now.length >= TAG_SCANS_MAX) setScanNote('This message holds the most scans it can.')
    else {
      writeScans([...now, { key: nextScanKey.current++, ref, ...(view ? { view } : {}), ...(tagId ? { tagId } : {}) }])
      setScanNote(null)
    }
    composer.current?.focus()
  }
  const removeScan = (key: number) => {
    writeScans(scansNow.current.filter((one) => one.key !== key))
    setScanNote(null)
    composer.current?.focus()
  }
  // Only while the composer has focus: a paste elsewhere is the page's (a model's media, #722).
  const onComposerPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // Copied cells or a web page carry text too: that paste is the text box's.
    if (event.clipboardData.getData('text/plain')) return
    const files = composerImages(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    void addImages(files)
  }
  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer.types ?? []).includes('Files')
  const onComposerDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!canSend || !carriesFiles(event)) return
    event.preventDefault()
    setDropping(true)
  }
  const onComposerDrop = (event: DragEvent<HTMLFormElement>) => {
    setDropping(false)
    if (!canSend) return
    const files = composerImages(event.dataTransfer)
    if (files.length === 0) return
    event.preventDefault()
    void addImages(files)
  }
  const focusComposer = useCallback(() => composer.current?.focus(), [])
  const skillMenu = useSkillMenu({ draft, writeDraft, focus: focusComposer, enabled: canSend, anchor: composer })
  const speakReplies = useSpeakReplies()
  const speech = useSpokenReplies(state.activeId, active?.items, speakReplies)
  const dictation = useDictation({
    getDraft,
    setDraft: writeDraft,
    onDone: focusComposer,
    onStart: speech.stop,
    embedded,
  })

  useEffect(() => {
    composer.current?.focus()
  }, [focusKey])

  // #992 — what was focused (Stop, a session's row) goes away, and focus with it to
  // <body>. Asked for here, it lands after the render that shows the session: in the
  // composer, or on Take over when another agent holds it (the composer is locked).
  const [refocus, setRefocus] = useState(0)
  const focusSession = () => setRefocus((n) => n + 1)
  useEffect(() => {
    if (refocus === 0) return
    const box = composer.current
    const target = box && !box.disabled ? box : (takeOverButton.current ?? heading.current)
    target?.focus()
  }, [refocus])
  // Take over goes, and the composer unlocks, only once the handoff lands.
  const handingOver = useRef(false)
  useEffect(() => {
    if (owned && handingOver.current) {
      handingOver.current = false
      composer.current?.focus()
    }
  }, [owned])
  // #1885 — the same once an Unarchive lands.
  const unarchiving = useRef(false)
  useEffect(() => {
    if (canSend && unarchiving.current) {
      unarchiving.current = false
      composer.current?.focus()
    }
  }, [canSend])

  // Before the socket is open this only sets what is on screen; the connection attaches it.
  const { select } = chat
  // #11491 — the session the chat was handed over with; the restore below then leaves it.
  const [handedOver] = useState(() => initial?.sessionId ?? null)
  useEffect(() => {
    if (handedOver) select(handedOver)
  }, [handedOver, select])
  useEffect(() => {
    if (!openRequest) return
    setPickerOpen(false)
    select(openRequest.sessionId)
    onOpenHandled?.()
    focusSession()
  }, [openRequest, select, onOpenHandled])

  // #2372 — once the list is in, a reloaded tab shows the chat it showed, else one still
  // under way, rather than a blank new chat beside a turn that is still spending. Only a
  // reloaded tab (#3164): a new one opens on a new chat. So does a panel remounted on the
  // same page: it unmounts when the assistant is off, which forgets the chat (#2372, #3871
  // review), or when the chat pops out to its own window, and the panel that comes back takes
  // up its `initial` handover (#11491).
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current || !state.listed) return
    restored.current = true
    if (state.activeId || state.awaitingStart || openRequest) {
      rememberSession(state.activeId)
      return
    }
    const id = reloaded ? sessionToRestore(rememberedSession(), state.order, state.sessions) : null
    if (id) select(id)
    // A remembered chat that is no longer listed, with nothing under way to show instead.
    else rememberSession(null)
  }, [state.listed, state.order, state.sessions, state.activeId, state.awaitingStart, openRequest, select, reloaded])
  // After the restore, so it does not forget the chat before reading it.
  useEffect(() => {
    if (restored.current) rememberSession(state.activeId)
  }, [state.activeId])

  // Follow the stream. Instant when the user asked for reduced motion.
  const lastText = active?.items.at(-1)
  useEffect(() => {
    feedEnd.current?.scrollIntoView?.({
      block: 'end',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }, [itemCount, lastText])

  // #11491 — the chat as it is now, for "Pop out" and "Pop in" and for a window being closed.
  const activeId = state.activeId
  const handover = useCallback(
    (): ChatHandover => ({
      sessionId: activeId,
      draft: draftNow.current,
      images: attachedNow.current,
      scans: scansNow.current,
      browser: newChatBrowser,
    }),
    [activeId, newChatBrowser],
  )
  const onReader = placement?.onReader
  useEffect(() => {
    onReader?.(handover)
    return () => onReader?.(null)
  }, [onReader, handover])
  const onTitle = placement?.onTitle
  const activeTitle = active?.title ?? null
  useEffect(() => onTitle?.(activeTitle), [onTitle, activeTitle])
  // What has no name yet cannot be handed over: a chat whose first message has not started its
  // session, and an image still uploading.
  const cannotMove = state.awaitingStart || preparing > 0

  const submit = (text: string) => {
    if (!text.trim() || holdSend || !canSend || preparingNow.current > 0) return
    dictation.cancel()
    speech.arm()
    const images = attachedNow.current.map((a) => ({ kind: 'attachment' as const, id: a.id }))
    const tagScans = scansNow.current.map((one) => one.ref)
    const went = chat.send(
      text,
      pageContext(pathname, page.view()),
      images.length || tagScans.length ? { images, tagScans } : undefined,
      active ? undefined : browserOptions(newChatBrowser),
    )
    // A message that did not go keeps its words, images and scans, to send again.
    if (!went) return
    writeDraft('')
    writeAttached([])
    setImageErrors([])
    writeScans([])
    setScanNote(null)
  }

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    submit(draft)
  }

  const onComposerKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (skillMenu.onKeyDown(event)) return
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit(draft)
    }
  }

  const startNewChat = () => {
    chat.select(null)
    setPickerOpen(false)
    setPickerView('chats')
    composer.current?.focus()
  }

  // #790, #794 — a fork copies the transcript (with `upTo`, through that reply) into a new
  // session with a fresh budget; the panel then shows that one (attach replays it).
  // `draft` is the message a user-message fork puts back in the composer, to edit and send.
  const openFork = async (id: string, options: { upTo?: string; draft?: string } = {}) => {
    const { session } = await api.forkAiSession(id, options.upTo === undefined ? {} : { upTo: options.upTo })
    chat.patch(patchOf(session))
    chat.select(session.id)
    // #2161: the message comes back to edit only into an empty composer; a draft the
    // user is writing is theirs, and the fork must not throw it away.
    if (options.draft !== undefined && draftNow.current.trim() === '') writeDraft(options.draft)
    setPickerOpen(false)
    focusSession()
  }
  const continueInNewChat = async (id: string) => {
    try {
      await openFork(id)
    } catch (caught) {
      throw reason(caught)
    }
  }
  // #2161: kept with the session that failed to fork, so it is not shown on another.
  const [forkError, setForkError] = useState<{ session: string; message: string } | null>(null)
  const fork = (id: string, options: { upTo?: string; draft?: string } = {}) => {
    setForkError(null)
    openFork(id, options).catch((caught: unknown) => setForkError({ session: id, message: reason(caught).message }))
  }
  // #795 — rename and done answer with the session, shown at once; a refusal is the row's to show.
  const updateSession = async (id: string, edit: AiSessionEdit) => {
    try {
      chat.patch(patchOf((await api.updateAiSession(id, edit)).session))
    } catch (caught) {
      throw reason(caught)
    }
  }
  // #3738 — the open chat's Archive and Unarchive: a refusal is shown for that chat only.
  // True once the agent took it.
  const setArchived = async (id: string, archived: boolean): Promise<boolean> => {
    setArchiveError(null)
    try {
      await updateSession(id, { archived })
      return true
    } catch (caught) {
      setArchiveError({ id, message: caught instanceof Error ? caught.message : String(caught) })
      return false
    }
  }
  // The open chat's Done, beside Archive: a refusal is shown for that chat only.
  const finish = async (id: string) => {
    setDoneError(null)
    try {
      await updateSession(id, { done: true })
    } catch (caught) {
      setDoneError({ id, message: caught instanceof Error ? caught.message : String(caught) })
    }
  }
  // #1284 — the answer carries the session as it now is, offer gone, ahead of the next list.
  const cancelOffer = async (id: string) => {
    try {
      chat.patch(patchOf((await api.cancelAiSessionOffer(id)).session))
    } catch (caught) {
      throw reason(caught)
    }
  }
  // The raised budget arrives over the socket (`session.budget`), which clears the card.
  const raiseBudget = async (id: string, addUsd: number) => {
    try {
      await api.raiseAiSessionBudget(id, addUsd)
    } catch (caught) {
      throw reason(caught)
    }
  }

  // #794 — what "Fork from here" forks up to: a finished reply itself; a user message,
  // the last finished reply before it (none before the first message).
  const forkPoints = new Map<string, { upTo: string; draft?: string }>()
  let lastReply: string | undefined
  for (const item of active?.items ?? []) {
    if (item.kind === 'assistant' && item.done) {
      lastReply = item.id
      forkPoints.set(`assistant:${item.id}`, { upTo: item.id })
    } else if (item.kind === 'user' && lastReply) {
      forkPoints.set(`user:${item.id}`, { upTo: lastReply, draft: item.text })
    }
  }
  const hasReply = lastReply !== undefined
  const parent = active?.parentId ? state.sessions[active.parentId] : undefined

  const prompts = suggestedPrompts(pathname)
  // #1885 — an archived chat is listed only in the Archived view, the open one included.
  const sessions = state.order.map((id) => state.sessions[id]).filter((s): s is SessionState => !!s && !s.archived)
  // #931 — on a model's page, the picker can show only the sessions that changed that model.
  const touchingIds = filterBy ? touching.data : null
  const listed = touchingIds ? sessions.filter((s) => touchingIds.has(s.id)) : sessions
  const filterLoading = filterBy !== null && touching.loading
  const filterError = filterBy !== null ? touching.error : undefined

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* #1038 — wraps: the buttons outgrow the 380 px panel once "Sessions (N)" reaches two
          digits, and an unwrapped row pushed Close past the viewport's edge. */}
      <Collapsible open={pickerOpen} onOpenChange={setPickerOpen} className="shrink-0">
        <header className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold outline-none">
            Assistant
          </h2>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
            <CollapsibleTrigger asChild>
              <Button variant="ghost" size="sm">
                Sessions ({sessions.length})
                <ChevronDownIcon
                  data-icon="inline-end"
                  className={`transition-transform motion-reduce:transition-none ${pickerOpen ? 'rotate-180' : ''}`}
                />
              </Button>
            </CollapsibleTrigger>
            <Button variant="ghost" size="sm" onClick={startNewChat}>
              New chat
            </Button>
            <Tip content="Show every tool call's arguments and sources, and what memory recalled and saved">
              <Toggle size="sm" pressed={advanced} onPressedChange={toggleAdvanced}>
                Advanced
              </Toggle>
            </Tip>
            {placement?.move && (
              <Tip
                wrap={cannotMove}
                content={
                  cannotMove
                    ? 'Wait for this chat to start, or for its images to upload'
                    : placement.where === 'panel'
                      ? 'Move this chat to a window of its own'
                      : 'Put this chat back in the ScadBuddy page'
                }
              >
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={placement.where === 'panel' ? 'Pop out' : 'Pop in'}
                  data-agent-user-only=""
                  disabled={cannotMove}
                  onClick={() => placement.move?.(handover())}
                >
                  {placement.where === 'panel' ? <SquareArrowOutUpRightIcon /> : <PanelRightIcon />}
                </Button>
              </Tip>
            )}
            {onClose && (
              <Button variant="ghost" size="icon-sm" aria-label="Close assistant" onClick={onClose}>
                <XIcon />
              </Button>
            )}
          </div>
        </header>

        {/* #1885 — the chats, or the archived ones. */}
        <CollapsibleContent asChild>
          <nav aria-label="Sessions" className="border-b border-border bg-muted/40">
            <Tabs
              value={pickerView}
              onValueChange={(view) => setPickerView(view === 'archived' ? 'archived' : 'chats')}
              className="gap-0"
            >
              <TabsList aria-label="Which chats" className="mx-3 mt-2">
                <TabsTrigger value="chats" className="px-3">
                  Chats
                </TabsTrigger>
                <TabsTrigger value="archived" className="px-3">
                  Archived
                </TabsTrigger>
              </TabsList>
              <TabsContent value="archived">
                <ArchivedSessions
                  onOpen={(session) => {
                    chat.patch(patchOf(session))
                    chat.select(session.id)
                    setPickerOpen(false)
                    focusSession()
                  }}
                  onUnarchive={(session) => updateSession(session.id, { archived: false })}
                  unarchived={(id) => state.sessions[id]?.archived === false}
                />
              </TabsContent>
              <TabsContent value="chats">
                {pageModel && (
                  <div className="flex items-center gap-2 px-3 pt-2">
                    <Checkbox
                      id={filterId}
                      checked={filterBy !== null}
                      onCheckedChange={(checked) => setFilteredModel(checked === true ? pageModel : null)}
                    />
                    <Label htmlFor={filterId} className="text-xs font-normal text-muted-foreground">
                      Only sessions that changed {pageModel}
                    </Label>
                  </div>
                )}
                {filterError ? (
                  <p role="alert" className="px-3 pt-1 text-xs text-warn">
                    {filterError instanceof ApiError ? filterError.detail : 'The assistant service did not answer.'} Showing
                    every session, unfiltered.
                  </p>
                ) : null}
                {touchingIds && touchingIds.size >= PICKER_FILTER_LIMIT ? (
                  <p className="px-3 pt-1 text-[11px] text-muted-foreground">
                    Checked against the {PICKER_FILTER_LIMIT} most recently updated sessions that changed {filterBy}.
                  </p>
                ) : null}
                {sessions.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">No sessions yet.</p>
                ) : filterLoading ? (
                  <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
                    Finding the sessions that changed {filterBy}…
                  </p>
                ) : touchingIds && listed.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-muted-foreground">
                    {touchingIds.size === 0
                      ? `No session changed ${filterBy}.`
                      : // The ones that did are older than the sessions this panel has loaded.
                        `None of the loaded sessions changed ${filterBy}.`}
                  </p>
                ) : (
                  <SessionSwitcher
                    sessions={listed}
                    activeId={state.activeId}
                    onOpen={(id) => {
                      chat.select(id)
                      setPickerOpen(false)
                      focusSession()
                    }}
                    onRename={(id, title) => updateSession(id, { title })}
                    onDone={(id) => updateSession(id, { done: true })}
                    onArchive={(id) => updateSession(id, { archived: true })}
                    onCancelOffer={cancelOffer}
                  />
                )}
              </TabsContent>
            </Tabs>
          </nav>
        </CollapsibleContent>
      </Collapsible>

      {active && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 text-xs"
          data-testid="active-session-header"
        >
          {/* #2380 — a floor, so the badges and actions wrap under it rather than squeeze it to "q…". */}
          <Tip content={active.title}>
            <span className="min-w-[min(12rem,100%)] flex-1 truncate font-medium" data-testid="active-session-title">
              {active.title}
            </span>
          </Tip>
          <OriginBadge origin={active.origin} />
          {archived && <Badge variant="secondary">Archived</Badge>}
          <span className="text-muted-foreground" data-testid="agent-status">
            {statusLabel(active.status)}
          </span>
          {busy && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                chat.interrupt(active.id)
                // The button goes once the turn has stopped; the next thing is a message.
                focusSession()
              }}
            >
              Stop
            </Button>
          )}
          <Tip
            wrap={!hasReply}
            content={
              hasReply
                ? 'Copy this chat into a new one and continue there; this one stays as it is'
                : 'No reply to fork yet: wait for the assistant to answer'
            }
          >
            <Button
              variant="ghost"
              size="sm"
              disabled={!hasReply}
              data-agent-user-only=""
              onClick={() => fork(active.id)}
            >
              Fork
            </Button>
          </Tip>
          {/* #3738 — the open chat's Archive, beside Fork: behind the switcher's "…" alone it
              went unfound. Offered as there, to the owner, while no turn runs or waits (`isBusy`). */}
          {/* Done beside it, on the same terms, for a chat not already done: it too was only
              behind the "…", and a long title could push that off the panel. */}
          {owned && !busy && !archived && active.status !== 'done' && (
            <Tip content="End this chat: it takes no more messages, and Fork still continues it">
              <Button variant="ghost" size="sm" data-agent-user-only="" onClick={() => void finish(active.id)}>
                Done
              </Button>
            </Tip>
          )}
          {owned && !busy && !archived && (
            <Tip content="Put this chat away: it leaves the chat list for Archived, read-only, until you unarchive it">
              <Button
                variant="ghost"
                size="sm"
                data-agent-user-only=""
                onClick={() => void setArchived(active.id, true)}
              >
                Archive
              </Button>
            </Tip>
          )}
          {/* Disclosures of the panels below the header (#931, #2329). */}
          <Tip content="What this session's tool calls created, changed or deleted">
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={touchedOpen}
              aria-controls={touchedOpen ? touchedId : undefined}
              onClick={() => setTouchedOpen((o) => !o)}
            >
              Touched
              <ChevronDownIcon
                data-icon="inline-end"
                className={`transition-transform motion-reduce:transition-none ${touchedOpen ? 'rotate-180' : ''}`}
              />
            </Button>
          </Tip>
          <Tip content="The files in this session's workspace: download them, or upload one for the assistant">
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={filesOpen}
              aria-controls={filesOpen ? filesId : undefined}
              onClick={() => setFilesOpen((o) => !o)}
            >
              Files
              <ChevronDownIcon
                data-icon="inline-end"
                className={`transition-transform motion-reduce:transition-none ${filesOpen ? 'rotate-180' : ''}`}
              />
            </Button>
          </Tip>
          <BudgetMeter session={active} />
          {active.parentId && (
            <div className="flex w-full min-w-0 items-center gap-1">
              <Button
                variant="link"
                size="xs"
                className="h-auto min-w-0 truncate px-0 text-muted-foreground"
                onClick={() => {
                  chat.select(active.parentId!)
                  focusSession()
                }}
              >
                <span className="truncate">Forked from {parent?.title ?? 'an earlier chat'}</span>
              </Button>
            </div>
          )}
          {!archived && archiveError?.id === active.id && (
            <p role="alert" className="w-full text-warn">
              The chat was not archived: {archiveError.message}
            </p>
          )}
          {doneError?.id === active.id && active.status !== 'done' && (
            <p role="alert" className="w-full text-warn">
              The chat was not marked done: {doneError.message}
            </p>
          )}
          {forkError?.session === active.id && (
            <p role="alert" className="w-full text-warn">
              The chat was not forked: {forkError.message}
            </p>
          )}
          {!owned && (
            <div className="flex w-full items-center gap-2">
              <span className="text-muted-foreground">Controlled by {active.owner.label}</span>
              <Button
                ref={takeOverButton}
                size="sm"
                data-agent-user-only=""
                onClick={() => {
                  handingOver.current = true
                  chat.takeOver(active.id)
                }}
              >
                Take over
              </Button>
            </div>
          )}
        </div>
      )}

      {active && touchedOpen && (
        <section
          id={touchedId}
          aria-label="What this session touched"
          className="shrink-0 border-b border-border bg-muted/40"
        >
          {/* Read again when the status moves or a tool call finishes, so a running turn's
              changes show as they land. Keyed per session, so a switch reads once. */}
          <SessionTouched
            key={active.id}
            sessionId={active.id}
            refreshKey={`${active.status}:${finishedTools}`}
            working={active.status !== 'idle' && active.status !== 'done' && active.status !== 'failed'}
          />
        </section>
      )}

      {active && filesOpen && (
        <section id={filesId} aria-label="This session's files" className="shrink-0 border-b border-border bg-muted/40">
          {/* Read again when a tool call finishes or a file is uploaded or deleted. */}
          <SessionFiles
            key={active.id}
            sessionId={active.id}
            refreshKey={`${active.status}:${finishedTools}:${active.workspaceChanges ?? 0}`}
            canWrite={canSend}
            onInsert={(text) => {
              const now = draftNow.current
              writeDraft(now && !/\s$/.test(now) ? `${now} ${text}` : `${now}${text}`)
            }}
          />
        </section>
      )}

      <RunsWaiting />
      <ApprovalsWaiting className="shrink-0 border-b border-line px-3 py-2" />
      {/* #4149 — siblings: each key names its strip as well as the session. Two children
          with one key are reconciled unpredictably; here the first was mounted afresh on
          every render of the chat, and read its flow runs each time. */}
      {active && <SessionFlowRuns key={`flow-runs:${active.id}`} sessionId={active.id} />}

      {active && (
        <SessionBackgroundTasks key={`background-tasks:${active.id}`} sessionId={active.id} refreshKey={`${active.status}:${finishedTools}`} canWrite={canSend} />
      )}

      <div
        role="log"
        aria-label="Conversation"
        aria-live="polite"
        aria-busy={streaming}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {state.notice && (
          <p role="alert" className="text-xs text-warn">
            {state.notice}
          </p>
        )}
        {active &&
          feedBlocks(active.items).map((block) =>
            block.kind === 'tools' ? (
              // #782 — consecutive calls as one group; every other item keeps its own card.
              <ToolGroup
                key={`tools-${block.id}`}
                calls={block.calls}
                statuses={block.calls.map((call) => toolStatus(call, active.items, { settled: !busy }))}
                reasons={block.calls.map((call) => stopReasonText(stoppedBy(call, active.items)))}
                sessionId={active.id}
                advanced={advanced}
              />
            ) : (
              <FeedItemView
                key={`${block.item.kind}-${block.item.id}`}
                item={block.item}
                advanced={advanced}
                sessionId={active.id}
                askedBy={block.item.kind === 'question' ? askedBy(active.items, block.item) : undefined}
                onForkHere={
                  forkPoints.has(`${block.item.kind}:${block.item.id}`)
                    ? () => fork(active.id, forkPoints.get(`${block.item.kind}:${block.item.id}`) ?? {})
                    : undefined
                }
                onDecide={(approvalId, approve) => chat.decide(active.id, approvalId, approve)}
                onAnswer={(questionId, answers) => chat.answer(active.id, questionId, answers)}
              />
            ),
          )}
        {active && (
          <QueuedMessages
            entries={queued}
            sessionId={active.id}
            canChange={canSend}
            refusals={active.queueRefusals ?? {}}
            onRemove={(id) => chat.removeQueued(active.id, id)}
            onEdit={(id, text) => chat.editQueued(active.id, id, text)}
          />
        )}
        {itemCount === 0 && !busy && advanced && (
          // #1488 — an empty chat has no feed for Advanced to change, so say what it will do.
          <p className="text-xs text-muted-foreground">
            Advanced: tool arguments, sources and memory details will be shown.
          </p>
        )}
        {itemCount === 0 && !busy && prompts.length > 0 && canSend && (
          <div>
            <p className="mb-2 text-xs text-muted-foreground">Try asking</p>
            <ul className="flex flex-col items-start gap-1.5">
              {prompts.map((prompt) => (
                <li key={prompt} className="max-w-full">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-auto max-w-full py-1 text-left whitespace-normal"
                    data-agent-user-only=""
                    onClick={() => submit(prompt)}
                  >
                    {prompt}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {active?.budgetSpent && !busy && owned && (
          <BudgetSpent
            // A new card, with its own amount and errors, for each chat.
            key={active.id}
            session={active}
            onContinue={() => continueInNewChat(active.id)}
            onRaise={(addUsd) => raiseBudget(active.id, addUsd)}
            onStartNew={startNewChat}
          />
        )}
        {active?.result && !busy && (
          <p className="text-[11px] text-muted-foreground">
            {active.result.turns} turn{active.result.turns === 1 ? '' : 's'}
            {active.result.costUsd !== undefined && ` · ${formatCost(active.result.costUsd)}`}
          </p>
        )}
        <div ref={feedEnd} />
      </div>

      {/* Announced once per change, unlike the stream itself. */}
      <p className="sr-only" role="status">
        {pendingApproval
          ? 'The assistant needs your approval.'
          : pendingQuestion
            ? 'The assistant has a question for you.'
            : pendingAttention
              ? 'The assistant needs your attention.'
              : ''}
      </p>

      {/* The user's own voice: the bridge's fill/click never type or send here (#254). */}
      <form
        onSubmit={onSubmit}
        onDragOver={onComposerDragOver}
        onDragLeave={() => setDropping(false)}
        onDrop={onComposerDrop}
        data-agent-user-only=""
        className={`relative shrink-0 border-t p-2.5 ${dropping ? 'border-primary bg-primary/5' : 'border-border'}`}
      >
        <label htmlFor="assistant-composer" className="sr-only">
          Message the assistant
        </label>
        {attached.length > 0 && (
          <ul aria-label="Images to send" className="mb-1.5 flex flex-wrap gap-1.5">
            {attached.map((a) => (
              <li key={a.key} className="relative">
                <AttachedThumb blob={a.image.preview.blob} alt={a.name} />
                <Tip content={`Remove ${a.name}`}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-xs"
                    aria-label={`Remove ${a.name}`}
                    onClick={() => removeImage(a.key)}
                    className="absolute -top-1.5 -right-1.5 rounded-full border border-border"
                  >
                    <XIcon />
                  </Button>
                </Tip>
              </li>
            ))}
          </ul>
        )}
        {scans.length > 0 && (
          <ul aria-label="Tag scans to send" className="mb-1.5 flex flex-wrap gap-1.5">
            {scans.map((one) => (
              <li key={one.key}>
                <TagScanChip scan={one.ref} view={one.view} onRemove={() => removeScan(one.key)} />
              </li>
            ))}
          </ul>
        )}
        {scanNote && (
          <p role="status" className="mb-1.5 text-[11.5px] text-muted-foreground">
            {scanNote}
          </p>
        )}
        {active && archived && (
          <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <p id={archivedNoteId} className="min-w-0 flex-1">
              This chat is archived, so it is read-only. Unarchive it to continue here, or Fork it.
            </p>
            {owned && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-agent-user-only=""
                onClick={() => {
                  unarchiving.current = true
                  void setArchived(active.id, false).then((done) => {
                    if (!done) unarchiving.current = false
                  })
                }}
              >
                Unarchive
              </Button>
            )}
            {archiveError?.id === active.id && (
              <p role="alert" className="w-full text-warn">
                {archiveError.message}
              </p>
            )}
          </div>
        )}
        <Textarea
          id="assistant-composer"
          ref={composer}
          rows={2}
          value={draft}
          onChange={(event) => writeDraft(event.target.value)}
          onKeyDown={onComposerKey}
          onPaste={onComposerPaste}
          {...skillMenu.inputProps}
          {...(archived ? { 'aria-describedby': archivedNoteId } : {})}
          disabled={!canSend}
          placeholder={
            archived
              ? 'This chat is archived'
              : owned
                ? 'Ask about this page… (Enter to send, Shift+Enter for a new line)'
                : 'Take over to send messages'
          }
          className="max-h-48 min-h-14 resize-none text-[13px] md:text-[13px]"
        />
        {skillMenu.menu}
        {imageErrors.map((error) => (
          <p key={error} role="alert" className="mt-1 text-xs text-warn">
            {error}
          </p>
        ))}
        {preparing > 0 && (
          <p role="status" className="mt-1 text-[11.5px] text-muted-foreground">
            Preparing {preparing === 1 ? 'the image' : `${preparing} images`}…
          </p>
        )}
        {(attached.length > 0 || scans.length > 0) && !draft.trim() && (
          <p className="mt-1 text-[11.5px] text-muted-foreground">
            {attached.length === 0
              ? 'Add a message to send with the scans.'
              : scans.length === 0
                ? 'Add a message to send with the images.'
                : 'Add a message to send with the images and scans.'}
          </p>
        )}
        {dictation.error && (
          <p role="alert" className="mt-1 text-xs text-warn">
            {dictation.error}
          </p>
        )}
        <p className="sr-only" role="status">
          {dictation.announcement}
        </p>
        {/* #2443 — wraps, so "Read replies aloud" stays in the panel beside a long voice button. */}
        <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2" data-testid="composer-actions">
          <div className="mr-auto flex items-center gap-2">
            <SpeakRepliesToggle />
            {speech.speaking && (
              <Button type="button" size="sm" variant="ghost" onClick={speech.stop}>
                Stop speaking
              </Button>
            )}
          </div>
          {busy && canSend && (
            <span className="text-[11.5px] text-muted-foreground">
              {state.awaitingStart || !active
                ? 'Wait for this chat to start.'
                : queueFull
                  ? `${QUEUE_MAX} messages are waiting. Remove one, or wait for one to run.`
                  : 'Sent now, it waits and runs after this turn.'}
            </span>
          )}
          {!active && (
            <NewChatBrowserToggle
              value={newChatBrowser}
              open={browserOpen}
              onOpenChange={setBrowserOpen}
              panelId={browserPanelId}
              disabled={!canSend || state.awaitingStart}
            />
          )}
          <input
            ref={filePicker}
            type="file"
            accept={IMAGE_ACCEPT}
            multiple
            hidden
            aria-label="Attach images"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              // Cleared, so picking the same file again is a change.
              event.target.value = ''
              void addImages(files)
            }}
          />
          <Tip
            wrap={!canSend || attached.length >= IMAGES_MAX}
            content={`Attach images (PNG, JPEG, GIF or WebP; up to ${IMAGES_MAX}). You can also paste or drop them here.`}
          >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!canSend || attached.length >= IMAGES_MAX}
              onClick={() => filePicker.current?.click()}
            >
              <ImagePlusIcon data-icon="inline-start" />
              Image
            </Button>
          </Tip>
          <TagScanPicker disabled={!canSend || scans.length >= TAG_SCANS_MAX} onScan={addScan} />
          <MicButton dictation={dictation} disabled={!canSend} embedded={embedded} describedBy={voiceNoteId} />
          <Button
            type="submit"
            size="sm"
            disabled={!draft.trim() || holdSend || !canSend || preparing > 0}
            aria-describedby={browserHeld ? browserNoticeId : undefined}
          >
            {busy && !holdSend ? 'Queue' : 'Send'}
          </Button>
        </div>
        {!active && browserOpen && (
          <NewChatBrowserPanel
            id={browserPanelId}
            value={newChatBrowser}
            onChange={setNewChatBrowser}
            disabled={!canSend || state.awaitingStart}
          />
        )}
        {browserHeld && <NewChatBrowserNotice id={browserNoticeId} value={newChatBrowser} />}
        <VoiceDisclosure id={voiceNoteId} />
      </form>
    </div>
  )
}
