import { useEffect, useState } from 'react'
import { readSessionEdits, type EditsPage, type TouchesPage } from '../../../api/fleetSession'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { Spinner } from '../../ui/spinner'
import { Button } from '@/components/ui/button'
import { EditDiff } from './SessionMessages'
import { EDIT_TOOLS, groupTouches, type TouchGroup } from './sessionView'

/**
 * #9414 — what the session touched: each path its tools named, with how often and when, the
 * latest first. A path it edited opens its changes, built from the edit calls' input
 * (`GET …/touches/edits`). The page reads the touches; this only draws them.
 */
export function SessionTouched({ sessionId, touches, unredacted = false }: { sessionId: string; touches: TouchesPage; unredacted?: boolean }) {
  const groups = groupTouches(touches.touches)
  return (
    <div className="flex flex-col gap-4">
      {touches.pending_chunks > 0 && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> Still counting {touches.pending_chunks === 1 ? 'one stored chunk' : `${touches.pending_chunks} stored chunks`} of this session.
        </p>
      )}
      {groups.length === 0 ? (
        <p className="text-muted-foreground">No file was named by a tool of this session yet.</p>
      ) : (
        <ul aria-label="Touched files" className="flex flex-col divide-y divide-line rounded-sb border border-line">
          {groups.map((group) => (
            <TouchRow key={group.path} sessionId={sessionId} group={group} unredacted={unredacted} />
          ))}
        </ul>
      )}
      {touches.more && <p className="text-sm text-muted-foreground">The list shows the most recently touched paths only.</p>}
    </div>
  )
}

/**
 * One touched path. An open row reads the file's changes, and reads them again when its edit
 * counts or `unredacted` change (the page reads the touches on each `fleet:session:` signal), keeping the last
 * answer on screen meanwhile. A failed read is tried again when the row is opened again.
 */
function TouchRow({ sessionId, group, unredacted }: { sessionId: string; group: TouchGroup; unredacted: boolean }) {
  const [open, setOpen] = useState(false)
  const [answer, setAnswer] = useState<{ version: string; edits: EditsPage }>()
  const [failure, setFailure] = useState<{ version: string; message: string }>()
  const counts = group.tools
    .filter((tool) => EDIT_TOOLS.has(tool.tool))
    .map((tool) => `${tool.tool}:${tool.count}`)
    .join(',')
  const version = `${counts}${unredacted ? ' unredacted' : ''}`
  const settled = answer?.version === version || failure?.version === version

  useEffect(() => {
    if (!open || settled) return
    const controller = new AbortController()
    readSessionEdits(sessionId, group.path, unredacted, controller.signal).then(
      (edits) => {
        setAnswer({ version, edits })
        setFailure(undefined)
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setFailure({ version, message: caught instanceof Error ? caught.message : String(caught) })
      },
    )
    return () => controller.abort()
  }, [open, settled, sessionId, group.path, unredacted, version])

  const edits = answer?.edits
  const busy = open && !settled
  const error = failure?.message
  const toggle = () => {
    if (open) setFailure(undefined)
    setOpen(!open)
  }

  return (
    <li className="flex flex-col gap-2 px-3 py-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 font-mono text-[0.8125rem] break-all">{group.path}</span>
        <span className="flex flex-wrap gap-1.5 text-xs">
          {group.tools.map((tool) => (
            <span key={tool.tool} className="rounded-sb border border-line px-1.5 py-0.5 tabular-nums" title={`First ${formatFullTime(Date.parse(tool.first_at))}`}>
              {tool.tool} {tool.count}
            </span>
          ))}
        </span>
        <span className="text-xs text-muted-foreground" title={formatFullTime(Date.parse(group.lastAt))}>
          {timeAgo(group.lastAt)}
        </span>
        {group.edited && (
          <Button type="button" variant="ghost" size="sm" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the changes to ${group.path}`} onClick={toggle}>
            {open ? 'Hide changes' : 'Show changes'}
          </Button>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-3">
          {busy && (
            <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner /> Reading the changes
            </span>
          )}
          {error && (
            <p role="alert" className="text-warn">
              Could not read the changes: {error}
            </p>
          )}
          {edits && edits.edits.length === 0 && <p className="text-sm text-muted-foreground">No stored edit names this file.</p>}
          {edits?.edits.map((edit, index) => (
            <EditDiff key={`${edit.cursor}-${index}`} edit={edit} caption={`${edit.tool}${edit.at ? `, ${formatFullTime(Date.parse(edit.at))}` : ''}${edit.source === 'transcript.jsonl' ? '' : ', by a subagent'}`} />
          ))}
          {edits && !edits.complete && <p className="text-sm text-muted-foreground">The session has more changes to this file than one read shows.</p>}
        </div>
      )}
    </li>
  )
}
