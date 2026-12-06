import { useId, useRef, useState } from 'react'
import { problemCode, pullPreset, type PresetDetail, type PresetEdited, type PresetPull } from '../../api/filamentPresets'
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
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'
import { CommitMessageField, Failure, Value } from './PresetForms'
import { forkFailure, messageOf, messageProblem, type WriteFailure } from './presetWrites'

type Side = 'mine' | 'base'

/** One side of a conflict: its title is the radio's name, its value the radio's description. */
function Choice({ side, title, value, chosen, disabled }: { side: Side; title: string; value: unknown; chosen: boolean; disabled: boolean }) {
  const id = useId()
  return (
    <label
      htmlFor={`${id}-radio`}
      className={cn(
        'flex min-w-0 cursor-pointer flex-col gap-1 rounded-md border p-2 text-[13px] transition-colors',
        chosen ? 'border-primary bg-primary/5' : 'hover:bg-muted/40',
        disabled && 'cursor-not-allowed opacity-70',
      )}
    >
      <span className="flex items-center gap-2">
        <RadioGroupItem value={side} id={`${id}-radio`} disabled={disabled} aria-labelledby={`${id}-title`} aria-describedby={`${id}-value`} />
        <span id={`${id}-title`} className="font-medium">
          {title}
        </span>
      </span>
      <span id={`${id}-value`} className="pl-6 font-mono text-[12px]">
        <Value value={value} />
      </span>
    </label>
  )
}

/**
 * The pull of a fork's base: one choice for each conflict (a key the fork sets that the base
 * changed), kept by default, and an optional commit message. The preset is fixed when the
 * dialog opens, and one key serves the dialog's life; after a 503 the choices and the message
 * lock, so a retry is the same write and runs once.
 */
export function PullDialog({
  preset,
  onPulled,
  onMoved,
  onPending,
  onClose,
  onOff,
}: {
  preset: PresetDetail
  onPulled: (pulled: PresetEdited) => void
  /** 409 `version_moved` or `base_moved`: the page reads the preset again and focuses its notice. */
  onMoved: (failure: WriteFailure) => void
  /** 503 `preset_write_pending`: the pull may still run, so the page reads the preset again. */
  onPending: () => void
  onClose: () => void
  onOff: () => void
}) {
  const [key] = useState(() => crypto.randomUUID())
  const [opened] = useState(preset)
  const [taken, setTaken] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState('')
  const [frozen, setFrozen] = useState<PresetPull | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<WriteFailure | null>(null)
  // A pull that landed or moved closes the dialog and the page focuses its notice: the close leaves the focus alone.
  const pulled = useRef(false)
  const locked = busy || frozen !== null
  const base = opened.base!
  const conflicts = opened.conflicts ?? []
  const afterOf = (field: string) => opened.changes?.find((change) => change.key === field)?.after

  const choose = (field: string, side: Side) =>
    setTaken((was) => {
      const next = new Set(was)
      if (side === 'base') next.add(field)
      else next.delete(field)
      return next
    })

  const pull = async () => {
    const typed = messageOf(message)
    const body: PresetPull = frozen ?? {
      expected_version: opened.version,
      base_version: base.version,
      ...(taken.size > 0 ? { take_base: [...taken].sort() } : {}),
      ...(typed === undefined ? {} : { message: typed }),
    }
    setBusy(true)
    setFailure(null)
    try {
      const done = await pullPreset(opened.id, body, key)
      pulled.current = true
      onPulled(done)
    } catch (cause) {
      const next = forkFailure(cause)
      if (next.off) onOff()
      else if (next.moved || problemCode(cause) === 'base_moved') {
        pulled.current = true
        onMoved(next)
      } else {
        setFailure(next)
        if (next.pending) {
          setFrozen(body)
          onPending()
        }
      }
      setBusy(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (pulled.current) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{`Pull ${base.ref} v${base.version}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {`The changes of ${base.name} since v${opened.base_version} come in as a new version after v${opened.version}.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {opened.conflicts === null ? (
          <p className="text-[13px] text-muted-foreground">The changes of the base could not be read. Each key you set keeps your value.</p>
        ) : conflicts.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">None of the changed keys is one you set. Every change comes in.</p>
        ) : (
          <div className="flex max-h-[45vh] flex-col gap-3 overflow-y-auto">
            <p className="text-[13px] text-muted-foreground">You set these keys, and the base changed them. Choose the value to keep.</p>
            {conflicts.map((field) => {
              const side: Side = taken.has(field) ? 'base' : 'mine'
              return (
                <div key={field} className="flex flex-col gap-1.5">
                  <span aria-hidden="true" className="font-mono text-[13px] break-all">
                    {field}
                  </span>
                  <RadioGroup value={side} onValueChange={(next) => choose(field, next as Side)} aria-label={field} disabled={locked} className="grid gap-2 sm:grid-cols-2">
                    <Choice side="mine" title="Keep mine" value={opened.document?.[field]} chosen={side === 'mine'} disabled={locked} />
                    <Choice side="base" title="Take the base's" value={afterOf(field)} chosen={side === 'base'} disabled={locked} />
                  </RadioGroup>
                </div>
              )
            })}
          </div>
        )}
        <CommitMessageField value={message} onChange={setMessage} disabled={locked} />
        {failure && <Failure failure={failure} />}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button type="button" disabled={busy || (frozen === null && messageProblem(message) !== null)} onClick={pull}>
            Pull
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
