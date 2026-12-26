import { useId, useMemo, useState } from 'react'
import { RadioTowerIcon, Trash2Icon } from 'lucide-react'
import { USER_ONLY } from '../../agent/dom'
import { removeRemoteFolder, setRemoteFolder, type RemoteFolder, type RemoteFolderMode } from '../../api/fleetRemoteFolders'
import { DirTree } from './DirTree'
import { dirTree, isWorktree } from './dirTree'
import { folderText, foldersSummary } from './remoteFolders'
import { failure } from './TmuxControls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

/** #11805 — under a machine's name: how many of its Remote Control folders are connected, and which need a person. */
export function RemoteFoldersStatus({ folders }: { folders: readonly RemoteFolder[] }) {
  const summary = foldersSummary(folders)
  if (!summary) return null
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
      <p>{summary.text}</p>
      {summary.problem && <p className="break-words text-warn">{summary.problem}</p>}
    </div>
  )
}

const MODES: Record<RemoteFolderMode, string> = { 'same-dir': 'In the folder', worktree: 'In a new worktree' }

function ModeSelect({ label, value, disabled, onChange }: { label: string; value: RemoteFolderMode; disabled: boolean; onChange: (mode: RemoteFolderMode) => void }) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as RemoteFolderMode)} disabled={disabled}>
      <SelectTrigger aria-label={label} size="sm" className="w-44">
        <SelectValue />
      </SelectTrigger>
      <SelectContent {...USER_ONLY}>
        {Object.entries(MODES).map(([mode, text]) => (
          <SelectItem key={mode} value={mode}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * #11805 — "Remote Control" on a machine: the folders in which its fleetd keeps a `claude remote-control`
 * server running, how each stands, and one more to add from the machine's known folders. Each change is
 * saved at once. `spawn` is whether core lets a person start sessions (`fleet_tmux_spawn`): while it is off,
 * a folder can only be removed.
 */
export function RemoteFoldersControl({
  machine,
  folders,
  spawn,
  allowed,
  onSaved,
  onRemoved,
}: {
  machine: { id: string; hostname: string; dirs: readonly string[] }
  folders: readonly RemoteFolder[]
  spawn: boolean
  /** Whether the person may command the machine. */
  allowed: boolean
  onSaved: (folder: RemoteFolder) => void
  onRemoved: (id: string) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [dir, setDir] = useState('')
  const [mode, setMode] = useState<RemoteFolderMode>('same-dir')
  const [worktrees, setWorktrees] = useState(false)
  // The folder a change is under way for, '' for the one being added.
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  const free = useMemo(() => machine.dirs.filter((path) => !folders.some((folder) => folder.dir === path)), [machine.dirs, folders])
  const hidden = free.filter(isWorktree).length
  const shown = useMemo(() => (worktrees ? free : free.filter((path) => !isWorktree(path))), [free, worktrees])
  const tree = useMemo(() => dirTree(shown), [shown])
  const picked = shown.includes(dir) ? dir : ''
  const locked = busy !== undefined || !allowed

  const run = (on: string, change: () => Promise<void>) => {
    setBusy(on)
    setError(undefined)
    change()
      .catch((cause: unknown) => setError(failure(cause)))
      .finally(() => setBusy(undefined))
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-label={`Remote Control on ${machine.hostname}`}
        onClick={() => {
          setError(undefined)
          setDir('')
          setOpen(true)
        }}
        className="text-muted-foreground hover:text-foreground"
        {...USER_ONLY}
      >
        <RadioTowerIcon aria-hidden="true" />
        Remote Control
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl" {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>Remote Control on {machine.hostname}</DialogTitle>
            <DialogDescription>
              fleetd keeps a Remote Control server running in each of these folders, so you can start and continue sessions there from claude.ai. When the
              machine&apos;s login changes, it waits until a server&apos;s sessions are idle, restarts the server, and opens the sessions again. Each then has a new
              claude.ai link. A change of where new sessions start also waits for that, and restarts the server.
            </DialogDescription>
          </DialogHeader>
          {!allowed && (
            <p role="note" className="text-sm text-warn">
              Only the person whose token registered this machine changes its folders, unless anyone may command any machine (Settings, Administration:
              fleet_tmux_any_person).
            </p>
          )}
          {allowed && !spawn && (
            <p role="note" className="text-sm text-warn">
              Starting sessions is off (Settings, Administration: fleet_tmux_spawn). fleetd starts no server, and you can only remove folders.
            </p>
          )}
          {folders.length === 0 ? (
            <p className="text-sm text-muted-foreground">No folder yet.</p>
          ) : (
            <ul aria-label="Remote Control folders" className="flex max-h-72 min-w-0 flex-col divide-y divide-line overflow-y-auto rounded-md border border-line">
              {folders.map((folder) => {
                const { text, tone } = folderText(folder)
                return (
                  <li key={folder.id} className="flex min-w-0 flex-col gap-2 px-3 py-2 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-mono text-xs break-all">{folder.dir}</span>
                      <span className={cn('text-xs break-words', tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-ok' : 'text-muted-foreground')}>{text}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <ModeSelect
                        label={`New sessions in ${folder.dir}`}
                        value={folder.mode}
                        disabled={locked || !spawn}
                        onChange={(next) => run(folder.id, async () => onSaved(await setRemoteFolder(machine.id, folder.dir, next)))}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Remove ${folder.dir}`}
                        title="Stops the server once its sessions are idle"
                        disabled={locked}
                        onClick={() =>
                          run(folder.id, async () => {
                            await removeRemoteFolder(machine.id, folder.id)
                            onRemoved(folder.id)
                          })
                        }
                      >
                        {busy === folder.id ? <Spinner /> : <Trash2Icon aria-hidden="true" />}
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {allowed && spawn && (
            <form
              id={`${id}-form`}
              className="flex min-w-0 flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault()
                run('', async () => {
                  onSaved(await setRemoteFolder(machine.id, picked, mode))
                  setDir('')
                })
              }}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">Add a folder</span>
                {hidden > 0 && (
                  <Label htmlFor={`${id}-worktrees`} className="gap-2 text-xs font-normal text-muted-foreground">
                    Show worktrees ({hidden})
                    <Switch id={`${id}-worktrees`} size="sm" checked={worktrees} onCheckedChange={setWorktrees} />
                  </Label>
                )}
              </div>
              {tree.length > 0 ? (
                <DirTree nodes={tree} value={picked} onChange={setDir} label="Add a folder" />
              ) : (
                <p className="rounded-md border border-dashed border-line px-3 py-4 text-sm text-muted-foreground">
                  {hidden > 0 ? 'Only worktrees are left.' : 'This machine has reported no other folder.'}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">New sessions start</span>
                <ModeSelect label="New sessions start" value={mode} disabled={locked} onChange={setMode} />
              </div>
            </form>
          )}
          {error && (
            <p role="alert" className="text-sm text-warn">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
            {allowed && spawn && (
              <Button type="submit" form={`${id}-form`} disabled={locked || picked === ''} aria-busy={busy === ''}>
                {busy === '' && <Spinner />}
                Add folder
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
