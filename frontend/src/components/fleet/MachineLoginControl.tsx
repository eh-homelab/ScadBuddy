import { useId, useState } from 'react'
import { LockIcon, UserRoundCogIcon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { setMachineLogin, type MachineLogin, type MachineLogins, type PoolLogin } from '../../api/fleetMachineLogins'
import { formatFullTime, timeAgo } from '../../lib/format'
import { accountText, canPick, choiceProblem, headingText, isElsewhere, limitedPick, limitNote, lockSet, loginsInUse, loginText, otherUsers, sameSet, whyNot } from './machineLogin'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'

/**
 * #11537, #11538 — under a machine's name: the login it uses, whether a person locked it, and to which
 * logins (#11548), a choice that waits for its fleetd, and what stands in the way of its sessions (`machineLogin.ts`).
 */
export function MachineLoginStatus({ machine, logins }: { machine: MachineLogin; logins: MachineLogins }) {
  const inUse = loginsInUse(machine, logins.logins)
  const limit = limitNote(machine, logins.logins)
  const problem = choiceProblem(machine, logins.logins)
  const waiting = machine.choice?.pending ? machine.choice : null
  // In the pool's order, as the dialog lists them.
  const place = (id: string) => logins.logins.findIndex((login) => login.id === id)
  const lockTo = machine.lock_to.filter((id) => place(id) >= 0).sort((a, b) => place(a) - place(b))
  const nameOf = (id: string) => loginText(logins.logins.find((login) => login.id === id))
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
      <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
        <span>
          {inUse.length === 0 ? (
            'Uses no login of the pool'
          ) : (
            <>
              Uses{' '}
              {inUse.map((login, at) => {
                const account = login && accountText(login)
                return (
                  <span key={login?.id ?? 'removed'}>
                    {at > 0 && ', '}
                    <span className="text-foreground">{loginText(login)}</span>
                    {account && <span className="break-all"> ({account})</span>}
                  </span>
                )
              })}
            </>
          )}
        </span>
        {machine.locked && (
          <span className="inline-flex items-center gap-1 font-medium text-foreground" title={machine.locked_at ? `Locked ${formatFullTime(Date.parse(machine.locked_at))}` : undefined}>
            <LockIcon aria-hidden="true" className="size-3" />
            {lockTo.length === 0 ? 'Locked' : `Locked to ${lockTo.map(nameOf).join(', ')}`}
          </span>
        )}
      </p>
      {waiting && (
        <p role="status">
          Moving to {nameOf(waiting.credential_id)}: <span title={formatFullTime(Date.parse(waiting.chosen_at))}>asked {timeAgo(waiting.chosen_at)}</span>, waiting for fleetd
        </p>
      )}
      {problem && <p className="text-warn">{problem}</p>}
      {limit && <p className="text-warn">{limit}</p>}
    </div>
  )
}

/** A login in the dialog's lists: whose account it is (#11585), its name in the pool, and what stands in its way. */
function LoginLabel({ login, notes }: { login: PoolLogin; notes?: string }) {
  return (
    <>
      <span className="break-words">{headingText(login)}</span>
      {login.email && <span className="text-xs text-muted-foreground">{loginText(login)}</span>}
      {notes && <span className="text-xs text-muted-foreground">{notes}</span>}
    </>
  )
}

/**
 * #11537, #11538 — "Login" on a machine: chooses which login of the pool it uses, and locks it to that
 * login, or to a set of logins that it still rotates among (#11548). It leaves out the logins captured on
 * other machines, which this one can never use. A login that is disabled or unreadable shows why and
 * cannot be picked; one at its usage limit says so and can (#11623). Any of them may be in the set. The move and the lock are saved
 * together, and only what the person changed is sent.
 */
