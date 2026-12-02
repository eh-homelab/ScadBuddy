import type { PropertyValue } from '../../entities/api'

/** #8470 — the keys a scanned code can be added as (`SaveCode`), and the value each key takes. */

/** A key a code can be saved as: a text key, or a list key that the code joins. */
export interface KeyChoice {
  key: string
  list: boolean
}

/** The keys offered after the spool's own: a spool label's barcode and part number (#8470 R8). */
const LABEL_KEYS = ['gtin', 'mpn']
const ACRONYMS: Record<string, string> = { gtin: 'GTIN', mpn: 'MPN', asin: 'ASIN', sku: 'SKU', ean: 'EAN', upc: 'UPC' }

/** A property key: `^[a-z][a-z0-9_]{0,63}$`, as the server checks it. */
export const PROPERTY_KEY = /^[a-z][a-z0-9_]{0,63}$/

/** How the page names a key: `lot_number` is "Lot number", `gtin` is "GTIN". */
export function keyLabel(key: string): string {
  const text = key
    .split('_')
    .map((word) => ACRONYMS[word] ?? word)
    .join(' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The first type of a key's subschema that is not `null`. */
function typeOf(sub: unknown): string | null {
  if (!sub || typeof sub !== 'object') return null
  const named = ([] as unknown[]).concat((sub as { type?: unknown }).type ?? []).find((one) => one !== 'null')
  return typeof named === 'string' ? named : null
}

/** A schema's keys that hold a text or a list of texts: a code is text, never a number or a yes/no. */
export function textKeys(schema: Record<string, unknown>): KeyChoice[] {
  const properties = schema.properties && typeof schema.properties === 'object' ? (schema.properties as Record<string, unknown>) : {}
  const found: KeyChoice[] = []
  for (const [key, sub] of Object.entries(properties)) {
    const type = typeOf(sub)
    if (type === 'string') found.push({ key, list: false })
    else if (type === 'array') {
      const items = typeOf((sub as { items?: unknown }).items)
      if (items === null || items === 'string') found.push({ key, list: true })
    }
  }
  return found
}

/** The spool's text keys, then `gtin` and `mpn` typed as the spool type's schema types them. */
export function keyChoices(spoolSchema: Record<string, unknown>, typeSchema: Record<string, unknown>): KeyChoice[] {
  const own = textKeys(spoolSchema)
  const typeKeys = textKeys(typeSchema)
  const more = LABEL_KEYS.filter((key) => !own.some((one) => one.key === key)).map((key) => typeKeys.find((one) => one.key === key) ?? { key, list: key === 'gtin' })
  return [...own, ...more]
}

/** A key the offered keys type, else a text key. */
export function choiceFor(key: string, choices: readonly KeyChoice[]): KeyChoice {
  return choices.find((one) => one.key === key) ?? { key, list: false }
}

/** A code in the form equal codes share: 8 to 14 digits as GTIN-14, any other text in lower case (#8372). */
const sameForm = (text: string) => (/^\d{8,14}$/.test(text) ? text.padStart(14, '0') : text.toLowerCase())

/** The value a key takes when `code` is added to its value `now`: a list gets the code once; a text becomes the code. */
export function valueWith(now: PropertyValue | undefined, code: string, list: boolean): PropertyValue {
  if (!list) return code
  const items = Array.isArray(now) ? now : typeof now === 'string' && now.trim() ? [now] : []
  return items.some((one) => sameForm(one) === sameForm(code)) ? items : [...items, code]
}

/** Whether the value `now` already holds `code`. */
export function holds(now: PropertyValue | undefined, code: string): boolean {
  if (Array.isArray(now)) return now.some((one) => sameForm(one) === sameForm(code))
  return typeof now === 'string' && sameForm(now) === sameForm(code)
}
