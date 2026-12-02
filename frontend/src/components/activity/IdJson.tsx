import { isValidElement, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { highlightJson, prettyJson } from '../../agent/chat/json'
import { copyText } from '../../lib/clipboard'
import { editPath } from '../../lib/deeplink'
import { printPath } from '../prints/prints'
import { libraryFilePath } from './renderers/prints'
import { Button } from '@/components/ui/button'

const LINK = 'underline underline-offset-2 hover:text-primary'

/** The page for an id: by its own shape, else by the key it is the value of; null for any other value. */
function idHref(key: string | null, value: string): string | null {
  const library = /^library:(\d+)$/.exec(value)
  if (library) return libraryFilePath(Number(library[1]))
  const output = /^output:(.+)$/.exec(value)
  if (output) return editPath(encodeURIComponent(output[1]!))
  if (!value) return null
  if (key === 'output_id') return editPath(encodeURIComponent(value))
  // A ScadBuddy job's id; Bambuddy's `slice_job_id` is an integer of its own.
  if (key === 'job_id' && /^[0-9a-f]{32}$/.test(value)) return `/api/v1/jobs/${value}`
  if (key === 'archive_id' && /^\d+$/.test(value)) return printPath(Number(value))
  return null
}

function linkIds(nodes: ReactNode[]): ReactNode[] {
  let key: string | null = null
  return nodes.map((node) => {
    if (!isValidElement<{ children?: unknown; className?: string; 'data-token'?: string }>(node)) return node
    const { children, 'data-token': kind } = node.props
    if (typeof children !== 'string') return node
    if (kind === 'key') {
      key = children.slice(1, -1)
      return node
    }
    const own = key
    key = null
    const text = children.startsWith('"') ? children.slice(1, -1) : /^\d+$/.test(children) ? children : null
    const href = text === null ? null : idHref(own, text)
    if (!href) return node
    const link = href.startsWith('/api/') ? (
      <a href={href} className={LINK}>
        {children}
      </a>
    ) : (
      <Link to={href} className={LINK}>
        {children}
      </Link>
    )
    return (
      <span key={node.key} className={node.props.className}>
        {link}
      </span>
    )
  })
}

/**
 * JSON highlighted as the assistant panel shows it (`highlightJson`), with a Copy button;
 * a string or number that names a job, output, library file or print is a link. Text that
 * is not JSON is shown as it is.
 */
export function IdJson({ label, value }: { label: string; value: unknown }) {
  const pretty = prettyJson(value)
  const shown = pretty ?? String(value)
  const pre = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  return (
    <div className="relative">
      <Button
        variant="link"
        size="xs"
        className="absolute top-1 right-2 z-10 h-auto px-0 text-[11px] text-muted-foreground"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => {
          void copyText(shown, pre.current).then(setCopied)
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
      <pre
        ref={pre}
        className="max-h-72 overflow-auto rounded-lg border bg-muted/50 p-2.5 pr-12 font-mono text-xs break-words whitespace-pre-wrap"
      >
        {pretty === undefined ? shown : linkIds(highlightJson(pretty))}
      </pre>
    </div>
  )
}
