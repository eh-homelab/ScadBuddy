import { useRef, useState } from 'react'
import { Rotate3DIcon, VideoOffIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useOnScreen } from '../../lib/useOnScreen'
import { Hint } from '../Hint'
import { CameraStream, canShowCamera } from '../printers/PrinterCamera'
import { JobPicture } from './JobPicture'
import { MeshPreview } from './MeshPreview'
import type { NowCard } from './nowCards'

export type JobView = 'model' | 'camera'

export const JOB_VIEW_KEY = 'scadbuddy.prints.jobView'

/** The view a printing row starts on: the last one chosen, else Model. */
export function readStoredJobView(): JobView {
  try {
    return window.localStorage.getItem(JOB_VIEW_KEY) === 'camera' ? 'camera' : 'model'
  } catch {
    return 'model'
  }
}

export function storeJobView(view: JobView): void {
  try {
    window.localStorage.setItem(JOB_VIEW_KEY, view)
  } catch {
    // Storage refused: the choice holds for this row only.
  }
}

/** A list row's media column, wide enough for the Camera | Model switch under it. */
export const MEDIA_COLUMN = 'w-36 shrink-0 sm:w-44'

const VIEWS: Array<{ value: JobView; label: string }> = [
  { value: 'camera', label: 'Camera' },
  { value: 'model', label: 'Model' },
]

interface Props {
  /** The printer the job runs on, as the printers read gave it. */
  card: NowCard
  /** The plate's render (`JobPicture`). */
  picture: string | null | undefined
  /** The print's 3D preview (`PrintSummary.preview_glb_url`), when it has one. */
  previewGlbUrl?: string | null
  /** The job's name. */
  label: string
  /** The print's output and template (#10119): the 3D view frames and colours the mesh by them. */
  outputId?: string | null
  slug?: string | null
  /** Opens the print's photos and videos (#10119), as a finished row's picture does. */
  onOpen?: () => void
}

/**
 * #9561 — a printing job's media: its model (the plate's render, and the 3D view when the
 * print has a preview) or its printer's camera. The row starts on the view chosen last;
 * a switch changes this row and the stored choice, not the other rows already shown.
 * Camera is offered only where {@link canShowCamera} allows it, so a native printer shows
 * ScadBuddy's live camera or none. The stream plays only while the row is on screen, and
 * a row whose camera stops being available shows its model.
 */
export function JobMedia({ card, picture, previewGlbUrl = null, label, outputId = null, slug = null, onOpen }: Props) {
  const [chosen, setChosen] = useState<JobView>(readStoredJobView)
  const [meshOpen, setMeshOpen] = useState(false)
  const frame = useRef<HTMLDivElement>(null)
  const onScreen = useOnScreen(frame)
  const camera = canShowCamera(card)
  const view: JobView = camera ? chosen : 'model'

  return (
    // Above the row's stretched link, which covers the whole card.
    <div className="relative z-10 flex flex-col gap-1.5">
      <div
        ref={frame}
        data-view={view}
        className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-lg bg-muted"
      >
        {view === 'camera' ? (
          onScreen ? (
            <div className="w-full">
              <CameraStream printer={card.printer} />
            </div>
          ) : (
            <p className="flex flex-col items-center gap-1 p-2 text-center text-[11px] text-muted-foreground" role="status">
              <VideoOffIcon aria-hidden="true" className="size-4" />
              Camera paused off screen
            </p>
          )
        ) : onOpen ? (
          <Button
            variant="ghost"
            aria-label={`Open media of ${label}`}
            onClick={onOpen}
            className="size-full cursor-zoom-in rounded-lg p-0 hover:bg-muted active:not-aria-[haspopup]:translate-y-0"
          >
            <JobPicture src={picture} className="size-full rounded-lg border-0" />
          </Button>
        ) : (
          <JobPicture src={picture} className="size-full rounded-lg border-0" />
        )}
        {view === 'model' && previewGlbUrl && (
          <Hint content="3D view">
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={`Open the 3D view of ${label}`}
              onClick={() => setMeshOpen(true)}
              className="absolute right-1.5 bottom-1.5 bg-background/85 shadow-xs backdrop-blur-sm"
            >
              <Rotate3DIcon aria-hidden="true" />
            </Button>
          </Hint>
        )}
      </div>
      {camera && (
        <ToggleGroup
          type="single"
          aria-label={`Show for ${label}`}
          variant="outline"
          size="sm"
          spacing={0}
          value={view}
          // Radix answers '' for a click on the pressed one: one stays pressed.
          onValueChange={(next) => {
            if (!next) return
            setChosen(next as JobView)
            storeJobView(next as JobView)
          }}
          className="w-full"
        >
          {VIEWS.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value} className="flex-1 px-2 text-[11px]">
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )}
      {previewGlbUrl && (
        <Dialog open={meshOpen} onOpenChange={setMeshOpen}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>3D view</DialogTitle>
              <DialogDescription>{label}</DialogDescription>
            </DialogHeader>
            {meshOpen && <MeshPreview url={previewGlbUrl} outputId={outputId} slug={slug} label={label} />}
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}
