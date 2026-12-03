import { useState } from 'react'

/**
 * The query box's text on a list whose filters live in the URL. `key` is the URL's query as
 * it stands and `fromUrl` the text it reads as. While the URL is the one the typing produced,
 * or the one it was typed on until the navigation lands (the router applies it as a
 * transition, after the text), the box shows the text as typed: a half-typed `status:`
 * filters nothing, and the caret stays. Any other URL (a link, Back to the query typed on,
 * Clear) shows `fromUrl`.
 */
export function useQueryText(key: string, fromUrl: string) {
  const [typed, setTyped] = useState<{ text: string; from: string; key: string } | null>(null)
  // The navigation landed: from here on the URL typed on is another query, which Back reaches.
  if (typed !== null && typed.key === key && typed.from !== key) setTyped({ ...typed, from: key })
  const held = typed !== null && (typed.key === key || typed.from === key)
  return {
    text: held ? typed.text : fromUrl,
    /** The person typed `text`, which makes the URL `next`. */
    typed: (text: string, next: string) => setTyped({ text, from: key, key: next }),
    /** The page set the filters itself (Clear, a view): the box shows the URL's text. */
    reset: () => setTyped(null),
    /** Another control (the time range, a layout toggle) makes the URL `next`; the typed text stays. */
    keep: (next: string) => setTyped((t) => (t && (t.key === key || t.from === key) ? { text: t.text, from: key, key: next } : null)),
  }
}
