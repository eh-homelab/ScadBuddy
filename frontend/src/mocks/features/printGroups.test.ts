import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '../../api/client'
import { listPrintGroupCopies, listPrintGroups } from '../../api/printGroups'
import { outputs } from '../fixtures'
import { setPrintGroupsServed } from './printGroups'
import { PRINT_QUEUE, QUEUE_ITEM_ONLY, setPrintQueue } from './printQueue'

// #9561 — the stacks mock answers as Go's `internal/printgroups` does, from the mock prints
// (archives 35 and 36 of Reagan, 37 of Nova printing, 38 of Workshop deleted) and, once
// the queue holds it, the pending queue item linked to Reagan.

const [reagan, nova, workshop] = outputs as [(typeof outputs)[number], (typeof outputs)[number], (typeof outputs)[number]]

describe('the print groups mock (#9561)', () => {
  afterEach(() => {
    setPrintGroupsServed(true)
    setPrintQueue(PRINT_QUEUE)
  })

  it("groups the mock prints by file and by family, and lists one group's copies", async () => {
    const byFile = await listPrintGroups({}, 'file')
    expect(byFile.served).toBe(true)
    // Newest activity first: Nova's print, Reagan's, then the deleted archive's link.
    expect(byFile.items.map((group) => group.key)).toEqual([
      `file:output:${nova.id}`,
      `file:output:${reagan.id}`,
      `file:output:${workshop.id}`,
    ])
    const stack = byFile.items.find((group) => group.key === `file:output:${reagan.id}`)!
    expect(stack).toMatchObject({ level: 'file', name: 'Reagan', slug: 'name-keychain', output_id: reagan.id })
    expect(stack.counts).toMatchObject({ total: 2, done: 1, failed: 1, cancelled: 0, printing: 0, queued: 0, unknown: 0 })
    expect(stack.counts.success_percent).toBe(50)
    expect(stack.counts.average_seconds).toBe(6437)
    expect(stack.printers).toEqual([
      { printer: null, printer_id: 1, printer_name: '3DP-31B-598', done: 1, failed: 1, printing: false },
    ])
    // The deleted archive's outcome is not ScadBuddy's to know.
    const deleted = byFile.items.find((group) => group.key === `file:output:${workshop.id}`)!
    expect(deleted.counts).toMatchObject({ total: 1, unknown: 1, success_percent: null, average_seconds: null, filament_grams: null })

    const byFamily = await listPrintGroups({}, 'family')
    expect(byFamily.items.map((group) => [group.key, group.counts.total])).toEqual([['family:name-keychain', 4]])
    expect(byFamily.items[0]!.name).toBe('Name Keychain')

    const copies = await listPrintGroupCopies(stack.key, {})
    expect(copies.items.map((copy) => [copy.archive_id, copy.status])).toEqual([
      [35, 'completed'],
      [36, 'failed'],
    ])
  })

  it('counts a pending item a ScadBuddy run queued as a queued copy, newest', async () => {
    setPrintQueue(QUEUE_ITEM_ONLY)
    const byFile = await listPrintGroups({}, 'file')
    expect(byFile.items[0]!.key).toBe(`file:output:${reagan.id}`)
    expect(byFile.items[0]!.counts).toMatchObject({ total: 3, queued: 1 })
    const copies = await listPrintGroupCopies(`file:output:${reagan.id}`, {})
    expect(copies.items.map((copy) => [copy.archive_id, copy.status])).toEqual([
      [null, 'queued'],
      [35, 'completed'],
      [36, 'failed'],
    ])
  })

  it('filters before grouping, and counts no queued copy on a filtered read', async () => {
    const failed = await listPrintGroups({ status: 'failed' }, 'file')
    expect(failed.items.map((group) => group.key)).toEqual([`file:output:${reagan.id}`])
    expect(failed.items[0]!.counts).toMatchObject({ total: 1, failed: 1, queued: 0 })
    const copies = await listPrintGroupCopies(failed.items[0]!.key, { status: 'failed' })
    expect(copies.items.map((copy) => copy.archive_id)).toEqual([36])
  })

  it('pages groups and copies by cursor', async () => {
    const first = await listPrintGroups({}, 'file', { limit: 2 })
    expect(first.items).toHaveLength(2)
    expect(first.next_cursor).not.toBeNull()
    const second = await listPrintGroups({}, 'file', { limit: 2, cursor: first.next_cursor })
    expect(second.items.map((group) => group.key)).toEqual([`file:output:${workshop.id}`])
    expect(second.next_cursor).toBeNull()

    const one = await listPrintGroupCopies(`file:output:${reagan.id}`, {}, { limit: 1 })
    expect(one.items.map((copy) => copy.archive_id)).toEqual([35])
    const rest = await listPrintGroupCopies(`file:output:${reagan.id}`, {}, { limit: 1, cursor: one.next_cursor })
    expect(rest.items.map((copy) => copy.archive_id)).toEqual([36])
    expect(rest.next_cursor).toBeNull()
  })

  it('refuses a bad key and a slug with a library file', async () => {
    await expect(listPrintGroupCopies('print:abc', {})).rejects.toMatchObject({ status: 422 })
    await expect(listPrintGroups({ slug: 'name-keychain', library_file_id: 3 }, 'file')).rejects.toBeInstanceOf(ApiError)
  })

  it('says the route is not served when core answers 404', async () => {
    setPrintGroupsServed(false)
    expect(await listPrintGroups({}, 'file')).toEqual({ items: [], next_cursor: null, served: false })
  })
})
