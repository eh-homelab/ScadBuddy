import { useState } from 'react'
import { ApiError, api } from '../../api/client'
import type { AwaitedSpool, LanRunControl } from '../../api/types'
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
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

type Sent = 'stop' | 'clear' | 'supports'

/**
 * #8683 — where an awaited spool is now and where it must go, as the run's reason says it
 * (`printers/progress.py` `awaited_text`): only a tray on the nozzle's side can feed it
 * on a dual-nozzle printer without the Filament Track Switch (`side`).
 */
function awaitedWhere(spool: AwaitedSpool): string | null {
  const now = spool.loaded_in ? `in ${spool.loaded_in}` : spool.storage_location ? `stored in ${spool.storage_location}` : null
  const into = spool.side ? `load it into the ${spool.side === 'L' ? 'left' : 'right'} AMS` : null
  return [now, into].filter(Boolean).join('; ') || null
}

/**
 * #4942, #4939 — the one control surface of a native run's prints still to start: the
 * printer has no queue, so ScadBuddy starts each once the printer has ended the one
 * before. "Stop the rest" stops the ones not started (the print on the printer carries
 * on); while the run waits for a cleared plate (`lan_require_plate_clear`, or a run
 * queued on a busy printer, #6871), "Plate is clear" starts the next. A queued run says
 * whether it waits for a running print (`queued_for_print`) or only for an ended print's
 * plate. The print dialog's panel and the Printers page's selected printer show it.
 *
 * #8683 — a run whose plan forces the colour match waits, before a print, until a tray of
 * the printer holds each spool it chose (`awaiting_spools`): it names each and where it is
 * now, and starts on its own once they are loaded. Stop still stops it.
 *
 * #9155 — once the plate is said clear the run records it (`clear_said`), so a refresh
 * before the next print starts says it starts and offers no second clear.
 *
 * #8842 — while the printer's trays cannot be read (`waiting_for_trays`), no spool is
 * known to be missing: it says the trays are read again, as the run's reason does.
 *
 * #10167 — a run whose slice said an object needs supports sent nothing to the printer
 * (`awaiting_supports`): "Print without supports" lets it go on as it is.
 *
 * #11246 — once said, the wait ends at the next read, but the first print has not started:
 * the strip says it starts until `waiting` moves, unless the run then waits for something else.
 */
export function LanRunControls({
  control,
  printerName,
  className,
}: {
  control: LanRunControl
  printerName: string | null
  className?: string
}) {
  const printer = printerName ?? 'the printer'
  // Keyed by the state it was sent for, so the next wait offers its buttons again.
  const state = `${control.run_id}:${control.waiting}:${control.awaiting_clear}:${control.awaiting_supports ?? false}`
  // The supports answer's line is keyed without the wait it ended (#11246).
  const start = `${control.run_id}:${control.waiting}`
  const [sent, setSent] = useState<{ state: string; start: string; what: Sent } | null>(null)
  const [busy, setBusy] = useState<Sent | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const done = sent?.state === state ? sent.what : null

  async function send(what: Sent) {
    setBusy(what)
    setError(null)
    try {
      if (what === 'stop') await api.stopPrintRun(control.run_id)
      else if (what === 'supports') await api.confirmPrintWithoutSupports(control.run_id)
      else await api.confirmPlateClear(control.run_id)
      setSent({ state, start, what })
      setConfirming(false)
    } catch (err) {
      setError(err instanceof ApiError ? err.detail : err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const waiting = control.waiting === 1 ? '1 print' : `${control.waiting} prints`
  const spools = control.awaiting_spools ?? []
  const starting =
    done === 'supports' ||
    (sent?.what === 'supports' &&
      sent.start === start &&
      !control.awaiting_supports &&
      !control.queued &&
      !control.awaiting_clear &&
      !control.waiting_for_trays &&
      spools.length === 0)
  return (
    <div data-testid="lan-run-controls" className={cn('space-y-1.5 text-[12.5px] text-muted-foreground', className)}>
      {spools.length > 0 ? (
        <div data-testid="lan-run-awaiting-spools" className="space-y-1">
          <p>{`Waiting for ${spools.length === 1 ? 'this spool' : 'these spools'} to be loaded into ${printer}. ${waiting} still to start; the next starts once ${spools.length === 1 ? 'it is' : 'they are'} loaded.`}</p>
          <ul className="space-y-0.5 border-l-2 border-warn/60 pl-2.5">
            {spools.map((spool) => {
              const where = awaitedWhere(spool)
              return (
                <li key={spool.slot_id} className="text-foreground">
                  <span className="font-medium">{spool.label}</span>
                  {where && <span className="text-muted-foreground">{`, ${where}`}</span>}
                </li>
              )
            })}
          </ul>
        </div>
      ) : (
      <p>
        {control.awaiting_supports
          ? `Nothing was sent to ${printer}: the slicer warned that this print needs supports, and supports are off. Print it without them, or stop it and print again with supports on. ${waiting} still to start.`
          : control.clear_said
          ? `The plate of ${printer} was said clear. ${waiting} still to start.`
          : control.waiting_for_trays
          ? `Waiting to read the trays of ${printer}: ScadBuddy reads them again shortly. ${waiting} still to start.`
          : control.awaiting_clear
          ? `The printer has finished. Clear the plate of ${printer}, then start the next print. ${waiting} still to start.`
          : control.queued && control.queued_for_print
            ? `Queued until ${printer} has finished the print it is running. ${waiting} still to start.`
            : control.queued && control.printer_idle
              ? `Queued until the plate of ${printer} is said clear. It reads idle, but its plate may still hold the print before: clear it if so. ${waiting} still to start.`
              : control.queued
                ? `Queued until the plate of ${printer} is clear: it holds a print that has ended. ${waiting} still to start.`
                : `${waiting} still to start, each once the printer has finished the one before.`}
      </p>
      )}
      <div className="flex flex-wrap gap-2">
        {control.awaiting_supports && (
          <Button size="sm" disabled={busy !== null || done !== null} onClick={() => void send('supports')}>
            {busy === 'supports' && <Spinner />}
            Print without supports
          </Button>
        )}
        {control.awaiting_clear && (
          <Button size="sm" disabled={busy !== null || done !== null} onClick={() => void send('clear')}>
            {busy === 'clear' && <Spinner />}
            Plate is clear — start the next print
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy !== null || done !== null} onClick={() => setConfirming(true)}>
          Stop the rest
        </Button>
      </div>
      {done === 'stop' && <p>Stopping the prints still to start…</p>}
      {(done === 'clear' || control.clear_said) && <p>Starting the next print…</p>}
      {starting && <p>{`Reading ${printer}, then starting the print…`}</p>}
      {error && !confirming && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <AlertDialog
        open={confirming}
        onOpenChange={(next) => {
          if (busy) return
          if (!next) setError(null)
          setConfirming(next)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Stop the ${waiting} still to start?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`The print on ${printer} now carries on: stop it on the printer if you need to. A print being started as you stop still starts. The rest are not started.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Keep them</AlertDialogCancel>
            <Button variant="destructive" disabled={busy !== null} onClick={() => void send('stop')}>
              {busy === 'stop' && <Spinner />}
              Stop them
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
