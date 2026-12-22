import { type ReactNode, useState } from 'react'
import { type Json, tokenClass } from './json'

/** An object or array this deep below the top starts folded. */
export const FOLD_DEPTH = 3
/** An object or array below the top with more entries than this starts folded. */
export const FOLD_ENTRIES = 25

/**
 * #886 — a JSON value laid out as `prettyJson` prints it (2-space indentation, one token class per
 * kind), each object and array with a button that folds it to one line. One at `FOLD_DEPTH` or
 * with more than `FOLD_ENTRIES` entries starts folded; the top one never does. Opened all the way,
 * its text is `prettyJson`'s: the button's arrow is CSS content, outside the text.
 */
export function JsonTree({ value }: { value: Json }) {
  return <>{node(value, 0, null)}</>
}

function node(value: Json, depth: number, name: string | null): ReactNode {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return <span className={tokenClass(text, false)}>{text}</span>
  }
  const array = Array.isArray(value)
  const entries: [string | null, Json][] = array ? value.map((v) => [null, v]) : Object.entries(value)
  if (entries.length === 0) return array ? '[]' : '{}'
  // Keyed by kind, so a value that turns from a list into an object (or back) drops the fold the person chose.
  return <Folding key={array ? 'array' : 'object'} entries={entries} array={array} depth={depth} name={name} />
}

function Folding({ entries, array, depth, name }: { entries: [string | null, Json][]; array: boolean; depth: number; name: string | null }) {
  // Until the person folds or opens it, a container follows its size, so a result that grows past FOLD_ENTRIES
  // while it streams folds as it would have on its first render.
  const [chosen, setChosen] = useState<boolean | null>(null)
  const open = chosen ?? (depth === 0 || (depth < FOLD_DEPTH && entries.length <= FOLD_ENTRIES))
  const n = entries.length
  const count = array ? `${n} ${n === 1 ? 'item' : 'items'}` : `${n} ${n === 1 ? 'key' : 'keys'}`
  const what = name ?? (array ? 'list' : 'object')
  const pad = '  '.repeat(depth + 1)
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${open ? 'Fold' : 'Open'} ${what}, ${count}`}
        onClick={() => setChosen(!open)}
        className={`mr-0.5 inline-block w-3 cursor-pointer text-faint hover:text-ink focus-visible:outline-2 focus-visible:outline-ring ${open ? "before:content-['▾']" : "before:content-['▸']"}`}
      />
      {array ? '[' : '{'}
      {open ? (
        <>
          {'\n'}
          {entries.map(([key, child], i) => (
            <span key={key ?? i}>
              {pad}
              {key !== null && (
                <>
                  <span className={tokenClass('', true)} data-token="key">
                    {JSON.stringify(key)}
                  </span>
                  {': '}
                </>
              )}
              {node(child, depth + 1, key ?? `item ${i + 1}`)}
              {i < n - 1 ? ',' : ''}
              {'\n'}
            </span>
          ))}
          {'  '.repeat(depth)}
        </>
      ) : (
        <span className="text-faint"> … {count} </span>
      )}
      {array ? ']' : '}'}
    </>
  )
}
