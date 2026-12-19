import { safeHttpUrl } from './safeUrl'

/**
 * #9457 — an HMS code's two written forms. A 16-digit code (`050002000003000A`, with or
 * without `_` between its groups) is `{code}` `0500_0200_0003_000A` and `{short}` `0x3000a`,
 * its low 32 bits as Bambu's short form writes them. Any other code is both, as given.
 */
export function hmsCodeForms(code: string): { code: string; short: string } {
  const text = code.trim()
  const digits = text.replace(/^HMS_/i, '').replaceAll('_', '').toUpperCase()
  if (!/^[0-9A-F]{16}$/.test(digits)) return { code: text, short: text }
  return {
    code: digits.match(/.{4}/g)!.join('_'),
    short: `0x${parseInt(digits.slice(8), 16).toString(16)}`,
  }
}

/** The search for one HMS code from the `hms_search_url_template` setting; null with no template or a URL that is not http(s). */
export function hmsSearchUrl(template: string | null | undefined, code: string): string | null {
  if (!template || !code.trim()) return null
  const forms = hmsCodeForms(code)
  return safeHttpUrl(
    template.replaceAll('{code}', encodeURIComponent(forms.code)).replaceAll('{short}', encodeURIComponent(forms.short)),
  )
}
