import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Redo2Icon, Undo2Icon } from 'lucide-react'
import { plateDocumentsUnserved, readPlateDocument, type PlateDocument, type PlateSource } from '../../api/plateDocument'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { edits, type Capabilities } from './capabilities'
import { ObjectActions } from './ObjectActions'
import { ObjectList } from './ObjectList'
import { afterOps, plateObjects, withFilaments } from './plateModel'
import { usePendingOps } from './usePendingOps'
import { usePlateActions } from './usePlateActions'
import { useSelection } from './useSelection'

const PlateViewport = lazy(async () => ({ default: (await import('./PlateViewport')).PlateViewport }))

type Read = { state: 'reading' } | { state: 'read'; doc: PlateDocument } | { state: 'unserved' }

function sourceKey(source: PlateSource): string {
  return 'output_id' in source ? `output:${source.output_id}` : `library:${source.library_file_id}`
}

/** Where the file's plate `index` is among the document's plates, or -1 when the document leaves it out. */
function placeOf(plates: readonly { index?: number | null }[], index: number): number {
  if (plates.some((p) => p.index != null)) return plates.findIndex((p) => p.index === index)
  return index >= 1 && index <= plates.length ? index - 1 : -1
}

/**
 * #6277 — one plate viewer and editor for every host (spec
 * `docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md` §4). It reads the source's
 * plate document (Go core's area `plate-documents`) and draws the plate with its object list;
 * the two share one selection (§4.2). The host turns capabilities on (§4.1); the editor draws
 * only their controls. Where core does not serve the area, or the document cannot be read,
 * the host's `fallback` shows instead.
 */
export function PlateEditor({
  source,
  capabilities,
  plate: filePlate,
  fallback,
  background,
  viewportClassName = 'h-[300px]',
  filaments,
}: {
  source: PlateSource
  capabilities: Capabilities
  /**
   * The plate shown first, by its index in the file (#10796), as the library numbers the file's
   * plates; the document's first plate when left out. A plate the document does not hold (one
   * with no object) shows the host's `fallback`. When no plate of the document carries an index
   * (a 3MF that numbers no plates), the plate at that place shows (#10842).
   */
  plate?: number
  fallback: ReactNode
  /** The colour to draw each slot in, slot 1 first, over the document's own; `null` keeps the document's. */
  filaments?: readonly (string | null)[]
  background: string
  viewportClassName?: string
}) {
  const key = sourceKey(source)
  const [read, setRead] = useState<{ key: string; read: Read }>(() => ({
    key,
    read: plateDocumentsUnserved() ? { state: 'unserved' } : { state: 'reading' },
  }))
  useEffect(() => {
    const abort = new AbortController()
    readPlateDocument(source, abort.signal).then(
      (doc) => setRead({ key, read: doc ? { state: 'read', doc } : { state: 'unserved' } }),
      () => !abort.signal.aborted && setRead({ key, read: { state: 'unserved' } }),
    )
    return () => abort.abort()
    // `key` names the source; the object itself may be a new literal on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const current: Read =
    read.key === key ? read.read : plateDocumentsUnserved() ? { state: 'unserved' } : { state: 'reading' }

  if (current.state === 'reading') return <Skeleton className={cn('w-full', viewportClassName)} data-testid="plate-editor-reading" />
  if (current.state === 'unserved') return <>{fallback}</>
  const firstPlate = filePlate === undefined ? 0 : placeOf(current.doc.plates, filePlate)
  if (firstPlate < 0) return <>{fallback}</>
  return (
    <Editor
      key={key}
      doc={current.doc}
      capabilities={capabilities}
      firstPlate={firstPlate}
      background={background}
      viewportClassName={viewportClassName}
      filaments={filaments}
    />
  )
}

function Editor({
  doc: read,
  capabilities,
  firstPlate,
  background,
  viewportClassName,
  filaments,
}: {
  doc: PlateDocument
  capabilities: Capabilities
  firstPlate: number
  background: string
  viewportClassName: string
  filaments: readonly (string | null)[] | undefined
}) {
  const coloured = useMemo(() => withFilaments(read, filaments), [read, filaments])
  // The plate the person chose, while the host still names the plate it named then.
  const [chosen, setChosen] = useState({ first: firstPlate, plate: firstPlate })
  const selection = useSelection(capabilities)
  if (chosen.first !== firstPlate) {
    // The host named another plate: show it, with nothing of the last one selected.
    setChosen({ first: firstPlate, plate: firstPlate })
    selection.clear()
  }
  const plate = chosen.first === firstPlate ? chosen.plate : firstPlate
  const pending = usePendingOps()
  // What the unsaved edits removed is neither shown nor acted on again (#10954).
  const { doc, resplit, made } = useMemo(() => afterOps(coloured, pending.ops), [coloured, pending.ops])
  const objects = useMemo(() => plateObjects(doc, plate), [doc, plate])
  const { actions, dialog } = usePlateActions({
    doc,
    objects,
    resplit,
    made,
    selection,
    slots: read.filaments.length,
    capabilities,
    push: pending.push,
  })
  const showPlate = (at: number) => {
    setChosen({ first: firstPlate, plate: at })
    selection.clear()
  }

  return (
    <div className="@container space-y-2" data-testid="plate-editor">
      {(doc.plates.length > 1 || edits(capabilities)) && (
        <div className="flex flex-wrap items-center gap-1" role="toolbar" aria-label="Plate">
          {doc.plates.length > 1 &&
            doc.plates.map((p, at) => (
              <Button
                key={p.id}
                type="button"
                size="xs"
                variant={at === plate ? 'secondary' : 'ghost'}
                aria-pressed={at === plate}
                onClick={() => showPlate(at)}
              >
                {p.name ?? `Plate ${p.index ?? at + 1}`}
              </Button>
            ))}
          {edits(capabilities) && (
            <span className="ml-auto flex items-center gap-1">
              <ObjectActions actions={actions} />
              {actions.length > 0 && <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />}
              <Button type="button" size="icon-xs" variant="ghost" aria-label="Undo" disabled={!pending.canUndo} onClick={pending.undo}>
                <Undo2Icon />
              </Button>
              <Button type="button" size="icon-xs" variant="ghost" aria-label="Redo" disabled={!pending.canRedo} onClick={pending.redo}>
                <Redo2Icon />
              </Button>
            </span>
          )}
        </div>
      )}
      <div className="grid gap-2 @xl:grid-cols-[minmax(0,1fr)_15rem]">
        <div className={cn('overflow-hidden rounded-lg border', viewportClassName)}>
          <Suspense fallback={<Skeleton className="size-full" />}>
            <PlateViewport
              doc={doc}
              objects={objects}
              selected={selection.selected}
              mode={selection.mode}
              onPick={selection.click}
              onBox={selection.box}
              onMiss={selection.clear}
              background={background}
            />
          </Suspense>
        </div>
        <div className="max-h-64 overflow-y-auto @xl:max-h-none">
          <ObjectList doc={doc} objects={objects} selection={selection} actions={actions} />
        </div>
      </div>
      {dialog}
    </div>
  )
}
