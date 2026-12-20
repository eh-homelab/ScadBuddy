import { useRef, useState, type DragEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { api, ApiError } from '../../api/client'
import type { PrintAttachment, PrintDetail } from '../../api/types'
import { formatBytes, formatDuration } from '../../lib/format'
import { MEDIA_ACCEPT, failure, mediaProblem, useUploadLimit, useUploadsAtOnce } from '../../lib/mediaFiles'
import { modelPath } from '../../lib/deeplink'
import { CameraIcon, ImagePlusIcon, Trash2Icon } from 'lucide-react'
import { Hint } from '../Hint'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { Spinner } from '../ui/spinner'
import { PrintStatus } from './PrintStatus'

type Upload = { id: number; name: string; fraction: number }
/** Its own id, as an upload's: two files can fail with the same words (#3114). */
type Refusal = { id: number; text: string }

/** The server's caption limit (`MAX_CAPTION_CHARS`, `library/media.py`). */
const MAX_CAPTION_CHARS = 1000
/** The run picker's value for "no run". */
const NO_RUN = 'none'

type Run = PrintDetail['outcome']['runs'][number]
/** A run with its place among the print's runs, the first started being 1. */
type NumberedRun = { run: Run; number: number }
type RunGroups = {
  /** Newest first, each with the attachments that belong to it. */
  runs: Array<NumberedRun & { attachments: PrintAttachment[] }>
  /** Those with no run, or with a run the print does not list. */
  unassigned: PrintAttachment[]
}

const startedAt = (run: Run) => (run.started_at ? new Date(run.started_at).getTime() : Number.NEGATIVE_INFINITY)

/** #9558 — the runs in the order they started, as the backend's `newest_run` orders them. */
function numberedRuns(runs: Run[]): NumberedRun[] {
  return [...runs]
    .sort((a, b) => startedAt(a) - startedAt(b) || a.id - b.id)
    .map((run, index) => ({ run, number: index + 1 }))
}

/** #9558 — each run's attachments, newest run first, and those with no run. */
function groupByRun(attachments: PrintAttachment[], runs: Run[]): RunGroups {
  const known = new Set(runs.map((run) => run.id))
  return {
    runs: numberedRuns(runs)
      .map((each) => ({ ...each, attachments: attachments.filter((one) => one.run_id === each.run.id) }))
      .reverse(),
    unassigned: attachments.filter((one) => one.run_id === null || !known.has(one.run_id)),
  }
}

function when(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function runName({ run, number }: NumberedRun): string {
  const start = when(run.started_at)
  return start ? `Run ${number}, ${start}` : `Run ${number}`
}

/**
 * #309, #311 — photos and videos of the real finished object. Dropped, chosen, or taken
 * with a phone's camera; each with a caption, removable, and copied into the template's
 * gallery on request. Bambuddy keeps the files (a photo on the print too), ScadBuddy
 * which they are and their captions.
 */
export function PrintAttachments({ print, onChanged }: { print: PrintDetail; onChanged: () => void }) {
  const runs = print.outcome.runs
  // One run, or none: the section shows one list, with no run picker (#9558).
  const byRun = runs.length > 1
  const numbered = numberedRuns(runs)
  const newest = numbered.at(-1)?.run
  const [chosen, setChosen] = useState<number | null>(null)
  // Where uploads go: the run picked, while the print still lists it, else the newest.
  const target = byRun ? (runs.find((run) => run.id === chosen)?.id ?? newest?.id) : undefined
  const limit = useUploadLimit()
  // Uploads sent at once, across every drop and pick; the rest wait in order (#9391).
  const atOnce = useUploadsAtOnce()
  const [uploads, setUploads] = useState<Upload[]>([])
  const nextUpload = useRef(0)
  /** Uploads not yet finished, from every drop and pick. */
  const running = useRef(0)
  /** The uploads sending now, and the starts of those that wait for a slot. */
  const slots = useRef<{ sending: number; waiting: Array<() => void> }>({ sending: 0, waiting: [] })
  const [errors, setErrors] = useState<Refusal[]>([])
  const nextError = useRef(0)
  const [over, setOver] = useState(false)

  async function add(files: File[]) {
    if (files.length === 0) return
    const [most, together] = await Promise.all([limit(), atOnce()])
    const refusal = (text: string): Refusal => ({ id: (nextError.current += 1), text })
    const problems: Refusal[] = []
    const fine: File[] = []
    for (const file of files) {
      const problem = mediaProblem(file, most)
      if (problem) problems.push(refusal(problem))
      else fine.push(file)
    }
    // A drop while an earlier one still uploads keeps that one's refusals (#3114).
    const earlier = running.current > 0
    setErrors((now) => (earlier ? [...now, ...problems] : problems))
    running.current += fine.length
    // Each is listed at once; at most `together` send at once, the rest in order.
    const queued = fine.map((file) => {
      // Its own id: a phone's camera names every capture alike (image.jpg).
      const id = (nextUpload.current += 1)
      return { id, file }
    })
    setUploads((now) => [...now, ...queued.map(({ id, file }) => ({ id, name: file.name, fraction: 0 }))])
    await Promise.all(queued.map(({ id, file }) => send(id, file, refusal, target, together)))
  }

  async function send(
    id: number,
    file: File,
    refusal: (text: string) => Refusal,
    runId: number | undefined,
    together: number,
  ) {
    const slot = slots.current
    if (slot.sending >= together) await new Promise<void>((start) => slot.waiting.push(start))
    else slot.sending += 1
    try {
      await api.addPrintAttachment(
        print.archive_id,
        file,
        '',
        (fraction) => setUploads((now) => now.map((upload) => (upload.id === id ? { ...upload, fraction } : upload))),
        runId,
      )
      // Shown as each lands, not once the last of a batch of large videos has (#3114).
      onChanged()
    } catch (caught) {
      setErrors((now) => [...now, refusal(`${file.name}: ${failure(caught)}`)])
    } finally {
      running.current -= 1
      setUploads((now) => now.filter((upload) => upload.id !== id))
      // The slot passes to the next waiting upload, or is freed.
      const next = slot.waiting.shift()
      if (next) next()
      else slot.sending -= 1
    }
  }

  function dropped(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setOver(false)
    void add([...event.dataTransfer.files])
  }

  const attachments = print.media.attachments
  return (
    <div className="flex flex-col gap-3">
      <div
        data-testid="attach-drop"
        onDragOver={(event) => {
          event.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={dropped}
        className={cn(
          'flex flex-wrap items-center gap-2 rounded-xl border border-dashed p-3 text-[13px] text-muted-foreground transition-colors',
          over && 'border-primary bg-muted',
        )}
      >
        <span className="mr-auto">Drop photos or videos of the finished print here, or</span>
        {target !== undefined && (
          <Select value={String(target)} onValueChange={(next) => setChosen(Number(next))}>
            <SelectTrigger size="sm" aria-label="Add to run" className="min-w-0 max-w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              {[...numbered].reverse().map((each) => (
                <SelectItem key={each.run.id} value={String(each.run.id)}>
                  {runName(each)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <FilePick
          label="Take a photo"
          icon={<CameraIcon aria-hidden="true" />}
          accept="image/*"
          capture
          onPick={(files) => void add(files)}
        />
        <FilePick
          label="Choose files"
          icon={<ImagePlusIcon aria-hidden="true" />}
          accept={MEDIA_ACCEPT}
          multiple
          onPick={(files) => void add(files)}
        />
      </div>
      {uploads.length > 0 && (
        <ul aria-label="Uploading" className="space-y-1 text-xs text-muted-foreground">
          {uploads.map((upload) => (
            <li key={upload.id} className="flex items-center gap-2">
              <Spinner /> {upload.name}
              <progress
                max={1}
                value={upload.fraction}
                aria-label={`Uploading ${upload.name}`}
                className="h-1.5 flex-1 overflow-hidden rounded-full accent-primary"
              />
            </li>
          ))}
        </ul>
      )}
      {errors.length > 0 && (
        <ul role="alert" className="space-y-0.5 text-xs text-warn">
          {errors.map((error) => (
            <li key={error.id}>{error.text}</li>
          ))}
        </ul>
      )}
      {attachments.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No photos or videos added yet.</p>
      ) : byRun ? (
        <ByRun print={print} onChanged={onChanged} />
      ) : (
        <AttachmentList label="Added photos and videos" print={print} attachments={attachments} onChanged={onChanged} />
      )}
    </div>
  )
}

function AttachmentList({
  label,
  print,
  attachments,
  runs,
  onChanged,
}: {
  label: string
  print: PrintDetail
  attachments: PrintAttachment[]
  runs?: NumberedRun[]
  onChanged: () => void
}) {
  return (
    <ul aria-label={label} className="grid gap-3 sm:grid-cols-2">
      {attachments.map((attachment) => (
        <AttachmentItem key={attachment.id} print={print} attachment={attachment} runs={runs} onChanged={onChanged} />
      ))}
    </ul>
  )
}

/**
 * #9558 — a print printed more than once: each run, newest first, on a rail that joins
 * them in time, with its facts and its own photos; then those that belong to no run.
 */
function ByRun({ print, onChanged }: { print: PrintDetail; onChanged: () => void }) {
  const runs = print.outcome.runs
  const groups = groupByRun(print.media.attachments, runs)
  const numbered = numberedRuns(runs)
  return (
    <div className="flex flex-col gap-4">
      <ol aria-label="Runs and their photos" className="flex flex-col">
        {groups.runs.map(({ run, number, attachments }, index) => {
          const facts = [
            when(run.started_at),
            run.duration_seconds != null ? formatDuration(run.duration_seconds) : null,
            run.filament_used_grams != null ? `${run.filament_used_grams} g` : null,
          ].filter((fact): fact is string => fact !== null)
          const last = index === groups.runs.length - 1
          return (
            <li key={run.id} aria-label={`Run ${number}`} className={cn('relative pl-5', !last && 'pb-5')}>
              {/* The rail: it joins each run to the one before it. */}
              {!last && <span aria-hidden="true" className="absolute top-3 bottom-0 left-[4px] w-px bg-border" />}
              <span
                aria-hidden="true"
                className={cn(
                  'absolute top-1.5 left-0 size-2.5 rounded-full',
                  index === 0 ? 'bg-primary' : 'border border-muted-foreground/60 bg-background',
                )}
              />
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <h3 className="text-[13px] font-medium">{`Run ${number}`}</h3>
                <PrintStatus status={run.status} />
                {facts.map((fact) => (
                  <span key={fact} className="sb-num text-xs text-muted-foreground">
                    {fact}
                  </span>
                ))}
              </div>
              {attachments.length === 0 ? (
                <p className="text-xs text-muted-foreground">No photos or videos of this run yet.</p>
              ) : (
                <AttachmentList
                  label={`Photos and videos of run ${number}`}
                  print={print}
                  attachments={attachments}
                  runs={numbered}
                  onChanged={onChanged}
                />
              )}
            </li>
          )
        })}
      </ol>
      {groups.unassigned.length > 0 && (
        <section aria-labelledby={`unassigned-${print.archive_id}`} className="flex flex-col gap-2">
          <h3 id={`unassigned-${print.archive_id}`} className="text-[13px] font-medium">
            Not assigned to a run
          </h3>
          <AttachmentList
            label="Photos and videos not assigned to a run"
            print={print}
            attachments={groups.unassigned}
            runs={numbered}
            onChanged={onChanged}
          />
        </section>
      )}
    </div>
  )
}

function FilePick({
  label,
  icon,
  accept,
  capture,
  multiple,
  onPick,
}: {
  label: string
  icon: ReactNode
  accept: string
  capture?: boolean
  multiple?: boolean
  onPick: (files: File[]) => void
}) {
  return (
    // The file input inside it is what takes focus and opens the picker, so the ring
    // follows its focus.
    <Button
      asChild
      variant="outline"
      size="sm"
      className="cursor-pointer has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/50"
    >
      <label>
        {icon}
        {label}
        <input
          type="file"
          aria-label={label}
          accept={accept}
          multiple={multiple}
          // A phone opens its camera rather than the photo library.
          capture={capture ? 'environment' : undefined}
          className="sr-only"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            onPick(files)
          }}
        />
      </label>
    </Button>
  )
}

type Action = 'caption' | 'delete' | 'promote' | 'run'

function AttachmentItem({
  print,
  attachment,
  runs,
  onChanged,
}: {
  print: PrintDetail
  attachment: PrintAttachment
  /** The print's runs, when it has more than one: the attachment can move between them. */
  runs?: NumberedRun[]
  onChanged: () => void
}) {
  const [caption, setCaption] = useState(attachment.caption ?? '')
  const [busy, setBusy] = useState<Action | null>(null)
  const [error, setError] = useState<{ what: Action; text: string } | null>(null)
  // The print's own record says, once read again; `copied` until then (#3114).
  const [copied, setCopied] = useState(false)
  const promoted = copied || (print.slug !== null && attachment.promoted_to.includes(print.slug))
  const [confirming, setConfirming] = useState(false)
  const name = attachment.caption ?? attachment.filename

  async function act(what: Action, call: () => Promise<unknown>) {
    setBusy(what)
    setError(null)
    try {
      await call()
      if (what === 'promote') setCopied(true)
      onChanged()
      if (what === 'delete') setConfirming(false)
    } catch (caught) {
      setError({ what, text: failure(caught) })
      // Copied from another tab, say (a 409): the print read again says so, and the
      // refusal is not shown once it does (#3114). The route's other 409s (the template
      // full, a copy still in flight) leave `promoted_to` without this template, so
      // theirs stays shown: what hides it is the record, not the status.
      if (what === 'promote' && caught instanceof ApiError && caught.status === 409) onChanged()
    } finally {
      setBusy(null)
    }
  }

  const changed = caption.trim() !== (attachment.caption ?? '')
  return (
    <li aria-label={name} className="min-w-0">
      <Card size="sm" className="h-full gap-2 pt-0">
        {attachment.kind === 'video' ? (
          <video
            src={attachment.url}
            controls
            playsInline
            preload="metadata"
            aria-label={name}
            className="aspect-video w-full rounded-t-xl bg-black"
          />
        ) : (
          <img src={attachment.url} alt={name} className="aspect-video w-full object-cover" />
        )}
        <div className="flex min-w-0 flex-col gap-2 px-3">
          <Hint content={attachment.filename}>
            <span className="sb-num truncate text-[11px] text-muted-foreground">
              {attachment.filename} · {formatBytes(attachment.size_bytes)}
            </span>
          </Hint>
          <form
            className="flex gap-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              void act('caption', () => api.captionPrintAttachment(print.archive_id, attachment.id, caption.trim()))
            }}
          >
            <Input
              value={caption}
              onChange={(event) => setCaption(event.target.value)}
              aria-label={`Caption for ${attachment.filename}`}
              placeholder="Caption"
              maxLength={MAX_CAPTION_CHARS}
              className="h-7 min-w-0 flex-1"
            />
            {changed && (
              <Button size="sm" type="submit" disabled={busy !== null}>
                {busy === 'caption' && <Spinner />}
                Save
              </Button>
            )}
          </form>
          {runs && (
            <Select
              value={
                attachment.run_id !== null && runs.some(({ run }) => run.id === attachment.run_id)
                  ? String(attachment.run_id)
                  : NO_RUN
              }
              disabled={busy !== null}
              onValueChange={(next) =>
                void act('run', () =>
                  api.movePrintAttachment(print.archive_id, attachment.id, next === NO_RUN ? null : Number(next)),
                )
              }
            >
              <SelectTrigger size="sm" aria-label={`Run of ${attachment.filename}`} className="h-7 min-w-0 max-w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {[...runs].reverse().map((each) => (
                  <SelectItem key={each.run.id} value={String(each.run.id)}>
                    {runName(each)}
                  </SelectItem>
                ))}
                <SelectItem value={NO_RUN}>Not assigned to a run</SelectItem>
              </SelectContent>
            </Select>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {print.slug && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null || promoted}
                onClick={() =>
                  void act('promote', () => api.promotePrintAttachment(print.archive_id, attachment.id, print.slug!))
                }
              >
                {busy === 'promote' && <Spinner />}
                {promoted ? 'Added to the gallery' : 'Add to the template’s gallery'}
              </Button>
            )}
            {promoted && print.slug && (
              <Button asChild variant="link" size="sm" className="px-1">
                <Link to={modelPath(print.slug)}>See the gallery</Link>
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                setError(null)
                setConfirming(true)
              }}
            >
              <Trash2Icon aria-hidden="true" />
              Remove
            </Button>
          </div>
          {error && !confirming && !(error.what === 'promote' && promoted) && (
            <p role="alert" className="text-xs text-warn">
              {error.text}
            </p>
          )}
        </div>
      </Card>
      <AlertDialog open={confirming} onOpenChange={(next) => !next && busy !== 'delete' && setConfirming(false)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Remove ${name}?`}</AlertDialogTitle>
            <AlertDialogDescription>Delete it from ScadBuddy and Bambuddy?</AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error.text}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'delete'}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy !== null}
              onClick={() => void act('delete', () => api.deletePrintAttachment(print.archive_id, attachment.id))}
            >
              {busy === 'delete' && <Spinner />}
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}
