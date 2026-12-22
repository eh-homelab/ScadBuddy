import { type ReactNode, useRef, useState } from 'react'
import { AppLink } from '../../components/AppLink'
import { Button } from '@/components/ui/button'
import { COPY_LABELS, type CopyState, copyHiddenText, copyState } from '../../lib/clipboard'
import { type Json, parseJson, prettyJson } from './json'
import { JsonTree } from './JsonTree'
import { type ImageBase, safeHttpUrl, safeImageSrc } from '../../lib/safeUrl'
import { parseBlocks } from './markdownBlocks'

/**
 * A deliberately small Markdown renderer for assistant replies: paragraphs, `#`–`###`
 * headings, `-`/`*`/`1.` lists, fenced code (a block marked `json` that parses as a JSON object or
 * array, or an unmarked one that parses as an object or a list of objects, is laid out as `JsonTree`
 * with a Copy button when laying it out keeps what was written, #886), GFM tables (#820), and inline `code`,
 * **bold**, *italic*, [links](https://…) and ![images](/api/v1/…, data:image/…). The repo has no
 * Markdown renderer to reuse and a full one is a lot of bundle for chat text.
 *
 * It builds React elements — never HTML strings — so model output cannot inject
 * markup, links render only for http(s) URLs (`safeHttpUrl`; one to ScadBuddy's own
 * origin is shown on the host the user is on, `AppLink`, #6232), and images only for
 * ScadBuddy's own API paths and inline `data:` images (`safeImageSrc`), so a render
 * view the agent checked can be shown while untrusted text never makes the browser
 * fetch another host; any other image is its alt text. Given a `base` (the model a
 * README belongs to, #951), a relative image such as `thumbnail.png` resolves to that
 * model's image route; without one (agent chat) it stays alt text. It tolerates the
 * half-finished text of a stream: an unclosed fence is code to the end, and an
 * unclosed `**` is plain text until its partner arrives.
 */
export function Markdown({ text, base }: { text: string; base?: ImageBase }) {
  // data-markdown: prose a page renders is never its title (usePageTitle, #3392).
  return (
    <div data-markdown="" className="space-y-2 break-words">
      {blocks(text, base)}
    </div>
  )
}

