import { describe, expect, it } from 'vitest'
import type { Settings } from '../../api/types'
import { mockSettings } from '../../mocks/handlers'
import { baseline, extraSpecs, fieldsOf, isProblem, kindRows, kindsValue, ofLimit, rowsValue, storeChoice, toPatchValue } from './values'

const settings = mockSettings()

describe('settings values', () => {
  it('turns retention days into seconds, empty into null, and refuses under a day', () => {
    expect(toPatchValue('print_run_retention_seconds', '2', settings)).toBe(172800)
    expect(toPatchValue('print_run_retention_seconds', '', settings)).toBeNull()
    expect(toPatchValue('print_run_retention_seconds', '0.5', settings)).toEqual({
      problem: 'Enter 1 to 3650 days, or leave it empty to keep every one.',
    })
  })
  it('saves an empty camera retention as null, which keeps all footage (#7333)', () => {
    for (const name of ['camera_footage_retention_seconds', 'camera_print_video_retention_seconds'] as const) {
      expect(toPatchValue(name, '', settings)).toBeNull()
      expect(toPatchValue(name, '172800', settings)).toBe(172800)
      expect(toPatchValue(name, '3600', settings)).toEqual({
        problem: 'Enter at least 86400 seconds (a day), or leave it empty to keep all footage.',
      })
      expect(fieldsOf('printing', settings)).toContain(name)
    }
    expect(baseline({ ...settings, camera_footage_retention_seconds: null }, 'camera_footage_retention_seconds')).toBe('')
  })
  it('reads an empty follow list as "none" and a missing one as empty', () => {
    expect(baseline({ ...settings, activity_follow: [] }, 'activity_follow')).toBe('none')
    expect(baseline({ ...settings, activity_follow: null }, 'activity_follow')).toBe('')
  })
  it('lists a section’s hand-laid fields first, then its runtime ones', () => {
    expect(fieldsOf('connection', settings)).toEqual([
      'bambuddy_url',
      'bambuddy_web_urls',
      'bambuddy_api_key',
      'bambuddy_render_api_key',
    ])
    expect(fieldsOf('server-address', settings)).toEqual(['public_url', 'device_away_url'])
    expect(fieldsOf('fonts', settings)).toEqual(['google_fonts_api_key', 'fonts_catalogue_ttl'])
  })
  it('puts an env-seeded field with no control in Diagnostics (#322)', () => {
    const extra = { ...settings, sources: { ...settings.sources, made_up_knob: 'env' } } as Settings
    expect(fieldsOf('diagnostics', extra)).toContain('made_up_knob')
  })
  it('gives every env-seeded field a section of its own, so Diagnostics holds only the log level (#9591)', () => {
    expect(extraSpecs(settings).map((spec) => spec.name)).toEqual([])
    expect(fieldsOf('diagnostics', settings)).toEqual(['log_level'])
  })
  it('keeps a field that a component saves on its own out of Diagnostics (#9591)', () => {
    const seeded = {
      ...settings,
      sources: { ...settings.sources, storefront_materials: 'env', storefront_requests_enabled: 'env' },
    } as Settings
    expect(extraSpecs(seeded).map((spec) => spec.name)).toEqual([])
    expect(fieldsOf('storefront', seeded)).not.toContain('storefront_requests_enabled')
  })
  it('edits the event kinds as rows of a prefix and seconds, and refuses a bad row (#9626)', () => {
    expect(
      baseline({ ...settings, event_log_retention_kinds: { 'job.progress': 0, job: 3600 } }, 'event_log_retention_kinds'),
    ).toBe('job=3600\njob.progress=0')
    expect(toPatchValue('event_log_retention_kinds', 'job=3600\njob.progress=0', settings)).toEqual({
      job: 3600,
      'job.progress': 0,
    })
    expect(toPatchValue('event_log_retention_kinds', '', settings)).toEqual({})
    for (const raw of ['job', 'job=', 'job=-1', 'job=x', 'Job=1', 'job.=1', 'job=1\njob=2']) {
      expect(isProblem(toPatchValue('event_log_retention_kinds', raw, settings)), raw).toBe(true)
    }
  })
  it('keeps half-typed rows and drops empty ones (#9626)', () => {
    expect(kindRows('job=60\njob.progress')).toEqual([
      { prefix: 'job', seconds: '60' },
      { prefix: 'job.progress', seconds: '' },
    ])
    expect(rowsValue([{ prefix: ' job ', seconds: '60' }, { prefix: '', seconds: '' }])).toBe('job=60')
    expect(kindsValue({})).toBe('')
  })
  it('says a prefix typed with "=" is not a kind, not that its seconds are wrong (#9668)', () => {
    const raw = rowsValue([{ prefix: 'job=x', seconds: '5' }])
    expect(kindRows(raw)).toEqual([{ prefix: 'job=x', seconds: '5' }])
    expect(toPatchValue('event_log_retention_kinds', raw, settings)).toEqual({
      problem: '"job=x" is not a kind: use lowercase words joined by dots, such as job.progress.',
    })
  })
  it('shows an object-valued fallback field as JSON and saves it parsed (#9626)', () => {
    const extra = {
      ...settings,
      sources: { ...settings.sources, made_up_map: 'env' },
      made_up_map: { a: 1 },
    } as unknown as Settings
    const spec = extraSpecs(extra).find((s) => s.name === ('made_up_map' as never))
    expect(spec?.kind).toBe('json')
    expect(baseline(extra, 'made_up_map' as never)).not.toContain('[object Object]')
    expect(toPatchValue('made_up_map' as never, '{"a": 2}', extra)).toEqual({ a: 2 })
    expect(isProblem(toPatchValue('made_up_map' as never, '{a', extra))).toBe(true)
  })
  it('chooses the S3 store only once it is saved, and never the Bambuddy library (#7257)', () => {
    const s3 = (n: string) => (n === 'store_backend' ? 's3' : '')
    expect(storeChoice(settings, s3).backend).toBe('local')
    const saved = {
      ...settings,
      store_s3_endpoint: 'https://s3.test',
      store_s3_bucket: 'outputs',
      store_s3_access_key_id: 'key',
      has_store_s3_secret_access_key: true,
    }
    expect(storeChoice(saved, s3).backend).toBe('s3')
    const bambuddy = { ...saved, bambuddy_url: 'https://b.test', library_folder_id: 3 }
    expect(storeChoice(bambuddy, (n) => (n === 'store_backend' ? 'bambuddy' : '3')).backend).toBe('local')
  })
  it('says a limit of 0 is none', () => {
    expect(ofLimit('3', 0, String)).toBe('3 (no limit)')
    expect(ofLimit('3', 10, String)).toBe('3 of 10')
  })
})
