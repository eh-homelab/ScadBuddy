import { RotateCwIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../../api/client'
import type { UnknownSpoolTray } from '../../api/unknownTrays'
import { useAsync } from '../../lib/useAsync'
import { Said, stopped, usePrinterCommand } from '../settings/usePrinterCommand'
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

/**
 * #8758 — "Read the tag again" for an unknown tray whose tag the AMS has not read (`tag_read`
 * false: no tag, or a tag with no material yet, #8818):
 * the AMS slot refresh that the Printers page's slot actions send (`components/printers/SlotActions.tsx`),
 * with the same rules.
 * It shows only where the printer's AMS view is read over ScadBuddy's LAN link and the slot has an
 * RFID reader (`refreshable`). It is off while the printer is out of touch, prints, or the AMS is
 * busy, and while an extruder is loaded (the route refuses a tag read then). It asks first, as
 * the slot actions do. After it, the AMS reads the tag; when a Bambu tag is read, capture names the
 * spool on the next report, and the tray leaves the list. A tray with a tag asks for no AMS view.
 * While the dialog is open, the view is read again every 10 s and when the tab shows again, so
 * the line follows a loaded hotend or a print.
 */
export function ReadTagAgain({ tray }: { tray: UnknownSpoolTray }) {
  return tray.tag_read ? null : <ReadTagLine tray={tray} />
}

const REREAD_MS = 10_000

function ReadTagLine({ tray }: { tray: UnknownSpoolTray }) {
  const ams = useAsync(() => api.printerAms(tray.printer_id), [tray.printer_id])
  const again = useRef(ams.refresh)
  useEffect(() => {
    again.current = ams.refresh
  })
  useEffect(() => {
    const read = () => again.current()
    // A hidden tab reads nothing; `shown` catches up when the tab shows again.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') read()
    }, REREAD_MS)
    const shown = () => {
      if (document.visibilityState === 'visible') read()
    }
    document.addEventListener('visibilitychange', shown)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', shown)
    }
  }, [])
  const commands = usePrinterCommand(tray.printer_id)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string; warn: boolean } | null>(null)
  const view = ams.data
  const slot = view?.units.find((u) => u.ams_id === tray.ams_id)?.slots.find((s) => s.tray_id === tray.tray_id)
  if (!view || !slot?.refreshable) return null

  const anyLoaded = (view.tray_now != null && view.tray_now !== 255) || view.units.some((u) => u.slots.some((s) => s.loaded))
  const locked = busy || !view.connected || view.printing || view.ams_busy || anyLoaded
  const why = !view.connected
    ? `ScadBuddy has not heard from ${view.name} lately.`
    : view.printing
      ? `${view.name} is printing.`
      : view.ams_busy
        ? 'The AMS is busy.'
        : anyLoaded
          ? 'Unload the hotend to read a tag again.'
          : null

  async function send() {
    setBusy(true)
    setMessage(null)
    try {
      const sent = await commands.send(`${tray.ams_id}/${tray.tray_id}`, 'refresh', null, (options) =>
        api.slotCommand(tray.printer_id, tray.ams_id, tray.tray_id, 'refresh', {
          ...options,
          onWaiting: () => setMessage({ text: 'Sent to the printer. Waiting for it to answer.', warn: false }),
        }),
      )
      setMessage(
        sent.message !== 'sent'
          ? { text: `Read the tag again: sent to ${tray.slot}; the printer did not confirm it. Look at the slot before you send it again.`, warn: true }
          : { text: `The AMS reads the tag in ${tray.slot} now. When it reads a Bambu tag, ScadBuddy names the spool on the next report, and this tray leaves the list.`, warn: false },
      )
      ams.refresh()
    } catch (cause) {
      if (stopped(cause)) return setMessage(null)
      setMessage({ text: cause instanceof ApiError ? cause.detail : `Could not read the tag of ${tray.slot}.`, warn: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
        <span className="text-muted-foreground">The AMS read no tag in this tray.</span>
        <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setAsking(true)}>
          <RotateCwIcon aria-hidden="true" /> Read the tag again
        </Button>
        {why && <span className="text-muted-foreground">{why}</span>}
      </div>
      <Said message={message} />
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Read the tag again {tray.slot} on {tray.printer_name}?
            </AlertDialogTitle>
            <AlertDialogDescription>This makes the AMS read the spool’s RFID tag again. ScadBuddy sends it to the printer now, and the printer may move.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setAsking(false)
                void send()
              }}
            >
              Read the tag
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
