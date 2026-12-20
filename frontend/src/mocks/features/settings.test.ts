import { describe, expect, it } from 'vitest'
import { api, type ApiError } from '../../api/client'

// #10939 — the mock refuses what `core/settings.py` refuses, so a mocked save fails where prod's does.
describe('settings mock: hms_search_url_template', () => {
  const save = (value: string) =>
    api.putSettings({ hms_search_url_template: value }).catch((e: unknown) => e as ApiError)

  it.each([
    ['no host', 'https:///?q={code}'],
    ['whitespace', 'https://s.lan/?q={code} hms'],
    ['not http(s)', 'javascript:{code}'],
  ])('refuses a template with %s, as the API does', async (_, value) => {
    const refused = await save(value)
    expect((refused as ApiError).status).toBe(422)
    const { errors } = (refused as ApiError).problem as { errors?: { msg: string }[] }
    expect(errors?.[0]?.msg).toBe(
      `Value error, SCADBUDDY_HMS_SEARCH_URL_TEMPLATE must be an http(s) URL, not '${value}'`,
    )
  })

  it('keeps an http(s) template with a host and a place for the code', async () => {
    const saved = await save('https://wiki.lan/hms/{short}')
    expect(saved).toMatchObject({ hms_search_url_template: 'https://wiki.lan/hms/{short}' })
  })

  it('stores a blank template as no template, as the API does (#10982)', async () => {
    const saved = await save('  ')
    expect(saved).toMatchObject({ hms_search_url_template: null, sources: { hms_search_url_template: 'cleared' } })
  })
})
