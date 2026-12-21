import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { ArrowLeftIcon } from 'lucide-react'
import { api, ApiError } from '../api/client'
import type { ModelSummary, StorefrontFileSnapshot, StorefrontListing, StorefrontListingInput } from '../api/types'
import { ListingEditor } from '../components/storefront/ListingEditor'
import { PrepareColours } from '../components/storefront/PrepareColours'
import type { LivePictures } from '../components/storefront/ListingPictures'
import {
  defaultsFor,
  draftOf,
  emptyDraft,
  fileColours,
  fileTitle,
  isFileDraft,
  listingInput,
  listingRefusal,
  platePictures,
  previewListing,
  savedKey,
  sellMedia,
  shownParams,
  storedKey,
  switchSource,
  unsaveable,
  withoutUnknown,
  type DesignSchema,
  type ListingDraft,
  type ListingRefusal,
} from '../components/storefront/listingDraft'
import { platePicture, useListedFile } from '../components/storefront/listedFile'
import { sellListing, type SellListing } from '../components/storefront/sellSource'
import { ListingView, type ParamValues } from '../storefront/components/ListingView'
import type { ParamValue } from '../storefront/api/client'
import { useAsync } from '../lib/useAsync'
import { useLeaveGuard } from '../lib/useLeaveGuard'
import { listingPath } from '../components/storefront/listingsQuery'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

/** The listing open in the editor: a saved one (its id and the `updated_at` it was read at) or a new one. */
interface Open {
  /**
   * Which opening of a listing this is: kept through its edits, saves and publishes,
   * new each time a listing is opened. An answer is applied only while its opening is
   * still the open one, so a slow publish never puts back a listing the user left.
   */
  key: symbol
  id: string | null
  updatedAt: string | null
  published: boolean
  draft: ListingDraft
  /** What was last saved (`savedKey`), to tell whether the draft needs saving before a publish. */
  saved: string | null
  /**
   * #6131 — whether a new listing's parameters, filaments and pictures are set: by "Sell
   * on storefront", or by the smart defaults once its template's schema loads. A template
   * changed in the editor clears it, so the new one's defaults fill in.
   */
  filled: boolean
  /**
   * #6290 — the fields the person edited in this opening. A value the page derives (the
   * title from the first design, the smart defaults, the pictures) fills only a field not
   * in here, so an answer that lands late never overwrites what was typed or cleared.
   */
  touched: readonly Field[]
  /** What "Sell on storefront" said to know before publishing (a version taken instead, a slow render). */
  notes: string[]
  /** #6213 — the pictures the public site shows now (`liveMedia`). */
  live: LivePictures
  /**
   * #6710 §9.4 — the file the stored listing sells and its pin, as last read or saved: a save
   * of another file drops that pin, so the page asks first.
   */
  stored: { id: number; library: string; pinned: string | null; repin: boolean; media_ids: readonly string[]; colours: readonly string[] } | null
  /** #6710 — the published snapshot of the listing's file: its pinned version's plates and parts. */
  snapshot: StorefrontFileSnapshot | null
}

/** The draft's fields a derived value may fill (`Open.touched`). */
type Field = 'title' | 'params' | 'colours' | 'media_ids'

/**
 * The fields `next` changes from `cur`, added to `touched`; a new template's own fields start
 * untouched again. A change is told by reference: the editor builds a new `params`, `fixed`,
 * `colours` or `media_ids` only for an edit of it, and keeps the others as they were.
 */
function touchedBy(touched: readonly Field[], cur: ListingDraft, next: ListingDraft): Field[] {
  // The title and the ticked filaments outlive a design or file change (the price book does not change with it).
  const same = sameSource(cur, next)
  const kept = same ? touched : touched.filter((field) => field === 'title' || field === 'colours')
  const changed: Field[] = []
  if (next.title !== cur.title) changed.push('title')
  if (same && (next.params !== cur.params || next.fixed !== cur.fixed)) changed.push('params')
  if (next.colours !== cur.colours) changed.push('colours')
  if (same && next.media_ids !== cur.media_ids) changed.push('media_ids')
  return [...new Set([...kept, ...changed])]
}

/** Whether `a` and `b` sell the same thing: one design, or one library file (#6710). */
function sameSource(a: ListingDraft, b: ListingDraft): boolean {
  return a.slug === b.slug && isFileDraft(a) === isFileDraft(b) && a.library_file?.id === b.library_file?.id && a.library_file?.library === b.library_file?.library
}

/** How many listings were opened on this page: each opening's key is named by its number. */
let openings = 0

