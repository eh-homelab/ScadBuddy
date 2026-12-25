import { useState } from 'react'
import type { SessionEdit, SessionEvent } from '../../../api/fleetSession'
import { formatFullTime } from '../../../lib/format'
import { Spinner } from '../../ui/spinner'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { lineDiff, threadOf, type ThreadItem } from './sessionView'
import { useStayAtEnd } from '../useStayAtEnd'
import { useTranscript } from './useTranscript'

/**
 * #9414 — the session's messages: what the person and the assistant wrote, and each tool call
 * as one line with its result folded under it. An agent call's subagent transcript opens under
 * its call. Everything is rendered as text.
 *
 * They open at the newest, in a pane that stays there while new ones come in, unless the person scrolled up (#11673). A subagent's
 * have no pane of their own.
 */
export function SessionMessages({ sessionId, path, signal, unredacted = false, nested = false }: { sessionId: string; path?: string; signal: number; unredacted?: boolean; nested?: boolean }) {
  const { events, earlier, error, busy, readOlder } = useTranscript(sessionId, path, signal, unredacted)
  const { scroller, content, onScroll } = useStayAtEnd(events)
  const items = keyed(threadOf(events))
  const list = (
    <div ref={content} className="flex flex-col gap-4">
      {earlier && (
        <Button type="button" variant="outline" size="sm" className="self-center" onClick={readOlder} disabled={busy} aria-busy={busy}>
          {busy && <Spinner />}
          Show older messages
        </Button>
      )}
      {error && (
        <p role="alert" className="text-warn">
          Could not read the messages: {error.message}
        </p>
      )}
      {items.length === 0 && !busy && !error && <p className="text-muted-foreground">No messages are stored for this session yet.</p>}
      <ol aria-label={nested ? 'Subagent messages' : 'Messages'} className="flex flex-col gap-3">
        {items.map(({ key, item }) => (
          <li key={key}>
            <MessageItem item={item} sessionId={sessionId} signal={signal} unredacted={unredacted} />
          </li>
        ))}
      </ol>
      {busy && items.length === 0 && (
        <span role="status" className="flex items-center gap-2 text-muted-foreground">
          <Spinner /> Reading the messages
        </span>
      )}
    </div>
  )
  if (nested) return list
  return (
    <div
      ref={scroller}
      onScroll={onScroll}
      role="region"
      aria-label="The session’s messages"
      tabIndex={0}
      className="h-[calc(100dvh-10rem)] min-h-80 overflow-y-auto rounded-sb border border-line p-4 focus-visible:outline-2 phone:p-3"
    >
      {list}
    </div>
  )
}

/** Each row with a key that holds as older messages come in before it: its line's cursor, and its place among that line's rows. */
function keyed(items: readonly ThreadItem[]) {
  let place = 0
  return items.map((item, index) => {
    place = items[index - 1]?.event.cursor === item.event.cursor ? place + 1 : 0
    return { key: `${item.event.cursor}-${place}`, item }
  })
}