function blocks(text: string, base: ImageBase | undefined): ReactNode[] {
  return parseBlocks(text).map((block, i) => {
    switch (block.kind) {
      case 'code': {
        const parsed = block.lang.toLowerCase() === 'json' ? faithfulJson(block.body) : block.lang === '' ? unmarkedJson(block.body) : undefined
        if (parsed) return <JsonCode key={i} json={parsed.json} />
        return (
          <pre
            key={i}
            className="overflow-x-auto rounded-[6px] border border-line bg-bg px-2.5 py-2 font-mono text-[12px]"
          >
            <code data-lang={block.lang || undefined}>{block.body}</code>
          </pre>
        )
      }
      case 'heading': {
        const Tag = (['h3', 'h4', 'h5'] as const)[block.level - 1] ?? 'h5'
        return (
          <Tag key={i} className="text-[13px] font-semibold">
            {inline(block.text, base)}
          </Tag>
        )
      }
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul'
        return (
          <Tag key={i} className={`space-y-0.5 pl-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}>
            {block.items.map((item, j) => (
              <li key={j}>{inline(item, base)}</li>
            ))}
          </Tag>
        )
      }
      case 'para':
        return <p key={i}>{inline(block.text, base)}</p>
      case 'table':
        return (
          <div key={i} className="overflow-x-auto">
            <table className="border-collapse text-[12px]">
              <thead>
                <tr>
                  {block.header.map((cell, c) => (
                    <th
                      scope="col"
                      key={c}
                      style={{ textAlign: block.align[c] ?? undefined }}
                      className="border border-line bg-surface-3 px-2 py-1 font-semibold"
                    >
                      {inline(cell, base)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c} style={{ textAlign: block.align[c] ?? undefined }} className="border border-line px-2 py-1">
                        {inline(cell, base)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
    }
  })
}

// A link's address may hold one level of parentheses (https://host/a_(b)), as the app's
// `app/ScadBuddy/TaskText.cs`. Emphasis takes a link or an image inside it only whole, an
// image with an empty alt too (`LINK` allows empty brackets), so a `_` or `*` in the address
// does not end it, and an emphasis mark that never closes cannot end inside a link.
const ADDRESS = String.raw`(?:[^()\s]|\([^()\s]*\))+`
const LINK = String.raw`\[[^\]]*\]\(${ADDRESS}\)`
const emphasised = (not: string) => String.raw`(?:${LINK}|(?!${LINK})[^${not}])`

// One alternation, leftmost match wins: code first so `**` inside backticks stays literal,
// and an image's `!` starts one character before the `[` a link would match.
const INLINE = new RegExp(
  [
    '`([^`]+)`',
    String.raw`\*\*(${emphasised('*')}+)\*\*`,
    String.raw`\*(${emphasised(String.raw`*\s`)}${emphasised('*')}*)\*`,
    String.raw`_(${emphasised(String.raw`_\s`)}${emphasised('_')}*)_`,
    String.raw`\[([^\]]+)\]\((${ADDRESS})\)`,
    String.raw`!\[([^\]]*)\]\((${ADDRESS})\)`,
  ].join('|'),
  'g',
)

function inline(text: string, base: ImageBase | undefined): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(INLINE)) {
    const at = m.index
    if (at > last) out.push(text.slice(last, at))
    const key = `${at}`
    if (m[1] !== undefined) {
      out.push(
        <code key={key} className="rounded bg-surface-3 px-1 font-mono text-[12px]">
          {m[1]}
        </code>,
      )
    } else if (m[2] !== undefined) {
      out.push(<strong key={key}>{inline(m[2], base)}</strong>)
    } else if (m[3] !== undefined || m[4] !== undefined) {
      out.push(<em key={key}>{inline(m[3] ?? m[4] ?? '', base)}</em>)
    } else if (m[8] !== undefined) {
      const src = safeImageSrc(m[8], base)
      out.push(
        src ? (
          <img
            key={key}
            src={src}
            alt={m[7] ?? ''}
            loading="lazy"
            className="inline-block max-h-80 max-w-full rounded-[6px] border border-line bg-bg align-middle"
          />
        ) : (
          <span key={key}>{m[7]}</span>
        ),
      )
    } else {
      const href = safeHttpUrl(m[6])
      out.push(
        href ? (
          <AppLink key={key} href={href} target="_blank" rel="noreferrer noopener" className="text-primary underline">
            {m[5]}
          </AppLink>
        ) : (
          <span key={key}>{m[5]}</span>
        ),
      )
    }
    last = at + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/**
 * A block's JSON, only when laying it out again keeps what was written: the text, less the space
 * between tokens, is the parsed value's `JSON.stringify`. An integer past 2^53, `1.0`, `1e2`, an
 * escaped character, a duplicate key or a key that reads as an index would change, so such a block
 * is shown as written.
 */
function faithfulJson(body: string): { json: Json } | undefined {
  const parsed = parseJson(body)
  return parsed && withoutSpace(body) === JSON.stringify(parsed.json) ? parsed : undefined
}

/** JSON text with the space between its tokens taken out; a string's own space is kept. */
function withoutSpace(text: string): string {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') {
      out += c
    }
  }
  return out
}

/**
 * An unmarked block's JSON: an object, or a list of objects. A plain list such as `[10, 20, 5]`
 * is as likely an OpenSCAD vector, so it stays as it was written.
 */
function unmarkedJson(body: string): { json: Json } | undefined {
  const parsed = faithfulJson(body)
  if (!parsed || parsed.json === null || typeof parsed.json !== 'object') return undefined
  if (!Array.isArray(parsed.json)) return parsed
  const items = parsed.json
  return items.length > 0 && items.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item)) ? parsed : undefined
}

/** A fenced block that parses as JSON (#886): pretty-printed, highlighted and folded, with Copy. */
function JsonCode({ json }: { json: Json }) {
  const pretty = prettyJson(json) ?? ''
  const box = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState<CopyState>('idle')
  return (
    <div ref={box} className="rounded-[6px] border border-line bg-bg">
      <div className="flex justify-end px-2.5 pt-1">
        <Button
          type="button"
          variant="link"
          size="xs"
          className="h-auto px-0 text-[11px] text-muted-foreground"
          aria-label="Copy JSON"
          onClick={() => {
            void copyHiddenText(pretty, box.current).then((done) => setCopied(copyState(done)))
          }}
        >
          {COPY_LABELS[copied]}
        </Button>
      </div>
      <pre className="overflow-x-auto px-2.5 pb-2 font-mono text-[12px] break-words whitespace-pre-wrap">
        <code data-lang="json">
          <JsonTree value={json} />
        </code>
      </pre>
    </div>
  )
}
