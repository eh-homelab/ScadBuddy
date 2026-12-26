import { ArrowLeftIcon, KeyboardIcon, LoaderCircleIcon, MaximizeIcon, MinimizeIcon, MonitorOffIcon, PowerIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { USER_ONLY } from '../agent/dom'
import { DESKTOP_TEXT_MAX, closeDesktop, reasonOf, type DesktopQuality } from '../api/fleetDesktops'
import { DesktopKeys } from '../components/fleet/desktops/DesktopKeys'
import { DesktopStage } from '../components/fleet/desktops/DesktopStage'
import { pastedText, type Modifier } from '../components/fleet/desktops/input'
import { reasonText } from '../components/fleet/desktops/reasons'
import { useDesktop } from '../components/fleet/desktops/useDesktop'
import { useFullscreen } from '../lib/useFullscreen'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { PortalContainer } from '@/components/ui/portal-container'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Toggle } from '@/components/ui/toggle'
import { cn } from '@/lib/utils'

const QUALITIES: Record<DesktopQuality, string> = { sharp: 'Sharp', balanced: 'Balanced', light: 'Light' }

/**
 * #11899 — one open remote desktop at `/fleet/desktops/:id`: its picture and what the person does on it
 * (`DesktopStage`), a bar with its size, quality and full screen, and the keys a touch screen lacks
 * (`DesktopKeys`). Leaving the page leaves the desktop open; "Disconnect" ends it.
 */
export function FleetDesktopPage() {
  const { id = '' } = useParams()
  return <Desktop key={id} id={id} />
}

