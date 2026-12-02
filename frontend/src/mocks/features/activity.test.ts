import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../../api/client'
import type { Activity } from '../../api/types'
import { parseActivityQuery } from '../../lib/activityQuery'
import { seedActivity } from './activity'

const query = (search: string) => parseActivityQuery(new URLSearchParams(search))

describe('activity mock', () => {
  // The seeded rows are from 2026-10-09: the default seven-day range holds them at this time.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-10T00:00:00Z') })
  })
  afterEach(() => vi.useRealTimers())

  it('filters on a facet of a selected kind', async () => {
    const page = await api.listActivity(query('kind=render&facet.slug=box'))
    expect(page.items.map((r) => r.id)).toEqual(['render:r1'])
  })

  it('lists a print and an imported print, a week before the rest, whose records the mocks hold', async () => {
    const page = await api.listActivity(query('from=now-30d'))
    const run = page.items.find((r) => r.kind === 'print_run')
    const imported = page.items.find((r) => r.kind === 'print_auto_import')
    expect(run?.source_id).toBeTruthy()
    expect((await api.getPrintRun(run!.source_id!)).result?.sliced_library_file_id).not.toBeNull()
    expect(await api.getPrint(imported!.detail['archive_id'] as number)).toMatchObject({ archive_id: 35 })
    const week = await api.listActivity(query(''))
    expect(week.items.map((r) => r.kind)).not.toContain('print_run')
  })

  it('answers 400 for a facet no selected kind declares', async () => {
    const error = await api.listActivity(query('facet.slug=box')).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(400)
  })

  it('pages with an opaque cursor and answers 400 bad-cursor for garbage', async () => {
    const first = await api.listActivity(query(''), { limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.next_cursor).not.toBeNull()
    const second = await api.listActivity(query(''), { cursor: first.next_cursor, limit: 2 })
    expect(second.items).toHaveLength(2)
    expect(second.next_cursor).toBeNull()
    const error = await api.listActivity(query(''), { cursor: '5' }).catch((e: unknown) => e)
    expect((error as ApiError).status).toBe(400)
    expect((error as ApiError).problem.type).toMatch(/bad-cursor$/)
  })

  it('filters one subject under either spelling, as the backend keys it (#3944 review)', async () => {
    const output = 'a'.repeat(32)
    const at = (subject: string): Activity => ({
      id: `render:${subject}`, kind: 'render', status: 'succeeded', title: subject, subject,
      principal: 'browser', session: null, via_tool: null, parent_id: null, detail: {},
      created_at: '2026-10-09T10:00:00Z', updated_at: '2026-10-09T10:00:00Z', finished_at: null,
    })
    seedActivity([at('library-5'), at('library:5'), at(output), at(`output:${output}`), at('box')])
    const ids = async (subject: string) =>
      (await api.listActivity(query(`subject=${subject}`))).items.map((r) => r.id).sort()
    expect(await ids('library:5')).toEqual(['render:library-5', 'render:library:5'])
    expect(await ids('library-5')).toEqual(['render:library-5', 'render:library:5'])
    expect(await ids(`output:${output}`)).toEqual([`render:${output}`, `render:output:${output}`])
    expect(await ids('box')).toEqual(['render:box'])
  })

  it('answers 422 for a bad status or limit', async () => {
    const status = await api.listActivity(query('status=bogus')).catch((e: unknown) => e)
    expect((status as ApiError).status).toBe(422)
    const limit = await api.listActivity(query(''), { limit: 0 }).catch((e: unknown) => e)
    expect((limit as ApiError).status).toBe(422)
  })
})
