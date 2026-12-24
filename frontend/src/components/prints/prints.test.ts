import { describe, expect, it } from 'vitest'
import { prints } from '../../mocks/fixtures'
import type { ScadBuddyJob } from '../../api/types'
import { HISTORY_PATH, coverSlides, lanPrintsActivityPath, libraryPrintsPath, printPath, queueItemPath, scadbuddyJobPath } from './prints'

describe('coverSlides (#2355)', () => {
  it('opens the cover whole, not the card’s small copy of it', () => {
    const done = prints.find((print) => print.archive_id === 35)!
    expect(done.cover?.url).toContain('size=card')
    expect(coverSlides(done)).toEqual([
      expect.objectContaining({ src: '/api/v1/prints/35/photos/finish_20260927_015703_93372185.jpg' }),
    ])
  })
})

describe('scadbuddyJobPath (#3743)', () => {
  const job = (fields: Partial<ScadBuddyJob>): ScadBuddyJob => ({
    subject: 'output:luna-0002',
    output_id: 'luna-0002',
    library_file_id: null,
    slug: 'keychain',
    run_id: 'run-luna-2',
    archive_id: null,
    matched_by: 'queue_item',
    plate: null,
    sliced_library_file_id: null,
    ...fields,
  })

  it('opens the print once Bambuddy archived it', () => {
    expect(scadbuddyJobPath(job({ archive_id: 35 }))).toBe('/history/35')
  })

  it('opens its queue item page until then, for a queue item (#3744)', () => {
    expect(scadbuddyJobPath(job({}), 259)).toBe('/history/queue/259')
    expect(scadbuddyJobPath(job({ archive_id: 35 }), 259)).toBe('/history/35')
  })

  it("opens the output's page until then, for a job with no queue item", () => {
    expect(scadbuddyJobPath(job({}))).toBe('/edit/luna-0002')
  })

  it("opens a library file's page in the Library", () => {
    expect(
      scadbuddyJobPath(job({ subject: 'library:1630', output_id: null, slug: null, library_file_id: 1630 })),
    ).toBe('/library?file=1630')
  })

  it('opens History for a job that names neither', () => {
    expect(scadbuddyJobPath(job({ subject: 'other:1', output_id: null, slug: null }))).toBe('/history')
  })
})

// #9561 — the print pages live under History.
describe('the History paths', () => {
  it('puts a print, a queue item and a library file\'s prints under /history', () => {
    expect(HISTORY_PATH).toBe('/history')
    expect(printPath(35)).toBe('/history/35')
    expect(queueItemPath(260)).toBe('/history/queue/260')
    expect(libraryPrintsPath(89)).toBe('/history?file=89')
  })
})

describe('lanPrintsActivityPath', () => {
  it('lists every such print, not only the last seven days', () => {
    const params = new URLSearchParams(lanPrintsActivityPath('model:name-keychain').split('?')[1])
    expect(Object.fromEntries(params)).toEqual({ kind: 'print_auto_import', subject: 'model:name-keychain', from: 'now-5y' })
  })
})
