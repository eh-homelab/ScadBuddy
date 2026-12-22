import { useRef, useState } from 'react'
import { parseJson, prettyJson } from '../../agent/chat/json'
import { JsonTree } from '../../agent/chat/JsonTree'
import { COPY_LABELS, type CopyState, copyState, copyText } from '../../lib/clipboard'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'

/**
 * #782/#886 — a tool call's arguments or raw result: JSON pretty-printed with 2-space
 * indentation, highlighted by token and folded where large (`JsonTree`), with a Copy button
 * that copies the whole of it. Text that does not parse (a result cut short, plain words) is
 * shown exactly as it is.
 */

export function JsonView({ label, value, testId }: { label: string; value: unknown; testId?: string }) {
  const pretty = prettyJson(value)
  const parsed = pretty === undefined ? undefined : parseJson(value)
  const shown = pretty ?? String(value)
  const pre = useRef<HTMLPreElement>(null)
  // The copy fallback selects a node's text, and a folded tree's text is not the JSON: this hidden copy is.
  const source = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState<CopyState>('idle')
  return (
    <div data-testid={testId}>
      <div className="flex items-center gap-2">
        <span className="text-[11.5px] text-muted-foreground">{label}</span>
        <Button
          variant="link"
          size="xs"
          className="ml-auto h-auto px-0 text-[11px] text-muted-foreground"
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={() => {
            void copyText(shown, parsed ? source.current : pre.current).then((done) => setCopied(copyState(done, parsed !== undefined)))
          }}
        >
          {COPY_LABELS[copied]}
        </Button>
      </div>
      <ScrollArea className="mt-1 rounded-md bg-background [&>[data-slot=scroll-area-viewport]]:max-h-72">
        <pre
          ref={pre}
          className="px-2 py-1.5 font-mono text-[11px] break-words whitespace-pre-wrap text-muted-foreground"
        >
          {parsed ? <JsonTree value={parsed.json} /> : shown}
        </pre>
        {parsed && (
          <pre ref={source} aria-hidden="true" className="sr-only" style={{ whiteSpace: 'pre' }}>
            {shown}
          </pre>
        )}
      </ScrollArea>
    </div>
  )
}
