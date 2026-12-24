import { BookmarkIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { USER_ONLY } from '../../../agent/dom'
import {
  SNIPPET_NAME_MAX,
  SNIPPET_NOTE_MAX,
  createSnippet,
  deleteSnippet,
  readSnippets,
  updateSnippet,
  usedSnippet,
  type FleetSnippet,
  type SnippetText,
} from '../../../api/fleetSnippets'
import { sendTextProblem } from '../TmuxControls'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** The snippets whose name, note or command holds every word of `text`. */
function snippetsMatching(snippets: readonly FleetSnippet[], text: string): FleetSnippet[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return snippets.filter((snippet) => {
    const all = `${snippet.name}\n${snippet.note}\n${snippet.command}`.toLowerCase()
    return words.every((word) => all.includes(word))
  })
}

/**
 * #11495 — "Snippets": the person's saved commands, the most used first, to pick, write, change
 * and delete. A pick in a shell runs the command at once, unless the snippet only fills it in; with
 * `fillOnly` (the Shell dialog's command) every pick fills. `onPick` types it and answers why it
 * could not, or undefined; the dialog then closes, and the pick is counted.
 */
export function SnippetLibrary({
  onPick,
  fillOnly = false,
}: {
  onPick: (command: string, run: boolean) => string | undefined
  fillOnly?: boolean
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [snippets, setSnippets] = useState<FleetSnippet[]>()
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<FleetSnippet | 'new'>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    readSnippets(controller.signal).then(setSnippets, (cause: unknown) => {
      if (!controller.signal.aborted) setError(messageOf(cause))
    })
    return () => controller.abort()
  }, [open])

  const openDialog = () => {
    setText('')
    setEditing(undefined)
    setError(undefined)
    setOpen(true)
  }

  const pick = (snippet: FleetSnippet) => {
    const run = snippet.run_now && !fillOnly
    const problem = onPick(snippet.command, run)
    if (problem) {
      setError(problem)
      return
    }
    setOpen(false)
    // The command is typed already: a count that fails takes nothing from the person.
    usedSnippet(snippet.id, run).catch(() => {})
  }

  const saved = (snippet: FleetSnippet) => {
    // In core's order: the most used first, then by name.
    setSnippets((was) =>
      [snippet, ...(was ?? []).filter((each) => each.id !== snippet.id)].sort((a, b) => b.uses - a.uses || a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
    )
    setEditing(undefined)
    setError(undefined)
  }

  const remove = (snippet: FleetSnippet) => {
    setError(undefined)
    deleteSnippet(snippet.id).then(
      () => setSnippets((was) => was?.filter((each) => each.id !== snippet.id)),
      (cause: unknown) => setError(messageOf(cause)),
    )
  }

  const shown = snippetsMatching(snippets ?? [], text)
  return (
    <>
      <Button type="button" variant="outline" size="xs" onClick={openDialog} {...USER_ONLY}>
        <BookmarkIcon aria-hidden="true" />
        Snippets
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl" {...USER_ONLY}>
          <DialogHeader>
            <DialogTitle>{editing === undefined ? 'Snippets' : editing === 'new' ? 'New snippet' : `Change ${editing.name}`}</DialogTitle>
            <DialogDescription>
              {editing !== undefined
                ? 'Only you see your snippets.'
                : fillOnly
                  ? 'Pick one to put its command in the field.'
                  : 'Pick one to run it in the shell. One marked “Fill in” is only typed, so you can change it first.'}
            </DialogDescription>
          </DialogHeader>
          {editing !== undefined ? (
            <SnippetForm key={editing === 'new' ? 'new' : editing.id} snippet={editing === 'new' ? undefined : editing} onSaved={saved} onCancel={() => setEditing(undefined)} />
          ) : (
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex gap-2">
                <Input type="search" aria-label="Search the snippets" placeholder="Search" value={text} onChange={(event) => setText(event.target.value)} />
                <Button type="button" variant="outline" onClick={() => setEditing('new')}>
                  <PlusIcon aria-hidden="true" />
                  New
                </Button>
              </div>
              {snippets === undefined ? (
                !error && (
                  <p role="status" className="text-sm text-muted-foreground">
                    Reading your snippets
                  </p>
                )
              ) : shown.length === 0 ? (
                <p className="text-sm text-muted-foreground">{snippets.length === 0 ? 'No snippet yet. Save a command you use often with New.' : `No snippet matches “${text}”.`}</p>
              ) : (
                <ul aria-label="Snippets" className="flex max-h-[50vh] flex-col divide-y divide-line overflow-y-auto rounded-lg border border-line">
                  {shown.map((snippet) => (
                    <li key={snippet.id} className="flex items-start gap-2 px-3 py-2">
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-sm font-medium" id={`${id}-${snippet.id}`}>
                          {snippet.name}
                        </span>
                        {snippet.note && <span className="text-xs text-muted-foreground">{snippet.note}</span>}
                        <code className="line-clamp-2 font-mono text-xs break-all whitespace-pre-wrap text-muted-foreground">{snippet.command}</code>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button type="button" size="xs" aria-describedby={`${id}-${snippet.id}`} onClick={() => pick(snippet)}>
                          {fillOnly ? 'Use' : snippet.run_now ? 'Run' : 'Fill in'}
                        </Button>
                        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Change ${snippet.name}`} onClick={() => setEditing(snippet)}>
                          <PencilIcon aria-hidden="true" />
                        </Button>
                        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Delete ${snippet.name}`} onClick={() => remove(snippet)}>
                          <Trash2Icon aria-hidden="true" />
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {error && (
                <p role="alert" className="text-sm text-warn">
                  {error}
                </p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function SnippetForm({ snippet, onSaved, onCancel }: { snippet: FleetSnippet | undefined; onSaved: (saved: FleetSnippet) => void; onCancel: () => void }) {
  const id = useId()
  const [text, setText] = useState<SnippetText>({
    name: snippet?.name ?? '',
    note: snippet?.note ?? '',
    command: snippet?.command ?? '',
    run_now: snippet?.run_now ?? true,
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const set = (changed: Partial<SnippetText>) => setText((was) => ({ ...was, ...changed }))
  const lines = !text.run_now && /[\r\n]/.test(text.command.trim())
  const problem = sendTextProblem(text.command) ?? (lines ? 'A command of several lines cannot only be filled in: each line could run as it is typed.' : undefined)

  const save = () => {
    setBusy(true)
    setError(undefined)
    const write = { ...text, name: text.name.trim(), note: text.note.trim() }
    ;(snippet ? updateSnippet(snippet.id, write) : createSnippet(write)).then(onSaved, (cause: unknown) => {
      setError(messageOf(cause))
      setBusy(false)
    })
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault()
        // The library can sit in the Shell dialog's form: React hands that form this submit too.
        event.stopPropagation()
        save()
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input id={`${id}-name`} value={text.name} maxLength={SNIPPET_NAME_MAX} onChange={(event) => set({ name: event.target.value })} />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-command`}>Command</Label>
        <Textarea
          id={`${id}-command`}
          value={text.command}
          onChange={(event) => set({ command: event.target.value })}
          rows={3}
          className="font-mono text-[0.8125rem]"
          aria-invalid={problem !== undefined}
          aria-describedby={problem ? `${id}-problem` : undefined}
        />
        {problem && (
          <p id={`${id}-problem`} className="text-xs text-warn">
            {problem}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-note`}>Note</Label>
        <Input id={`${id}-note`} value={text.note} maxLength={SNIPPET_NOTE_MAX} placeholder="Optional" onChange={(event) => set({ note: event.target.value })} />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-run`} className="gap-2">
          <Switch id={`${id}-run`} checked={text.run_now} onCheckedChange={(run) => set({ run_now: run })} aria-describedby={`${id}-run-hint`} />
          Run right away
        </Label>
        <p id={`${id}-run-hint`} className="text-xs text-muted-foreground">
          {text.run_now ? 'Picking it in a shell runs it.' : 'Picking it in a shell only types it, so you can change it before you press Enter.'}
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-warn">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          Back
        </Button>
        <Button type="submit" disabled={busy || text.name.trim() === '' || text.command.trim() === '' || problem !== undefined} aria-busy={busy}>
          {busy && <Spinner />}
          Save
        </Button>
      </div>
    </form>
  )
}
