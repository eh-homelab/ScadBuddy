import { CameraIcon, ChevronDownIcon, SmartphoneIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { photoOfRead, type Device, type DeviceMethod } from '../../api/devices'
import { DeviceCall, type CallEnd } from '../devices/DeviceCall'
import { usePhones } from '../devices/phoneReads'
import { Spinner } from '../ui/spinner'
import { FilePick } from './FilePick'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/** The method a phone must announce to be offered here. */
const CAMERA_METHODS: readonly DeviceMethod[] = ['camera.capture']

type Call = { device: Device; attempt: number }
type Step = { kind: 'calling' } | { kind: 'reading' } | { kind: 'stopped' } | { kind: 'failed'; message: string }

/**
 * #8996 — "Take a photo": this device's camera, or a paired phone's (`camera.capture`). With no
 * phone core would call now (`usePhones`: `callable` and announcing the camera), or where core
 * serves no devices routes, it is the one-click camera picker. Otherwise it opens a menu of this
 * device's camera and each such phone. A phone's photo comes back as a device read, whose bytes
 * (`photoOfRead`) go to `onPick` as a picked photo does. Closing the dialog cancels the call
 * (`DeviceCall`) and drops a photo still on its way.
 */
export function TakePhoto({ onPick }: { onPick: (files: File[]) => void }) {
  const phones = usePhones(CAMERA_METHODS)
  const input = useRef<HTMLInputElement>(null)
  const [call, setCall] = useState<Call | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'calling' })
  /** The open call's attempt, so an answer for a closed or older one is dropped. */
  const live = useRef<number | null>(null)
  const attempts = useRef(0)

  function start(device: Device) {
    attempts.current += 1
    live.current = attempts.current
    setStep({ kind: 'calling' })
    setCall({ device, attempt: attempts.current })
  }

  function close() {
    live.current = null
    setCall(null)
  }

  async function ended(attempt: number, end: CallEnd) {
    if (live.current !== attempt) return
    if (end.outcome !== 'done') return setStep({ kind: 'stopped' })
    const readId = end.result?.read_id
    if (!readId) return setStep({ kind: 'failed', message: 'The phone finished but sent no photo. Try again.' })
    setStep({ kind: 'reading' })
    try {
      const photo = await photoOfRead(readId)
      if (live.current !== attempt) return
      onPick([photo])
      close()
    } catch (cause) {
      if (live.current !== attempt) return
      const why = cause instanceof Error ? cause.message : String(cause)
      setStep({ kind: 'failed', message: `The phone took the photo, but ScadBuddy could not read it: ${why}` })
    }
  }

  const menu =
    phones.hidden || phones.usable.length === 0 ? (
      <FilePick label="Take a photo" icon={<CameraIcon aria-hidden="true" />} accept="image/*" capture onPick={onPick} />
    ) : (
      <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">
              <CameraIcon aria-hidden="true" />
              Take a photo
              <ChevronDownIcon aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => input.current?.click()}>
              <CameraIcon aria-hidden="true" />
              This device’s camera
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Paired phones</DropdownMenuLabel>
            {phones.usable.map((one) => (
              <DropdownMenuItem key={one.id} onSelect={() => start(one)}>
                <SmartphoneIcon aria-hidden="true" />
                {one.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <input
          ref={input}
          type="file"
          aria-label="Take a photo"
          accept="image/*"
          // A phone opens its camera rather than the photo library.
          capture="environment"
          hidden
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            event.target.value = ''
            onPick(files)
          }}
        />
      </>
    )

  // The dialog does not hang on the phone list: a phone that stops being callable while it
  // takes the photo (the camera pauses the app) leaves its call open.
  return (
    <>
      {menu}
      <Dialog open={call !== null} onOpenChange={(open) => !open && close()}>
        {call && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Take a photo with {call.device.name}</DialogTitle>
              <DialogDescription>The photo is added here once the phone sends it.</DialogDescription>
            </DialogHeader>
            {/* Hidden, not unmounted, while the photo is read: its "Finished." line would sit over
                the spinner below, and a remount would start a new call. */}
            <div hidden={step.kind === 'reading'}>
              <DeviceCall
                key={call.attempt}
                deviceId={call.device.id}
                method="camera.capture"
                onEnd={(end) => void ended(call.attempt, end)}
              />
            </div>
            {step.kind === 'reading' && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <Spinner /> Getting the photo from the phone…
              </p>
            )}
            {step.kind === 'failed' && (
              <p role="alert" className="text-destructive">
                {step.message}
              </p>
            )}
            {(step.kind === 'stopped' || step.kind === 'failed') && (
              <DialogFooter>
                <Button onClick={() => start(call.device)}>Try again</Button>
              </DialogFooter>
            )}
          </DialogContent>
        )}
      </Dialog>
    </>
  )
}
