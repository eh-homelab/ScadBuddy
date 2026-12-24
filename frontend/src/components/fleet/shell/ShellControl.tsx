import { TerminalIcon } from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { USER_ONLY } from '../../../agent/dom'
import { openFleetShell } from '../../../api/fleetShells'
import { DirTree } from '../DirTree'
import { dirTree, isWorktree } from '../dirTree'
import { SnippetLibrary } from './SnippetLibrary'
import { SEND_TEXT_MAX, sendTextLength, sendTextProblem } from '../TmuxControls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

/**
 * #11495 — "Shell" on a machine: opens a recorded shell there, or runs one command, in the home
 * directory or a folder the machine has reported, and goes to its page, whose terminal starts it.
 * Recording what is typed is chosen here and never changes.
 */
export function ShellControl({ hostname, machineId, dirs }: { hostname: string; machineId: string; dirs: readonly string[] }) {
  const navigate = useNavigate()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [where, setWhere] = useState<'home' | 'folder'>('home')
  const [dir, setDir] = useState('')
  const [command, setCommand] = useState('')
  const [recordInput, setRecordInput] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const tree = useMemo(() => dirTree([...dirs]), [dirs])
  const problem = sendTextProblem(command)

  const openDialog = () => {
    setWhere('home')
    setDir(dirs.find((path) => !isWorktree(path)) ?? dirs[0] ?? '')
    setCommand('')
    setRecordInput(false)
    setError(undefined)
    setOpen(true)
  }

  const start = () => {
    setBusy(true)
    setError(undefined)
    openFleetShell(machineId, {
      ...(where === 'folder' && dir ? { dir } : {}),
      ...(command.trim() === '' ? {} : { command }),
      record_input: recordInput,
    })
      .then((shell) => navigate(`/fleet/shells/${shell.id}`))
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : String(cause))
        setBusy(false)
      })
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Shell on ${hostname}`}
        onClick={openDialog}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        <TerminalIcon aria-hidden="true" />
        Shell
      </Button>
      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="sm:max-w-xl" {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>Shell on {hostname}</DialogTitle>
            <DialogDescription>
              Opens a shell in tmux on the machine, as you would there. Everything it shows is recorded and kept in ScadBuddy, and you can play it back later. It keeps running
              when you close the page.
            </DialogDescription>
          </DialogHeader>
          <form
            id={`${id}-form`}
            onSubmit={(event) => {
              event.preventDefault()
              start()
            }}
            className="flex flex-col gap-4"
          >
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor={`${id}-command`}>Command</Label>
                <SnippetLibrary fillOnly onPick={(picked) => void setCommand(picked)} />
              </div>
              <Textarea
                id={`${id}-command`}
                value={command}
                onChange={(event) => setCommand(event.target.value)}
                rows={2}
                placeholder="Optional. Leave it empty for a shell you type into."
                className="font-mono text-[0.8125rem]"
                aria-invalid={problem !== undefined}
                aria-describedby={`${id}-command-hint`}
              />
              <p id={`${id}-command-hint`} className={cn('text-xs', problem ? 'text-warn' : 'text-muted-foreground')}>
                {problem ?? (command.trim() === '' ? 'With a command, the shell ends when the command does.' : `${sendTextLength(command)} of ${SEND_TEXT_MAX} characters. The shell ends when the command does.`)}
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-where`}>Folder</Label>
              <Select value={where} onValueChange={(next) => setWhere(next as 'home' | 'folder')}>
                <SelectTrigger id={`${id}-where`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="home">Home folder</SelectItem>
                  <SelectItem value="folder" disabled={dirs.length === 0}>
                    A folder a session used
                  </SelectItem>
                </SelectContent>
              </Select>
              {where === 'folder' && (
                <>
                  <DirTree nodes={tree} value={dir} onChange={setDir} label="Folder" />
                  <p className="font-mono text-xs break-all text-muted-foreground" aria-live="polite">
                    {dir}
                  </p>
                </>
              )}
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${id}-input`} className="gap-2">
                <Switch id={`${id}-input`} checked={recordInput} onCheckedChange={setRecordInput} aria-describedby={`${id}-input-hint`} />
                Record what I type
              </Label>
              <p id={`${id}-input-hint`} className={cn('text-xs', recordInput ? 'text-warn' : 'text-muted-foreground')}>
                {recordInput
                  ? 'Every key goes into the recording, passwords typed at a hidden prompt too. You cannot change this after it opens.'
                  : 'Off, the recording holds only what the shell shows.'}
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
            <Button type="submit" form={`${id}-form`} disabled={busy || problem !== undefined} aria-busy={busy}>
              {busy && <Spinner />}
              {command.trim() === '' ? 'Open shell' : 'Run command'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