/** A new opening's key; its description names it uniquely, as the editor's React key. */
function newKey(): symbol {
  openings += 1
  return Symbol(`listing-${openings}`)
}

/** A new listing: blank, or the one "Sell on storefront" filled in. */
function fresh(sold?: SellListing, filled = sold !== undefined): Open {
  return { key: newKey(), id: null, updatedAt: null, published: false, draft: sold?.draft ?? emptyDraft(), saved: null, filled, touched: [], notes: sold?.notes ?? [], live: null, stored: null, snapshot: null }
}

/**
 * #6213 — the media ids a published listing shows, in order; null while it is not
 * published. A listing published before publish kept each picture's `media_id` is
 * `unknown`: its `media_ids` may have changed since (`PUT …/media` keeps it published when
 * a republish is refused), so its pictures are never matched by place.
 */
function liveMedia(listing: StorefrontListing): LivePictures {
  if (!listing.published) return null
  const ids = listing.media.map((item) => item.media_id)
  return ids.every((id) => typeof id === 'string') ? (ids as string[]) : 'unknown'
}

function opened(listing: StorefrontListing, key: symbol = newKey()): Open {
  const draft = draftOf(listing)
  const file = listing.library_file
  return {
    key,
    id: listing.id,
    updatedAt: listing.updated_at,
    published: listing.published,
    draft,
    saved: storedKey(listing),
    filled: true,
    touched: [],
    notes: [],
    live: liveMedia(listing),
    stored: file ? { id: file.id, library: file.library, pinned: file.pinned ?? null, repin: file.repin, media_ids: listing.media_ids, colours: listing.colours } : null,
    snapshot: listing.snapshot?.kind === 'library_file' ? listing.snapshot : null,
  }
}

/**
 * #6710 — `draft` with the pin and the request `listing` stored for its file: a save or a
 * publish answers them (a publish pins the version it read), and the draft keeps its edits.
 */
function withPin(draft: ListingDraft, listing: StorefrontListing): ListingDraft {
  const picked = draft.library_file
  const stored = listing.library_file
  if (!picked || !stored || stored.id !== picked.id || stored.library !== picked.library) return draft
  return { ...draft, library_file: { ...picked, pinned: stored.pinned ?? null, repin: stored.repin, filename: stored.filename || picked.filename } }
}

function message(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : String(error)
}

/** The alert for a refusal said beside its control (#6258, #6144): it points there. */
function refusalAlert(refusal: ListingRefusal, schema: DesignSchema | undefined): string {
  if (refusal.kind === 'material_not_allowed') return 'Not published: a colour on offer is of a material this listing does not allow. See “Materials allowed” below.'
  if (refusal.kind === 'locked_colours_unprintable') return 'Not published: no allowed material can print these colours. See “Colours on offer” below.'
  if (refusal.kind === 'filament_unknown') return 'Not published: a colour on offer is no longer in the price book. Untick it under “Colours on offer”, then publish again.'
  // #6710 §9.6 — said in the Source block, or under the colours when it names them.
  if (refusal.kind === 'file') return refusal.name === 'colours' ? 'Not published: the colours on offer need a change. See “Colours on offer” below.' : 'Not published: the file needs a change. See the note under “What this listing sells” below.'
  // #5701 — a save is refused too (what it cannot store), so it says nothing of publishing.
  if (refusal.kind === 'inputs') return 'The design needs a change. See the note under “Design” below.'
  const param = schema?.parameters?.find((p) => p.name === refusal.name)
  // #5701: a parameter the design sets itself has no row of its own. Until the schema is
  // read, the Design block shows no note, so the alert names the parameter instead.
  if (refusal.kind === 'param' && refusal.code === 'pipeline_set' && schema && !shownParams(schema).some((p) => p.name === refusal.name)) return 'Not published: the design needs a change. See the note under “Design” below.'
  // #7862: another refusal of a parameter the design sets has no row and no note either.
  if (refusal.kind === 'param' && schema?.pipeline_params?.includes(refusal.name)) return `Not published: “${param?.caption || refusal.name}” needs a change, but the design sets it itself, so this editor shows no row for it.`
  // #7778: any other refusal of a parameter with no row (a hidden one, or one this version
  // does not have) has no note under it to point to.
  if (refusal.kind === 'param' && schema && !shownParams(schema).some((p) => p.name === refusal.name)) return `Not published: “${param?.caption || refusal.name}” needs a change, but this editor shows no row for it: it is a hidden parameter of this design, or one this version does not have.`
  return `Not published: “${param?.caption || refusal.name}” needs a change. See the note under it below.`
}