function Desktop({ id }: { id: string }) {
  const navigate = useNavigate()
  const name = (useLocation().state as { name?: string } | null)?.name ?? 'Remote desktop'
  const { now, size, refused, clearRefused, pictures, framed, send } = useDesktop(id)
  const [zoom, setZoom] = useState(1)
  const [held, setHeld] = useState<Modifier[]>([])
  const [keys, setKeys] = useState(() => window.matchMedia?.('(pointer: coarse)').matches ?? false)
  const [quality, setQuality] = useState<DesktopQuality>('balanced')
  const [note, setNote] = useState<string>()
  const [asking, setAsking] = useState<string>()
  const frame = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const typing = useRef<HTMLInputElement>(null)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const { mode, toggle } = useFullscreen(frame)
  const open = now.state === 'open'

  const type = (text: string) => {
    clearRefused()
    setAsking(undefined)
    // Ctrl or Cmd is still down as a paste starts, and would turn the text into shortcuts.
    if (send({ type: 'release' }, { type: 'text', text })) setNote(undefined)
    else setNote('Not connected, so nothing was typed.')
    stage.current?.focus({ preventScroll: true })
  }
  const paste = (raw: string) => {
    const text = pastedText(raw)
    if (text === '') setNote('There is no text to paste.')
    else if ([...text].length > DESKTOP_TEXT_MAX) setNote(`That is too long to paste here: ${DESKTOP_TEXT_MAX.toLocaleString('en-US')} characters at most.`)
    else if (text.includes('\n')) setAsking(text)
    else type(text)
  }
  const pasteFromClipboard = () => {
    const read = navigator.clipboard?.readText
    if (!read) return setNote('This browser does not let the page read the clipboard. Press and hold the typing box, then choose Paste.')
    navigator.clipboard.readText().then(paste, () => setNote('The browser did not allow that. Press and hold the typing box, then choose Paste.'))
  }

  const said = refused > 0 ? `Nothing was typed: the machine's keyboard has no key for ${refused === 1 ? 'one' : refused} of its characters.` : note
  return (
    <div ref={frame} data-testid="fleet-desktop-page" className="flex h-full min-h-0 flex-col bg-background">
      <PortalContainer value={mode ? portal : null}>
        <div role="toolbar" aria-label="Desktop" className="flex flex-wrap items-center gap-1.5 border-b px-2 py-1.5">
          <Button asChild variant="ghost" size="sm">
            <Link to="/fleet/desktops">
              <ArrowLeftIcon aria-hidden="true" />
              <span className="phone:sr-only">Remote desktops</span>
            </Link>
          </Button>
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{name}</h1>
          <Toggle variant="outline" size="sm" pressed={keys} onPressedChange={setKeys} aria-label="Keys">
            <KeyboardIcon aria-hidden="true" />
          </Toggle>
          <Button type="button" variant="outline" size="icon-sm" aria-label="Smaller" disabled={zoom <= 1} onClick={() => setZoom((was) => Math.max(1, was / 1.25))}>
            <ZoomOutIcon aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="icon-sm" aria-label="Larger" onClick={() => setZoom((was) => Math.min(6, was * 1.25))}>
            <ZoomInIcon aria-hidden="true" />
          </Button>
          <Select
            value={quality}
            onValueChange={(next) => {
              if (send({ type: 'quality', quality: next as DesktopQuality })) setQuality(next as DesktopQuality)
            }}
          >
            <SelectTrigger size="sm" aria-label="Picture quality" disabled={!open}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(QUALITIES).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" size="icon-sm" aria-label={mode ? 'Leave full screen' : 'Full screen'} onClick={toggle}>
            {mode ? <MinimizeIcon aria-hidden="true" /> : <MaximizeIcon aria-hidden="true" />}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              closeDesktop(id).then(
                () => navigate('/fleet/desktops'),
                (cause: unknown) => (reasonOf(cause) === 'unknown-desktop' ? navigate('/fleet/desktops') : setNote(reasonText(reasonOf(cause), 'It did not disconnect. Try again.'))),
              )
            }}
            {...USER_ONLY}
          >
            <PowerIcon aria-hidden="true" />
            <span className="phone:sr-only">Disconnect</span>
          </Button>
        </div>
        {now.state === 'ended' ? (
          <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <MonitorOffIcon aria-hidden="true" className="size-8 text-muted-foreground" />
            <p className="max-w-prose">{reasonText(now.reason, 'The desktop ended.')}</p>
            <Button asChild>
              <Link to="/fleet/desktops">Back to remote desktops</Link>
            </Button>
          </div>
        ) : (
          <div className="relative flex min-h-0 flex-1 flex-col" {...USER_ONLY}>
            <DesktopStage
              stage={stage}
              size={size}
              pictures={pictures}
              onFrame={framed}
              zoom={zoom}
              onZoom={setZoom}
              send={send}
              held={held}
              onHeld={setHeld}
              onPaste={paste}
            />
            {(!pictures[0]?.showing || (now.state === 'reconnecting' && now.said)) && (
              <div role="status" className="pointer-events-none absolute inset-x-0 top-3 mx-auto flex w-fit items-center gap-2 rounded-sb bg-background/90 px-3 py-1.5 text-sm">
                <LoaderCircleIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" />
                {now.state === 'reconnecting' && now.said ? 'Connecting again. If this goes on, reload the page.' : 'Waiting for the picture'}
              </div>
            )}
          </div>
        )}
        {asking !== undefined && (
          <AlertDialog open onOpenChange={(open) => !open && setAsking(undefined)}>
            <AlertDialogContent {...USER_ONLY}>
              <AlertDialogHeader>
                <AlertDialogTitle>Paste several lines?</AlertDialogTitle>
                <AlertDialogDescription>This has {asking.split('\n').length} lines. Each new line presses Enter.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => type(asking)}>Paste it</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
        {said && (
          <p role="status" className="flex items-center gap-2 border-t px-3 py-1.5 text-sm">
            <span className="flex-1">{said}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                setNote(undefined)
                clearRefused()
              }}
            >
              OK
            </Button>
          </p>
        )}
        {keys && now.state !== 'ended' && (
          <div className={cn('border-t px-2 py-1.5')} {...USER_ONLY}>
            <DesktopKeys held={held} onHeld={setHeld} send={send} onPaste={pasteFromClipboard} disabled={!open} typing={typing} />
          </div>
        )}
      </PortalContainer>
      <div ref={setPortal} />
    </div>
  )
}
