import { useId, useState } from 'react'
import { LockIcon, UserRoundCogIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { setMachineLogin, type MachineLogin, type MachineLogins } from '../../api/fleetMachineLogins'
import { formatFullTime, timeAgo } from '../../lib/format'
import { choiceProblem, limitNote, loginsInUse, loginText, otherUsers, whyNot } from './machineLogin'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

/**
 * #11537, #11538 — under a machine's name: the login it uses, whether a person locked it, a choice that
 * waits for its fleetd, and what stands in the way of its sessions (`machineLogin.ts`).
 */
export function MachineLoginStatus({ machine, logins }: { machine: MachineLogin; logins: MachineLogins }) {
  const inUse = loginsInUse(machine, logins.logins)
  const limit = limitNote(machine, logins.logins)
  const problem = choiceProblem(machine, logins.logins)
  const waiting = machine.choice?.pending ? machine.choice : null
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
      <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
        <span>
          {inUse.length === 0 ? (
            'Uses no login of the pool'
          ) : (
            <>
              Uses <span className="text-foreground">{inUse.map(loginText).join(', ')}</span>
            </>
          )}
        </span>
        {machine.locked && (
          <span className="inline-flex items-center gap-1 font-medium text-foreground" title={machine.locked_at ? `Locked ${formatFullTime(Date.parse(machine.locked_at))}` : undefined}>
            <LockIcon aria-hidden="true" className="size-3" />
            Locked
          </span>
        )}
      </p>
      {waiting && (
        <p role="status">
          Moving to {loginText(logins.logins.find((login) => login.id === waiting.credential_id))}: <span title={formatFullTime(Date.parse(waiting.chosen_at))}>asked {timeAgo(waiting.chosen_at)}</span>, waiting for fleetd
        </p>
      )}
      {problem && <p className="text-warn">{problem}</p>}
      {limit && <p className="text-warn">{limit}</p>}
    </div>
  )
}

/**
 * #11537, #11538 — "Login" on a machine: chooses which login of the pool it uses, and locks it to that
 * login. A login the machine cannot use now shows why and cannot be picked. The move and the lock are
 * saved together, and only what the person changed is sent.
 */
export function MachineLoginControl({ machine, logins, onChanged }: { machine: MachineLogin; logins: MachineLogins; onChanged: (machine: MachineLogin) => void }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState('')
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const held = [...new Set(machine.holds.map((hold) => hold.credential_id))]
  // What the machine is on, or on its way to. None when its config dirs differ.
  const standing = machine.choice?.pending ? machine.choice.credential_id : held.length === 1 ? held[0]! : ''
  const move = picked !== '' && picked !== standing
  const lock = locked !== machine.locked
  const sharedWith = picked ? otherUsers(picked, machine, logins.machines) : []
  const dirs = [...new Set(machine.holds.map((hold) => hold.config_dir))]

  const openDialog = () => {
    setPicked(standing)
    setLocked(machine.locked)
    setError(undefined)
    setOpen(true)
  }

  const save = () => {
    setBusy(true)
    setError(undefined)
    setMachineLogin(machine.machine_id, { ...(move ? { credential_id: picked } : {}), ...(lock ? { locked } : {}) })
      .then((saved) => {
        onChanged(saved)
        setOpen(false)
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Login on ${machine.hostname}`}
        onClick={openDialog}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        <UserRoundCogIcon aria-hidden="true" />
        Login
      </Button>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="sm:max-w-lg" {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>Login on {machine.hostname}</DialogTitle>
            <DialogDescription>
              The Claude login this machine&apos;s sessions use. They keep running when it changes.
              {dirs.length > 1 && ` It changes in every config folder here: ${dirs.join(', ')}.`}
            </DialogDescription>
          </DialogHeader>
          <form
            id={`${id}-form`}
            onSubmit={(event) => {
              event.preventDefault()
              save()
            }}
            className="flex min-w-0 flex-col gap-4"
          >
            {!machine.allowed && (
              <p role="note" className="text-sm text-warn">
                Only the person whose token registered this machine changes its login, unless “Anyone may choose any fleet machine&apos;s login” is on in Settings, Administration.
              </p>
            )}
            {logins.logins.length === 0 ? (
              <p className="text-sm text-muted-foreground">The fleet has no login yet. Add one in Settings, or turn on “Capture each machine&apos;s Claude login” there.</p>
            ) : (
              <RadioGroup value={picked} onValueChange={setPicked} disabled={busy || !machine.allowed} aria-label="Login" className="max-h-72 gap-1 overflow-y-auto">
                {logins.logins.map((login) => {
                  const here = held.includes(login.id)
                  const no = whyNot(login, machine, logins.machines)
                  const others = otherUsers(login.id, machine, logins.machines)
                  const notes = [here && 'In use here', no, !no && others.length > 0 && `Also used by ${others.join(', ')}`].filter(Boolean)
                  const item = `${id}-${login.id}`
                  return (
                    <div key={login.id} className="flex items-start gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
                      <RadioGroupItem id={item} value={login.id} disabled={no !== null && login.id !== standing} className="mt-0.5" />
                      <Label htmlFor={item} className={cn('grid min-w-0 gap-0.5 font-normal', no && 'text-muted-foreground')}>
                        <span className="break-words">{loginText(login)}</span>
                        {notes.length > 0 && <span className="text-xs text-muted-foreground">{notes.join('. ')}</span>}
                      </Label>
                    </div>
                  )
                })}
              </RadioGroup>
            )}
            {move && sharedWith.length > 0 && (
              <p className="text-xs text-muted-foreground">{sharedWith.join(' and ')} keeps this login too. The machines then share it, and its usage limit.</p>
            )}
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-lock`} className="gap-2">
                <Switch id={`${id}-lock`} checked={locked} onCheckedChange={setLocked} disabled={busy || !machine.allowed} aria-describedby={`${id}-lock-hint`} />
                Lock this machine to its login
              </Label>
              <p id={`${id}-lock-hint`} className="text-xs text-muted-foreground">
                {locked
                  ? 'Rotation leaves this machine alone. When its login reaches a usage limit, its sessions wait until the limit resets, or until you unlock it or choose another login.'
                  : 'When its login reaches a usage limit, the machine moves to the next login that is free.'}
              </p>
            </div>
          </form>
          {error && (
            <p role="alert" className="text-sm text-warn">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form={`${id}-form`} disabled={busy || !machine.allowed || (!move && !lock)} aria-busy={busy}>
              {busy && <Spinner />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