function When({ at }: { at: string | null }) {
  if (!at) return null
  const ms = Date.parse(at)
  return (
    <time dateTime={at} title={formatFullTime(ms)} className="text-xs text-muted-foreground tabular-nums">
      {new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
    </time>
  )
}

function Cut({ cut }: { cut?: boolean }) {
  return cut ? <p className="text-xs text-muted-foreground">Cut short: the stored text is longer.</p> : null
}

function MessageItem({ item, sessionId, signal, unredacted }: { item: ThreadItem; sessionId: string; signal: number; unredacted: boolean }) {
  const { event } = item
  switch (event.kind) {
    case 'person':
      return (
        <article aria-label={event.queued ? 'Person, queued' : 'Person'} className="flex flex-col gap-1 border-l-2 border-primary pl-3">
          <header className="flex items-baseline gap-2 text-sm">
            <span className="font-medium">{event.queued ? 'Person, typed while busy' : 'Person'}</span>
            <When at={event.at} />
          </header>
          <p className="whitespace-pre-wrap break-words">{event.text}</p>
          <Cut cut={event.truncated} />
        </article>
      )
    case 'assistant':
      return (
        <article aria-label="Claude" className="flex flex-col gap-1 pl-3.5">
          <header className="flex items-baseline gap-2 text-sm">
            <span className="font-medium text-muted-foreground">Claude</span>
            <When at={event.at} />
          </header>
          <p className="whitespace-pre-wrap break-words">{event.text}</p>
          <Cut cut={event.truncated} />
        </article>
      )
    case 'notice':
      return <p className="pl-3.5 text-sm text-muted-foreground italic">{event.text}</p>
    case 'tool_call':
      return <ToolCall call={event} result={item.result} sessionId={sessionId} signal={signal} unredacted={unredacted} />
    case 'tool_result':
      return (
        <div className="pl-3.5">
          <ResultText result={event} label="A result of an earlier call" />
        </div>
      )
  }
}

/** One tool call as a line: its name, its input in one line, and whether it failed. Its result, its changes and its subagent fold under it. */
function ToolCall({ call, result, sessionId, signal, unredacted }: { call: SessionEvent; result?: SessionEvent; sessionId: string; signal: number; unredacted: boolean }) {
  const [subagentOpen, setSubagentOpen] = useState(false)
  const state = !result ? 'No result yet' : result.is_error ? 'Failed' : 'Done'
  return (
    <Collapsible className="rounded-sb border border-line bg-surface-2/40 data-[state=open]:bg-transparent">
      <CollapsibleTrigger className="flex w-full cursor-pointer items-baseline gap-3 px-3 py-1.5 text-left font-mono text-[0.8125rem] focus-visible:outline-2">
        <span aria-hidden="true" className={cn('size-1.5 shrink-0 translate-y-[-1px] rounded-full', !result ? 'border border-faint' : result.is_error ? 'bg-warn' : 'bg-ok')} />
        <span className="shrink-0 font-medium">{call.name}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{call.summary}</span>
        <span className="sr-only">{state}</span>
        <When at={call.at} />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 border-t border-line px-3 py-2">
        {call.edits?.map((edit, index) => <EditDiff key={index} edit={edit} />)}
        {result ? <ResultText result={result} label={result.is_error ? 'Error' : 'Result'} /> : <p className="text-sm text-muted-foreground">No result is stored yet.</p>}
        {result?.subagent &&
          (subagentOpen ? (
            <section aria-label={`Subagent ${result.subagent.agent_id}`} className="border-l-2 border-line pl-3">
              <SessionMessages sessionId={sessionId} path={result.subagent.path} signal={signal} unredacted={unredacted} nested />
            </section>
          ) : (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setSubagentOpen(true)}>
              Show the subagent’s messages
            </Button>
          ))}
      </CollapsibleContent>
    </Collapsible>
  )
}

function ResultText({ result, label }: { result: SessionEvent; label: string }) {
  if (!result.text) return <p className="text-sm text-muted-foreground">{label}: no text.</p>
  return (
    <figure className="flex flex-col gap-1">
      <figcaption className={cn('text-xs', result.is_error ? 'text-warn' : 'text-muted-foreground')}>{label}</figcaption>
      <pre className="max-h-64 overflow-auto rounded-sb bg-surface-2 p-2 font-mono text-[0.8125rem] whitespace-pre-wrap break-words">{result.text}</pre>
      {result.truncated && <p className="text-xs text-muted-foreground">Cut short: the page shows the start of the result.</p>}
    </figure>
  )
}

/** An edit's old and new text as a line diff. */
export function EditDiff({ edit, caption }: { edit: SessionEdit; caption?: string }) {
  const lines = lineDiff(edit.old, edit.new)
  return (
    <figure className="flex flex-col gap-1">
      <figcaption className="text-xs text-muted-foreground">
        {caption ?? `${edit.tool} of `}
        {!caption && <span className="font-mono break-all">{edit.path}</span>}
      </figcaption>
      <pre aria-label={`Changes to ${edit.path}`} className="max-h-96 overflow-auto rounded-sb border border-line font-mono text-[0.8125rem]">
        {lines.map((line, index) => (
          <div
            key={index}
            data-op={line.op}
            className={cn('px-2 whitespace-pre-wrap break-words', line.op === '+' && 'bg-ok/12', line.op === '-' && 'bg-warn/12 text-muted-foreground line-through decoration-warn/40')}
          >
            <span aria-hidden="true" className="mr-2 inline-block w-2 select-none text-muted-foreground">
              {line.op === ' ' ? '' : line.op}
            </span>
            <span className="sr-only">{line.op === '+' ? 'Added: ' : line.op === '-' ? 'Removed: ' : ''}</span>
            {line.text}
          </div>
        ))}
      </pre>
      {edit.truncated && <p className="text-xs text-muted-foreground">Cut short: the stored change is longer.</p>}
    </figure>
  )
}
