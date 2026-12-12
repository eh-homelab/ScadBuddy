/**
 * A name's key, as `backend/scadbuddy/filament/catalog.py` `catalog_key` makes it: `+` read
 * as `PLUS`, then its letters and digits, upper case. A character that upper-cases to two
 * (`ß`) stays as it is.
 */
export function catalogKey(name: string): string {
  let key = ''
  for (const char of name.replaceAll('+', 'PLUS')) {
    if (!/[\p{L}\p{N}]/u.test(char)) continue
    const upper = char.toUpperCase()
    key += upper.length === 1 ? upper : char
  }
  return key
}
