import { CheckIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { resolveCode } from '../../../api/filament'
import { entityApi, type EntityAttachment } from '../../entities/api'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { InputField } from '../../../lib/flowInputs'
import { misfit } from '../../../lib/scanMisfit'

/** #9003 — the scan or entity field whose code names the entity an upload attaches to. */
export interface AttachSource {
  label: string
  /** The code the field holds now ('' while it holds none). */
  value: string
  expects: InputField['expects']
}

/** Where an upload goes: an entity, one still waiting for its scan field, or nothing yet known. */
type Target = { entity: string } | { waiting: string }

/**
 * #8062 — a photo or a file for a task's answer. It uploads to the task's entity
 * (`task:<id>`, R4) and the answer is the attachment's id. A phone offers its camera for
 * a photo (`accept` of images).
 *
 * #9003 — with `attachTo`, it uploads to that entity instead (a fixed one, or the row the
 * `source` field's code names, once that code names a row the field takes), under `role`,
 * and also offers the entity's photos to pick. The answer is still an attachment id.
 */
export function UploadField({
  id,
  taskId,
  accept,
  capture,
  common,
  attachTo,
  role,
  source,
  onChange,
  onUploaded,
}: {
  id?: string
  taskId: string
  accept?: string
  capture?: boolean
  common?: Record<string, unknown>
  attachTo?: InputField['attachTo']
  role?: string
  source?: AttachSource
  onChange: (attachmentId: string) => void
  /** #8787 — the upload ended, or a photo was picked: a photo field may then send the answer by itself. */
  onUploaded?: (attachmentId: string) => void
}) {
  const [state, setState] = useState<{ busy: boolean; name?: string; error?: string; picked?: boolean }>({ busy: false })
  const target = useTarget(taskId, attachTo, source)
  const entity = target && 'entity' in target ? target.entity : null
  const [photos, setPhotos] = useState<EntityAttachment[]>([])
  const [picked, setPicked] = useState<string | null>(null)

  // A photo is the entity's: another entity (another code scanned) empties the answer.
  const change = useRef(onChange)
  // The entity now, for an upload that ends after another code was scanned.
  const current = useRef(entity)
  useEffect(() => {
    change.current = onChange
    current.current = entity
  })
  const was = useRef(entity)
  useEffect(() => {
    if (was.current === entity) return
    if (was.current !== null) {
      change.current('')
      setState({ busy: false })
    }
    was.current = entity
  }, [entity])

  // The entity's own photos, read again whenever the entity changes.
  const offers = attachTo !== undefined
  useEffect(() => {
    setPhotos([])
    setPicked(null)
    if (!offers || !entity) return
    let live = true
    entityApi
      .attachments(entity)
      .then((all) => live && setPhotos(newestFirst(all.filter((one) => one.kind === 'image'))))
      .catch(() => live && setPhotos([]))
    return () => {
      live = false
    }
  }, [offers, entity])

  async function pick(file: File | undefined) {
    if (!file || !entity) return
    setState({ busy: true, name: file.name })
    setPicked(null)
    onChange('')
    const sentTo = entity
    try {
      const attachment = await entityApi.addAttachment(entity, file, { role: attachTo ? (role ?? (capture ? 'photo' : 'other')) : 'answer' })
      // Another code was scanned meanwhile: the upload is the old entity's.
      if (current.current !== sentTo) {
        setState({ busy: false })
        return
      }
      onChange(attachment.id)
      setState({ busy: false, name: attachment.filename || file.name })
      if (attachTo) setPhotos((now) => [attachment, ...now.filter((one) => one.id !== attachment.id)])
      setPicked(attachment.id)
      onUploaded?.(attachment.id)
    } catch (caught) {
      // The old entity's refusal says nothing about the entity the field names now.
      if (current.current !== sentTo) {
        setState({ busy: false })
        return
      }
      setState({ busy: false, error: caught instanceof Error ? caught.message : String(caught) })
    }
  }

  function choose(photo: EntityAttachment) {
    setState({ busy: false, name: photo.filename, picked: true })
    setPicked(photo.id)
    onChange(photo.id)
    onUploaded?.(photo.id)
  }

  const waiting = target && 'waiting' in target ? target.waiting : null
  return (
    <div className="flex flex-col gap-2">
      <Input
        {...common}
        id={id}
        type="file"
        accept={accept}
        capture={capture ? 'environment' : undefined}
        className="h-11 py-2 text-base"
        disabled={state.busy || !entity}
        onChange={(event) => void pick(event.target.files?.[0])}
      />
      {waiting && (
        <p role="status" className="text-[12px] text-muted-foreground">
          {waiting}
        </p>
      )}
      {photos.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="text-[12px] text-muted-foreground">Or pick a photo it has</p>
          <ToggleGroup
            type="single"
            aria-label="Its photos"
            spacing={2}
            className="flex flex-wrap"
            value={picked ?? ''}
            onValueChange={(id) => {
              const photo = photos.find((one) => one.id === id)
              if (photo) choose(photo)
            }}
          >
            {photos.map((photo) => {
              const on = picked === photo.id
              return (
                <ToggleGroupItem
                  key={photo.id}
                  value={photo.id}
                  aria-label={photo.filename}
                  disabled={state.busy}
                  className={`relative size-20 overflow-hidden rounded-md border bg-muted p-0 ${on ? 'border-primary ring-2 ring-primary' : 'border-border hover:border-foreground/40'}`}
                >
                  <img
                    src={entityApi.attachmentThumbnailUrl(photo.entity, photo.id)}
                    alt=""
                    loading="lazy"
                    className="size-full object-cover"
                    // No small copy (a GIF, a HEIC): the file itself, once.
                    onError={(event) => {
                      const full = entityApi.attachmentUrl(photo.entity, photo.id)
                      if (event.currentTarget.src !== new URL(full, window.location.href).href) event.currentTarget.src = full
                    }}
                  />
                  {on && (
                    <span className="absolute top-1 right-1 rounded-full bg-primary p-0.5 text-primary-foreground">
                      <CheckIcon className="size-3" aria-hidden />
                    </span>
                  )}
                </ToggleGroupItem>
              )
            })}
          </ToggleGroup>
        </div>
      )}
      {state.busy && (
        <p role="status" className="text-[12px] text-muted-foreground">
          Uploading {state.name}…
        </p>
      )}
      {!state.busy && state.name && !state.error && (
        <p role="status" className="text-[12px] break-all text-muted-foreground">
          {state.picked ? 'Picked' : 'Uploaded'} {state.name}
        </p>
      )}
      {state.error && (
        <p role="alert" className="text-[12px] break-words text-destructive">
          {state.error}
        </p>
      )}
    </div>
  )
}

