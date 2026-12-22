import type { InputField } from './flowInputs'

/** What a person calls each kind a code names (`codes/resolve.py` `PREFIXES`). */
const KIND_WORD: Record<string, string> = { location: 'place', spool: 'spool', spool_type: 'type', item: 'item', item_kind: 'kind', unit: 'unit' }
const PREFIX_KIND: Record<string, string> = { L: 'location', S: 'spool', T: 'spool_type', I: 'item', K: 'item_kind', U: 'unit' }
// "a unit", "an item": a word that starts with a u here sounds like "you".
const article = (word: string) => (/^[aeio]/i.test(word) ? 'an' : 'a')
const wordOf = (kind: string) => KIND_WORD[kind] ?? kind

/** A code as the server writes it (`codes/parse.py` `parse_code`, then `format_code`): `s03` is `S-3`. Text that is no code stays as it is, upper case. */
export function canonicalCode(text: string): string {
  const upper = text.trim().toUpperCase()
  const found = /^([A-Z])-?([0-9]{1,10})$/.exec(upper)
  return found ? `${found[1]}-${Number(found[2])}` : upper
}

/**
 * #8550 — why a thing of `kind` does not fit a field that expects `expects`, in words that name
 * what the field wants: "L-29 is a place; this field wants spool S-36". `subject` is its code, or
 * "This label" for a spool label that holds no code. The field's own `expects` come from the
 * task's schema, so naming them tells the person nothing the screen does not already hold.
 */
export function refusal(subject: string, kind: string, expects: InputField['expects']): string {
  const word = wordOf(kind)
  const wanted = [
    ...(expects?.kinds ?? []).map((one) => `${article(wordOf(one))} ${wordOf(one)}`),
    ...(expects?.codes ?? []).map(canonicalCode).map((code) => {
      const of = PREFIX_KIND[code[0]!]
      return of ? `${wordOf(of)} ${code}` : code
    }),
  ]
  return `${subject} is ${article(word)} ${word}; this field wants ${wanted.join(' or ')}`
}

/**
 * Why a resolved code does not fit what the field expects, or null. The server's rule
 * (`tasks/answer_check.py` `_accepts`): the code (as `canonicalCode` writes it) is one of `codes`, or its
 * kind is one of `kinds`, or the field names neither.
 */
export function misfit(found: { kind: string; code: string }, expects: InputField['expects']): string | null {
  const kinds = expects?.kinds ?? []
  const codes = (expects?.codes ?? []).map(canonicalCode)
  if (kinds.length === 0 && codes.length === 0) return null
  if (codes.includes(canonicalCode(found.code)) || kinds.includes(found.kind)) return null
  return refusal(canonicalCode(found.code), found.kind, expects)
}
