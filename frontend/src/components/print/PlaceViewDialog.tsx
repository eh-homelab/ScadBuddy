import { useState } from 'react'
import type { SceneBox } from '../../lib/meshPlace'
import { sceneBackground } from '../../lib/sceneBackground'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { PlateScene } from './PlateScene'

/** One place to mark: its box on the preview mesh and the words the findings list uses for it. */
export interface MarkedPlace {
  box: SceneBox
  text: string
}

type Props = {
  onClose: () => void
  /** The plate's preview mesh, in the frame the boxes are in. */
  url: string
  /** The finding's title. */
  title: string
  plate: number
  places: MarkedPlace[]
  /** The place shown first, from 0. */
  start: number
}

const NO_COLOURS = new Map<string, string>()
const ignoreHeight = () => undefined

/**
 * #10230 — a finding's places on the plate's model: each place an amber box drawn through
 * the model, the shown one filled and pinned by a line up past the model's top. Mounted
 * only while open, so each opening starts on the place it was opened from.
 */
export function PlaceViewDialog({ onClose, url, title, plate, places, start }: Props) {
  const [shown, setShown] = useState(start)
  const place = places[shown]
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-[1200px]"
      >
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {`Plate ${plate}. The amber box marks the place, drawn through the model so a place under it shows too.`}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-3">
            <Card className="h-[min(60dvh,560px)] min-h-[240px] gap-0 py-0">
              <PlateScene
                url={url}
                colors={NO_COLOURS}
                cutAt={null}
                onHeight={ignoreHeight}
                background={sceneBackground()}
                marks={{ boxes: places.map((row) => row.box), active: shown }}
              />
            </Card>
            {place && (
              <p data-testid="place-view-text" className="text-[12.5px] text-foreground">
                {places.length > 1 && (
                  <span className="sb-num text-muted-foreground">{`Place ${shown + 1} of ${places.length}: `}</span>
                )}
                <span className="sb-num">{place.text}</span>
              </p>
            )}
          </div>
        </div>
        <DialogFooter className="m-0 shrink-0 flex-row flex-wrap items-center justify-end gap-2 px-5 py-3">
          {places.length > 1 && (
            <>
              <Button type="button" variant="ghost" disabled={shown === 0} onClick={() => setShown(shown - 1)}>
                Previous place
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={shown === places.length - 1}
                onClick={() => setShown(shown + 1)}
              >
                Next place
              </Button>
            </>
          )}
          <Button type="button" variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