/** What the list's links pass: the list's own query, so "Back to listings" returns to the same page. */
interface BackState {
  back?: string
}

/**
 * `/storefront/listings/<id>` and `/storefront/listings/new` (#5282, spec 2026-11-02 §5.3;
 * #6157) — one listing's editor on its own address, so it can be reloaded, linked and
 * gone back to: its form, Publish, Save draft, Unpublish and Delete, and a live preview of
 * the customer's view, the storefront's own `ListingView` mounted with the unsaved
 * listing. "Back to listings" returns to the list's page, search and filters, which the
 * list passed in the history state; a save stays here.
 *
 * `new?sell=job:<id>` or `new?sell=output:<id>` ("Sell on storefront", #6131) opens the new
 * listing filled in, unsaved; the parameter leaves the address once read.
 */
export function StorefrontListingPage() {
  const { id: routeId = 'new' } = useParams()
  const location = useLocation()
  const back = (location.state as BackState | null)?.back ?? ''
  const listPath = `/storefront${back}`
  const models = useAsync(() => api.listModels(), [])
  /** The newest templates read, for an answer that lands after renders it did not see (an upload's). */
  const latestModels = useRef(models.data)
  useEffect(() => {
    latestModels.current = models.data
  }, [models.data])
  const book = useAsync(() => api.priceBook(), [])
  /** #6258 — the shop's default materials, shown for a listing that names none. */
  const settings = useAsync(() => api.getSettings(), [])
  const shopMaterials = settings.data?.storefront_materials
  /** #6710 — the library a picked file is of: the one that serves. */
  const library = settings.data?.library_backend
  const [open, setOpen] = useState<Open | null>(() => (routeId === 'new' ? fresh() : null))
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** #6258 — what the last publish refused about the materials, shown beside its control until the next edit. */
  const [refusal, setRefusal] = useState<ListingRefusal | null>(null)
  // The customer's form starts empty, as on the public page: each field shows the shop's choice.
  const [values, setValues] = useState<ParamValues>({})

  const draft = open?.draft
  const slug = draft?.slug ?? ''
  const commit = draft?.commit ?? ''
  const versions = useAsync(() => (slug ? api.listVersions(slug) : Promise.resolve([])), [slug])
  const schema = useAsync(() => (slug && commit ? api.getSchema(slug, commit) : Promise.resolve(undefined)), [slug, commit])
  const filaments = useMemo(() => book.data?.filaments ?? [], [book.data])
  /**
   * Whether the schema and the price book a saved body is built from are in, or failed: until
   * then a saved listing reads as unchanged (#6140 review). A failed one is compared without
   * it, so an edit still reads as unsaved.
   */
  const fileSource = draft !== undefined && isFileDraft(draft)
  const loaded = (fileSource || schema.data !== undefined || schema.error !== undefined) && (book.data !== undefined || book.error !== undefined)
  /** #6710 — the file a file listing sells, as the library and its publish say. */
  const file = useListedFile(fileSource ? (draft?.library_file?.id ?? null) : null, open?.snapshot ?? null)
  const media = useMemo(() => models.data?.find((model) => model.slug === slug)?.media ?? [], [models.data, slug])
  /**
   * #6292 review — the listing has loaded, for "Colours on offer"'s one open-or-folded
   * decision: the price book has answered, and the colours are as they will start: a saved or
   * sold listing's at once, a new one's once its smart defaults are in, or once nothing will
   * fill them (the design's settings failed, or there is no design to choose: the templates
   * failed or there are none). A later design change does not undo it; the decision is made.
   */
  const coloursSettled =
    Boolean(book.data || book.error) &&
    (open?.filled === true || schema.error !== undefined || models.error !== undefined || models.data?.length === 0)

  /** The open listing's key now, which an answer that comes late compares against. */
  const openKey = useRef<symbol | null>(open?.key ?? null)
  useEffect(() => {
    openKey.current = open?.key ?? null
  }, [open])
  /** Whether the person changed the open listing since it was opened. */
  const edited = useRef(false)
  /** Whether the open listing holds edits a save has not written: leaving it asks first. */
  const dirty = useRef(false)
  /** `dirty` as state, for the guard that holds every in-app navigation away while it is set. */
  const [leaving, setLeaving] = useState(false)
  // Every in-app link, `navigate()` and Back away from this listing asks first while it
  // holds unsaved edits (#6157 review); the sidebar's links too, not only "Back to listings".
  const guard = useLeaveGuard(leaving)

  // The address names the listing: read it, unless it is the one already open (a new
  // listing's first save moves the address to its id and keeps its edits). Unsaved edits
  // are never dropped for a link without asking (#6140 review): the leave guard holds it.
  useEffect(() => {
    if (routeId === 'new') {
      if (!(open && open.id === null)) edited.current = false
      setOpen((cur) => (cur && cur.id === null ? cur : fresh()))
      setLoadError(null)
      return
    }
    if (openKey.current !== null && open?.id === routeId) return
    let live = true
    setOpen(null)
    setLoadError(null)
    api
      .storefrontListing(routeId)
      .then((listing) => {
        if (!live) return
        edited.current = false
        setOpen(opened(listing))
        setValues({})
      })
      .catch((caught: unknown) => {
        if (!live) return
        setLoadError(caught instanceof ApiError && caught.status === 404 ? 'That listing is gone.' : `Could not read the listing: ${message(caught)}`)
      })
    return () => {
      live = false
    }
    // Only a new address reads again; the open listing is compared as it is then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeId])

  // A new listing starts on the first template, at its current version, with the
  // whole of what the schema allows offered.
  useEffect(() => {
    if (!open || open.id !== null || isFileDraft(open.draft)) return
    const first = models.data?.[0]
    if (!open.draft.slug && first) {
      // A title the person typed or cleared stays (#6290); an untouched one takes the design's name.
      const title = open.touched.includes('title') ? open.draft.title : open.draft.title || first.name
      setOpen({ ...open, draft: { ...open.draft, slug: first.slug, title } })
    }
  }, [open, models.data])
  useEffect(() => {
    if (!open || isFileDraft(open.draft) || open.draft.commit || !versions.data?.length) return
    const current = versions.data.find((v) => v.current) ?? versions.data[0]
    if (current) setOpen({ ...open, draft: { ...open.draft, commit: current.commit } })
  }, [open, versions.data])
  // #6131 — the smart defaults (design 2026-11-13 §4), once the price book and the
  // templates (for the pictures) have answered; each fills only a field the person has not
  // edited (#6290).
  useEffect(() => {
    if (!open || open.filled || isFileDraft(open.draft) || !schema.data || !(book.data || book.error) || !(models.data || models.error)) return
    const defaults = defaultsFor(schema.data, filaments)
    const keep = (field: Field) => open.touched.includes(field)
    const draft = {
      ...open.draft,
      ...(keep('params') ? {} : { params: defaults.params, fixed: defaults.fixed }),
      ...(keep('colours') ? {} : { colours: defaults.colours }),
      ...(keep('media_ids') ? {} : { media_ids: sellMedia(media) }),
    }
    setOpen({ ...open, filled: true, draft })
  }, [open, schema.data, book.data, book.error, models.data, models.error, filaments, media])
  // #6710 §9.3 — a file's defaults, once its parts, its plates and the price book are read:
  // a new listing's title from the file's name, the colours nearest the file's own, and
  // every plate picture. Each fills only a field the person has not edited.
  useEffect(() => {
    const picked = open?.draft.library_file
    if (!open || open.filled || !isFileDraft(open.draft) || !picked || file?.slots == null || (file.plates === null && !file.platesFailed) || !(book.data || book.error)) return
    const keep = (field: Field) => open.touched.includes(field)
    const plates = platePictures(file.plates ?? [])
    const draft = {
      ...open.draft,
      ...(open.id === null && !keep('title') ? { title: fileTitle(picked.filename, filaments) } : {}),
      ...(keep('colours') ? {} : { colours: fileColours(file.slots, filaments) }),
      // An upload made before the file was read (it saves a new listing first) stays.
      ...(keep('media_ids') ? {} : { media_ids: [...plates, ...open.draft.media_ids.filter((id) => id.startsWith('upload:'))] }),
    }
    setOpen({ ...open, filled: true, draft })
  }, [open, file, book.data, book.error, filaments])

  // #6131 — "Sell on storefront" (`?sell=job:<id>` or `?sell=output:<id>`) fills the new
  // listing in. The parameter leaves the address once read, so a reload makes nothing twice.
  const [search, setSearch] = useSearchParams()
  const sell = search.get('sell')
  const [selling, setSelling] = useState(false)
  const sold = useRef<string | null>(null)
  useEffect(() => {
    if (!sell || sold.current === sell || !(models.data || models.error) || !(book.data || book.error) || !(settings.data || settings.error)) return
    sold.current = sell
    setSearch(
      (cur) => {
        const next = new URLSearchParams(cur)
        next.delete('sell')
        return next
      },
      { replace: true, state: location.state },
    )
    setSelling(true)
    setError(null)
    // Applied only while the listing open when it started is still the open one: a person
    // who opened another meanwhile keeps it (#6140 review).
    const started = openKey.current
    // #6710 §9.5 — `library:<id>`: the library's file, from its menu's "Sell on storefront…".
    const fileId = /^library:([1-9][0-9]*)$/.exec(sell)?.[1]
    const making =
      fileId !== undefined
        ? (() => {
            // The file is of the library that serves: never guessed when the settings failed.
            const library = settings.data?.library_backend
            if (!library) return Promise.reject(new Error('the settings could not be read, so the library that serves is not known. Reload the page to try again'))
            return api.getLibraryFile(Number(fileId)).then((entry) => ({
            draft: {
              ...switchSource(emptyDraft(), 'library_file'),
              library_file: { id: entry.id, library, filename: entry.filename, repin: false, pinned: null },
              title: fileTitle(entry.filename, book.data?.filaments ?? []),
            },
            notes: [],
          }))
          })()
        : sellListing(sell, book.data?.filaments ?? [], models.data ?? [])
    making
      .then((made) => {
        if (openKey.current !== started) {
          setError('The listing from “Sell on storefront” was not opened, because another listing was opened meanwhile. Choose “Sell on storefront…” again to fill it in.')
          return
        }
        // What the fill-in made is the person's work: leaving it asks first, as an edit does.
        edited.current = true
        // A file's colours and pictures fill in once its parts and plates are read.
        setOpen(fresh(made, fileId === undefined))
        setValues({})
      })
      .catch((caught: unknown) => setError(`Could not fill in the listing: ${message(caught)}`))
      .finally(() => setSelling(false))
  }, [sell, models.data, models.error, book.data, book.error, settings.data, settings.error, setSearch, location.state])

  // A version without some of the listing's parameters, or whose pipeline sets them: they go,
  // or the editor could neither show nor unlock them and publish would refuse the listing.
  useEffect(() => {
    if (!open || !schema.data) return
    const draft = withoutUnknown(open.draft, schema.data)
    if (draft !== open.draft) setOpen({ ...open, draft })
  }, [open, schema.data])

  const listingId = open?.id ?? null
  const preview = useMemo(() => {
    if (!draft) return null
    const shown = previewListing(draft, schema.data, filaments, media, (item) => api.mediaUrl(slug, item), shopMaterials)
    if (!isFileDraft(draft)) return shown
    // #6710: a file's plate pictures; an upload has no picture to read back before publish.
    const plates = draft.media_ids.flatMap((id) => {
      const plate = /^plate:(\d+)$/.exec(id)?.[1]
      const url = plate === undefined ? null : platePicture(draft, listingId, Number(plate))
      return url ? [{ url, kind: 'image' as const, caption: '' }] : []
    })
    return { ...shown, media: plates }
  }, [draft, schema.data, filaments, media, slug, shopMaterials, listingId])

  function changed(next: ListingDraft) {
    if (!open) return
    edited.current = true
    // The edit may be the fix: what publish refused is said again only by the next publish.
    setRefusal(null)
    // #6710: the stored file picked again is the pinned one again: its pin and request come back.
    const stored = open.stored
    const back = next.library_file && stored && next.library_file.id === stored.id && next.library_file.library === stored.library && next.library_file.pinned === null && next.library_file !== open.draft.library_file
    if (back && next.library_file) {
      // Its stored pictures come back too, and its colours unless the person ticked others;
      // no default fills over them.
      const colours = open.touched.includes('colours') ? next.colours : [...stored.colours]
      const draft = { ...next, library_file: { ...next.library_file, pinned: stored.pinned, repin: stored.repin }, media_ids: [...stored.media_ids], colours }
      const touched = touchedBy(open.touched, open.draft, draft)
      setOpen({ ...open, draft, filled: true, touched: touched.includes('media_ids') ? touched : [...touched, 'media_ids'] })
      return
    }
    // Another template's or file's defaults fill in once it is read.
    setOpen({ ...open, draft: next, filled: open.filled && sameSource(next, open.draft), touched: touchedBy(open.touched, open.draft, next) })
  }

  /**
   * #6213 — a picture uploaded in the editor of `key`'s opening: the template as the upload
   * left it put in the newest templates read (so the editor knows the new image at once),
   * and the id added to that listing as it is now (edits, saves and publishes may have
   * landed while it uploaded).
   */
  function pictureUploaded(key: symbol, model: ModelSummary, id: string) {
    const current = latestModels.current
    if (current) models.setData(current.map((m) => (m.slug === model.slug ? model : m)), { supersede: true })
    else models.refresh()
    whileOpen(key, (cur) => {
      if (cur.draft.media_ids.includes(id)) return cur
      edited.current = true
      const touched: Field[] = cur.touched.includes('media_ids') ? [...cur.touched] : [...cur.touched, 'media_ids']
      return { ...cur, touched, draft: { ...cur.draft, media_ids: [...cur.draft.media_ids, id] } }
    })
  }

  async function act(run: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setRefusal(null)
    try {
      await run()
    } catch (caught) {
      // #6258 — a refusal about the materials is said beside its control; the alert points there.
      const refused = caught instanceof ApiError ? listingRefusal(caught.problem) : null
      setRefusal(refused)
      setError(refused === null ? message(caught) : refusalAlert(refused, schema.data))
    } finally {
      setBusy(false)
    }
  }

  /** `next(cur)` applied while `key`'s opening is still the open listing; otherwise the open one is left alone. */
  function whileOpen(key: symbol, next: (cur: Open) => Open | null) {
    setOpen((cur) => (cur?.key === key ? next(cur) : cur))
  }

  /** A new listing's first save moves the address to its id, keeping the list's query for Back,
   * while that listing is still the open one. */
  function settle(key: symbol, saved: StorefrontListing) {
    // Saved, so the guard's `dirty` has not caught up yet in this render: leave without asking.
    if (openKey.current === key && routeId !== saved.id) guard.leaveTo(listingPath(saved.id), { replace: true, state: location.state })
  }

  /** The open listing saved if it changed; the saved listing, or null when nothing changed. */
  async function save(current: Open): Promise<StorefrontListing | null> {
    const body: StorefrontListingInput = listingInput(current.draft, schema.data, filaments)
    const text = savedKey(body)
    if (current.id !== null && current.saved === text) return null
    const why = unsaveable(body, schema.data)
    if (why) throw new Error(why)
    const saved =
      current.id === null || current.updatedAt === null
        ? await api.createStorefrontListing(body)
        : await api.updateStorefrontListing(current.id, body, current.updatedAt)
    // #6710: a save clears the snapshot, but a pin it keeps still names the version that
    // snapshot read, whose parts and plates the editor goes on showing.
    whileOpen(current.key, (cur) => {
      const next = opened(saved, cur.key)
      const kept = next.snapshot === null && cur.snapshot !== null && next.stored?.pinned === cur.snapshot.sha256 ? cur.snapshot : next.snapshot
      // A new listing saved before its file's defaults filled in (an upload's save) still takes them.
      const filling = cur.filled ? {} : { filled: false, touched: cur.touched }
      return { ...next, ...filling, snapshot: kept, draft: withPin(cur.draft, saved), saved: text }
    })
    return saved
  }

  /**
   * #6710 §9.4 — what saving `current` sells instead of the version its stored listing
   * pins (another file, or a design), or null when it keeps it. The save drops the kept
   * copy, so the page asks first.
   */
  function dropsPin(current: Open): 'file' | 'design' | null {
    if (!current.stored?.pinned) return null
    const picked = current.draft.library_file
    if (!isFileDraft(current.draft)) return 'design'
    return picked && (picked.id !== current.stored.id || picked.library !== current.stored.library) ? 'file' : null
  }
  /**
   * The save or publish waiting on the §9.4 question, and what it sells instead. Its Save runs
   * it from the render that handles the click, so it sends the listing as it is then.
   */
  const [asking, setAsking] = useState<{ run: 'save' | 'publish'; instead: 'file' | 'design' } | null>(null)

  async function onSave(confirmed = false) {
    if (!open) return
    const instead = confirmed ? null : dropsPin(open)
    if (instead) {
      setAsking({ run: 'save', instead })
      return
    }
    const current = open
    await act(async () => {
      const saved = await save(current)
      if (saved) settle(current.key, saved)
    })
  }

  /** #6710 §9.4 — "Keep the published version": the request withdrawn, saved at once when stored. */
  async function onKeepPublished() {
    if (!open?.draft.library_file) return
    const next = { ...open.draft, library_file: { ...open.draft.library_file, repin: false } }
    changed(next)
    if (!open.stored?.repin || open.id === null) return
    const current = { ...open, draft: next }
    await act(async () => {
      await save(current)
    })
  }

  /**
   * #6710 §5.4 — a picture for a file listing: a new listing is saved first (it needs an id),
   * then the picture is uploaded and its id added to the listing as it is then.
   */
  async function onUploadPicture(picture: File): Promise<string | null> {
    if (!open) return null
    const current = open
    let id = current.id
    if (id === null) {
      // Publish and Save draft wait while it is created, so neither creates it again.
      setBusy(true)
      let saved: StorefrontListing | null
      try {
        saved = await save(current)
      } finally {
        setBusy(false)
      }
      if (!saved) return null
      settle(current.key, saved)
      id = saved.id
    }
    const uploaded = await api.uploadStorefrontListingPicture(id, picture)
    whileOpen(current.key, (cur) => {
      if (cur.draft.media_ids.includes(uploaded.id)) return cur
      edited.current = true
      // Before the file's defaults fill in, the plate pictures still join it (they keep uploads).
      const touched: Field[] = !cur.filled || cur.touched.includes('media_ids') ? [...cur.touched] : [...cur.touched, 'media_ids']
      return { ...cur, touched, draft: { ...cur.draft, media_ids: [...cur.draft.media_ids, uploaded.id] } }
    })
    return uploaded.id
  }

  async function onPublish(confirmed = false) {
    if (!open) return
    const instead = confirmed ? null : dropsPin(open)
    if (instead) {
      setAsking({ run: 'publish', instead })
      return
    }
    const current = open
    await act(async () => {
      const saved = await save(current)
      const id = saved?.id ?? current.id
      if (id === null) return
      const published = await api.publishStorefrontListing(id)
      // The row as published: its `fixed` keeps only the shop's locks (the defaults it
      // filled are the snapshot's), so it is the body that was saved.
      whileOpen(current.key, (cur) => ({ ...opened(published, cur.key), draft: withPin(cur.draft, published), saved: storedKey(published) }))
      settle(current.key, published)
    })
  }

  async function onUnpublish() {
    if (!open?.id) return
    const { id, key } = open
    await act(async () => {
      const unpublished = await api.unpublishStorefrontListing(id)
      whileOpen(key, (cur) => ({ ...opened(unpublished, key), draft: cur.draft, saved: cur.saved }))
    })
  }

  async function onDelete() {
    if (!open?.id) return
    const { id, key } = open
    await act(async () => {
      await api.deleteStorefrontListing(id)
      // Back to the list only while this listing is still the one shown.
      if (openKey.current === key) guard.leaveTo(listPath)
    })
  }

  /**
   * #6131 — why Publish and Save draft wait, said beside them. A save builds its body from the
   * design's settings and the price book (`listingInput`), so both wait for those reads (#11111).
   */
  const missing = !draft
    ? null
    : isFileDraft(draft)
      ? !draft.library_file
        ? 'Choose a library file to publish.'
        : !draft.title.trim()
          ? 'Give the product a title to publish.'
          : !loaded
            ? 'Publish waits for the price book.'
            : null
      : !draft.commit
        ? 'Choose a design and its version to publish.'
        : !draft.title.trim()
          ? 'Give the product a title to publish.'
          : !loaded
            ? 'Publish waits for the design’s settings and the price book.'
            : null
  /** #6131 — a published listing with unsaved changes: saving it takes it off the store. */
  const liveChanged = open !== null && open.published && draft !== undefined && loaded && open.saved !== savedKey(listingInput(draft, schema.data, filaments))
  /** Whether the open listing holds what a save would write and has not: a new one always does. */
  const unsaved = open !== null && (open.id === null || (loaded && open.saved !== savedKey(listingInput(open.draft, schema.data, filaments))))
  // An edit always changes `open`, so this runs after each one. Before the reads a saved body
  // is built from land, an edit cannot be compared with the saved listing: it counts as unsaved.
  useEffect(() => {
    dirty.current = edited.current && (unsaved || (open !== null && !loaded))
    setLeaving(dirty.current)
  }, [open, unsaved, loaded])
  // Closing the tab or reloading with unsaved edits asks first.
  useEffect(() => {
    function onUnload(event: BeforeUnloadEvent) {
      if (dirty.current) event.preventDefault()
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      // Unmounted: an answer that comes late navigates nowhere.
      openKey.current = null
    }
  }, [])

  return (
    <div className="h-full overflow-y-auto" data-testid="storefront-listing-page">
      <div className="mx-auto flex max-w-page flex-col gap-4 px-4 py-6">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="ghost" size="sm" asChild>
            <Link to={listPath}>
              <ArrowLeftIcon />
              Back to listings
            </Link>
          </Button>
          <h1 className="mr-auto min-w-0 truncate text-xl font-semibold tracking-tight">{open?.id === null ? 'New listing' : (open?.draft.title ?? 'Listing')}</h1>
          {open && open.id !== null && (open.published ? <Badge>Published</Badge> : <Badge variant="outline">Draft</Badge>)}
          {(unsaved || leaving) && open?.id !== null && <span className="text-[13px] text-muted-foreground">Unsaved changes</span>}
        </div>
        {(error ?? loadError) && (
          <p role="alert" className="text-[13px] text-warn">
            {error ?? loadError}
          </p>
        )}
        {selling && <p className="text-sm text-muted-foreground">Filling in the listing…</p>}
        {!open && !loadError && (
          <div role="status" aria-label="Loading the listing" className="flex flex-col gap-2">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        )}
        {open && draft && (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
            <section aria-label="Listing" className="flex min-w-0 flex-col gap-3">
              {open.notes.map((note) => (
                <p key={note} role="note" className="rounded-md border border-warn/50 bg-warn/5 p-2 text-[13px]">
                  {note}
                </p>
              ))}
              {liveChanged && <p className="text-[13px] text-muted-foreground">Saving a draft takes this listing off the store until you publish it again.</p>}
              {missing && <p className="text-[13px] text-muted-foreground">{missing}</p>}
              <div className="sticky top-0 z-10 -mx-1 flex flex-wrap gap-2 bg-background px-1 py-2" data-testid="listing-actions">
                <Button disabled={busy || missing !== null} onClick={() => void onPublish()}>
                  Publish
                </Button>
                <Button variant="outline" disabled={busy || missing !== null} onClick={() => void onSave()}>
                  Save draft
                </Button>
                {open.published && (
                  <Button variant="outline" disabled={busy} onClick={() => void onUnpublish()}>
                    Unpublish
                  </Button>
                )}
                {open.id !== null && !open.published && (
                  <Button variant="destructive" disabled={busy} onClick={() => void onDelete()}>
                    Delete
                  </Button>
                )}
              </div>
              {open.published && open.id !== null && open.updatedAt !== null && <PrepareColours listingId={open.id} version={open.updatedAt} />}
              <ListingEditor
                key={open.key.description}
                isNew={open.id === null}
                draft={draft}
                onChange={changed}
                models={models.data ?? []}
                versions={versions.data}
                schema={schema.data}
                schemaState={schema.error ? 'failed' : 'loading'}
                filaments={filaments}
                media={media}
                live={open.live}
                mediaState={models.error ? 'failed' : models.data ? 'ready' : 'loading'}
                onPictureUploaded={(model, id) => pictureUploaded(open.key, model, id)}
                coloursSettled={coloursSettled}
                bookState={book.error ? 'failed' : book.data ? 'ready' : 'loading'}
                shopMaterials={shopMaterials}
                refusal={refusal}
                file={file}
                library={library ?? (settings.error ? null : undefined)}
                listingId={open.id}
                onUploadPicture={onUploadPicture}
                onKeepPublished={() => void onKeepPublished()}
              />
            </section>

            <section aria-label="Preview" className="flex min-w-0 flex-col gap-2 lg:sticky lg:top-0 lg:max-h-screen lg:self-start lg:overflow-y-auto">
              <h2 className="text-sm font-medium">What a customer sees</h2>
              <div data-testid="listing-preview" className="rounded-md border p-3">
                {preview ? (
                  <ListingView
                    listing={preview}
                    values={values}
                    headingLevel={2}
                    onChange={(name: string, next: ParamValue | undefined) =>
                      setValues(({ [name]: _old, ...rest }) => (next === undefined ? rest : { ...rest, [name]: next }))
                    }
                  />
                ) : (
                  <p className="text-sm text-muted-foreground">Nothing to show yet.</p>
                )}
              </div>
            </section>
          </div>
        )}
      </div>

      <AlertDialog open={asking !== null} onOpenChange={(next) => !next && setAsking(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{asking?.instead === 'design' ? 'Sell the design you picked?' : 'Sell the file you picked?'}</AlertDialogTitle>
            <AlertDialogDescription>
              Customers lose the version you published. The next publish sells the {asking?.instead === 'design' ? 'design' : 'file'} you picked.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const run = asking?.run
                setAsking(null)
                if (run === 'save') void onSave(true)
                else if (run === 'publish') void onPublish(true)
              }}
            >
              Save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={guard.pending !== null} onOpenChange={(next) => !next && guard.stay()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>Your changes to this listing have not been saved, and will be lost. Save first to keep them.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={guard.leave}>
              Leave without saving
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