export function MachineLoginControl({ machine, logins, onChanged }: { machine: MachineLogin; logins: MachineLogins; onChanged: (machine: MachineLogin) => void }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [picked, setPicked] = useState('')
  const [locked, setLocked] = useState(false)
  // The logins of the set, as ticked. The login the machine is on is in every set, ticked or not.
  const [ticked, setTicked] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const held = [...new Set(machine.holds.map((hold) => hold.credential_id))]
  // What the machine is on, or on its way to. None when its config dirs differ.
  const standing = machine.choice?.pending ? machine.choice.credential_id : held.length === 1 ? held[0]! : ''
  const move = picked !== '' && picked !== standing
  const on = picked ? [picked] : held
  const known = (id: string) => logins.logins.some((login) => login.id === id)
  const set = locked ? lockSet(on, ticked.filter(known)).filter(known) : []
  const lock = locked !== machine.locked
  const reset = locked && !sameSet(set, machine.lock_to.filter(known))
  const sharedWith = picked ? otherUsers(picked, machine, logins.machines) : []
  // The logins this machine may ever use, and those of them it could still rotate to.
  const own = logins.logins.filter((login) => !isElsewhere(login, machine))
  const current = logins.logins.find((login) => login.id === picked)
  const limited = move ? limitedPick(current, locked, set) : null
  const elsewhere = logins.logins.length - own.length
  const others = own.filter((login) => !on.includes(login.id))
  const dirs = [...new Set(machine.holds.map((hold) => hold.config_dir))]

  const openDialog = () => {
    setPicked(standing)
    setLocked(machine.locked)
    setTicked(machine.lock_to)
    setError(undefined)
    setOpen(true)
  }

  const save = () => {
    setBusy(true)
    setError(undefined)
    setMachineLogin(machine.machine_id, { ...(move ? { credential_id: picked } : {}), ...(lock ? { locked } : {}), ...(reset ? { lock_to: set } : {}) })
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
                Only the person whose token registered this machine changes its login, unless “Let anyone choose any fleet machine&apos;s login” is on in Settings, Administration.
              </p>
            )}
            {own.length === 0 ? (
              <p className="text-sm text-muted-foreground">{elsewhere === 0 ? 'The fleet has no login yet.' : 'The fleet has no login that this machine can use yet.'} Add one in Settings, or turn on “Capture each machine&apos;s Claude login” there.</p>
            ) : (
              <Select value={picked} onValueChange={setPicked} disabled={busy || !machine.allowed}>
                <SelectTrigger aria-label="Login" className="w-full min-w-0">
                  <SelectValue placeholder="Choose a login">{current ? headingText(current) : picked && loginText(undefined)}</SelectValue>
                </SelectTrigger>
                <SelectContent position="popper" className="max-w-(--radix-select-trigger-width)">
                  {own.map((login) => {
                    const no = whyNot(login)
                    const users = otherUsers(login.id, machine, logins.machines)
                    const notes = [held.includes(login.id) && 'In use here', no, canPick(login) && users.length > 0 && `Also used by ${users.join(', ')}`].filter(Boolean)
                    return (
                      <SelectItem key={login.id} value={login.id} textValue={headingText(login)} disabled={!canPick(login) && login.id !== standing}>
                        <span className="grid min-w-0 gap-0.5 whitespace-normal">
                          <LoginLabel login={login} notes={notes.join('. ')} />
                        </span>
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            )}
            {elsewhere > 0 && (
              <p className="text-xs text-muted-foreground">
                {own.length === 0 ? (elsewhere === 1 ? 'Its one login was' : `Its ${elsewhere} logins were`) : elsewhere === 1 ? 'One more login was' : `${elsewhere} more logins were`} captured on other machines, and only those machines can use {elsewhere === 1 ? 'it' : 'them'}.
              </p>
            )}
            {move && sharedWith.length > 0 && (
              <p className="text-xs text-muted-foreground">{sharedWith.join(' and ')} keeps this login too. The machines then share it, and its usage limit.</p>
            )}
            {limited && (
              <p role="note" className="text-xs text-warn">
                {limited}
              </p>
            )}
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-lock`} className="gap-2">
                <Switch id={`${id}-lock`} checked={locked} onCheckedChange={setLocked} disabled={busy || !machine.allowed} aria-describedby={`${id}-lock-hint`} />
                Lock this machine to its login
              </Label>
              <p id={`${id}-lock-hint`} className="text-xs text-muted-foreground">
                {!locked
                  ? 'When its login reaches a usage limit, the machine moves to the next login that is free.'
                  : set.length === 0
                    ? 'Rotation leaves this machine alone. When its login reaches a usage limit, its sessions wait until the limit resets, or until you unlock it or choose another login.'
                    : 'When its login reaches a usage limit, the machine moves only to one of the logins ticked below. When none of them is free, its sessions wait.'}
              </p>
            </div>
            {locked && others.length > 0 && (
              <fieldset className="flex min-w-0 flex-col gap-1">
                <legend className="mb-1 text-sm font-medium">It may still rotate to</legend>
                <div className="flex max-h-48 min-w-0 flex-col gap-1 overflow-y-auto">
                  {others.map((login) => {
                    const item = `${id}-set-${login.id}`
                    const note = whyNot(login)
                    const checked = ticked.includes(login.id)
                    return (
                      <div key={login.id} className="flex items-start gap-2.5 px-2 py-1.5">
                        <Checkbox
                          id={item}
                          checked={checked}
                          onCheckedChange={(next) => setTicked((ids) => (next === true ? [...ids, login.id] : ids.filter((each) => each !== login.id)))}
                          disabled={busy || !machine.allowed}
                          className="mt-0.5"
                        />
                        <Label htmlFor={item} className="grid min-w-0 gap-0.5 font-normal">
                          <LoginLabel login={login} notes={note ?? undefined} />
                        </Label>
                      </div>
                    )
                  })}
                </div>
              </fieldset>
            )}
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
            <Button type="submit" form={`${id}-form`} disabled={busy || !machine.allowed || (!move && !lock && !reset)} aria-busy={busy}>
              {busy && <Spinner />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
