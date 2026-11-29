import { toInputs, type InputField, type InputValues } from './flowInputs'
import { parseRead } from './scanRead'
import { scanSearchQuery, searchesSpools } from './scanSearch'

/**
 * #8787 — whether a read that matched `field` sends the answer by itself. The field does not
 * opt out (`"x-sb-autosubmit": false`), the form has no confirm button (that button is its own
 * Send), and with the read in `values` every required field is filled and every value parses.
 */
export function autoSends(fields: readonly InputField[], values: InputValues, field: InputField): boolean {
  if (field.autosubmit === false) return false
  if (fields.some((one) => one.widget === 'confirm')) return false
  return Object.keys(toInputs([...fields], values, { answer: true }).errors).length === 0
}

/** Whether a field that expects `expects` can take a spool, so a read with no match opens the spool picker. */
export function takesSpools(expects: InputField['expects']): boolean {
  const kinds = expects?.kinds ?? []
  const codes = expects?.codes ?? []
  if (kinds.length === 0 && codes.length === 0) return true
  return kinds.includes('spool') || codes.some((code) => parseRead(code)?.kind === 'spool')
}

/**
 * The spool picker's search for a read with no match: the code it holds (`S-99` from a label's
 * address), else its text (a maker's barcode searches `gtin`). `alone` is true only for a text
 * that is no ScadBuddy code: then one matching spool is picked by itself, as #8372 does. A code
 * such as `S-99` also matches `S-990`, so the person picks from that list.
 */
export function pickerSearch(text: string): { search: string; alone: boolean } {
  const read = parseRead(text)
  if (read) return { search: 'code' in read ? read.code : '', alone: false }
  return { search: scanSearchQuery(text), alone: searchesSpools(text) }
}
