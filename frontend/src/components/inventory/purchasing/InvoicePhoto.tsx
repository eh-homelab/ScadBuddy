import { MinusIcon, PlusIcon, ScanIcon } from 'lucide-react'
import { useCallback, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { useZoomPan } from '../../../lib/useZoomPan'
import { MAX_SCALE } from '../../../lib/zoomView'

/**
 * #6889 — an invoice photo that zooms and pans: the wheel, the buttons, a double-click, a drag,
 * and on touch a pinch and a one-finger pan ({@link useZoomPan}).
 */
export function InvoicePhoto({ src, alt }: { src: string; alt: string }) {
  const viewport = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const ratio = useCallback(() => {
    const img = image.current
    return img?.naturalWidth && img.naturalHeight ? img.naturalWidth / img.naturalHeight : null
  }, [])
  const { view, zoomed, zoomIn, zoomOut, reset, refit, handlers, transform } = useZoomPan(viewport, { ratio })

  return (
    <div className="relative flex w-full">
      <div
        ref={viewport}
        data-testid="invoice-photo-viewport"
        className={`relative h-[75vh] min-h-72 w-full touch-none select-none overflow-hidden lg:min-h-[32rem] ${zoomed ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
        {...handlers}
      >
        <img
          ref={image}
          src={src}
          alt={alt}
          draggable={false}
          onLoad={refit}
          className="pointer-events-none size-full object-contain will-change-transform motion-safe:transition-transform motion-safe:duration-75"
          style={{ transform }}
        />
      </div>
      <div
        role="group"
        aria-label="Zoom"
        className="absolute right-2 bottom-2 flex items-center gap-0.5 rounded-md border bg-background/90 p-0.5 shadow-sm backdrop-blur"
      >
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Zoom out" disabled={!zoomed} onClick={zoomOut}>
          <MinusIcon aria-hidden />
        </Button>
        <output aria-live="polite" aria-label="Zoom level" className="w-11 text-center text-[12px] tabular-nums text-muted-foreground">
          {Math.round(view.scale * 100)}%
        </output>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Zoom in"
          disabled={view.scale >= MAX_SCALE}
          onClick={zoomIn}
        >
          <PlusIcon aria-hidden />
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Fit to view" disabled={!zoomed} onClick={reset}>
          <ScanIcon aria-hidden />
        </Button>
      </div>
    </div>
  )
}