/** Photos by `created_at`, newest first (one with none last), whatever order the list came in. */
function newestFirst(photos: EntityAttachment[]): EntityAttachment[] {
  const at = (one: EntityAttachment) => (one.created_at ? Date.parse(one.created_at) : Number.NEGATIVE_INFINITY)
  return [...photos].sort((a, b) => at(b) - at(a))
}

/**
 * The entity an upload goes to: the task's with no `attachTo`, the fixed one, or the row the
 * source field's code names. Until that code names a row the field takes, it says what to
 * do first. The server checks the answer's entity again.
 */
function useTarget(taskId: string, attachTo: InputField['attachTo'], source: AttachSource | undefined): Target | null {
  const code = source?.value.trim() ?? ''
  const label = source?.label ?? ''
  // By value: the form draws its fields anew on each render.
  const expectsKey = JSON.stringify(source?.expects ?? {})
  const [found, setFound] = useState<{ code: string; target: Target } | null>(null)
  const byField = attachTo !== undefined && 'field' in attachTo
  useEffect(() => {
    if (!byField || !code) return
    let live = true
    resolveCode(code)
      .then((row) => {
        if (!live) return
        const why = row.archived ? `${row.code} is archived` : misfit(row, JSON.parse(expectsKey) as InputField['expects'])
        setFound({ code, target: why ? { waiting: `${why}: the photo goes on what ${label} names.` } : { entity: `${row.kind}:${row.id}` } })
      })
      .catch(() => live && setFound({ code, target: { waiting: `No thing has the code in ${label} yet.` } }))
    return () => {
      live = false
    }
  }, [byField, code, label, expectsKey])
  if (!attachTo) return { entity: `task:${taskId}` }
  if ('entity' in attachTo) return { entity: attachTo.entity }
  if (!code) return { waiting: `Scan ${label} first: the photo goes on what it names.` }
  if (found?.code !== code) return { waiting: `Looking up ${code}…` }
  return found.target
}
