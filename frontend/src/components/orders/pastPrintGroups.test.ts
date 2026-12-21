import { describe, expect, it } from 'vitest'
import type { ArchiveOutcome } from '../../api/types'
import { attemptKey, groupAttempts, jobName, readPastQuery, statusShown } from './pastPrintGroups'

const archive = (id: number, fields: Partial<ArchiveOutcome>): ArchiveOutcome =>
  ({ id, print_name: 'Job', status: 'completed', printer_id: 1, plate_id: 1, created_at: '2026-11-05T10:00:00Z', ...fields }) as ArchiveOutcome

// #10950 — the past prints picker's rules.
describe('pastPrintGroups', () => {
  it('reads a Bambu-style name as the job and its plate', () => {
    expect(jobName('Reagan-Keychain(2)_Plate 1')).toEqual({ name: 'Reagan Keychain', plate: 1 })
    expect(jobName('Name tag, plate 2')).toEqual({ name: 'Name tag', plate: 2 })
    expect(jobName('name-keychain')).toEqual({ name: 'Name keychain', plate: null })
    expect(jobName('benchy.gcode.3mf')).toEqual({ name: 'benchy', plate: null })
    expect(jobName('Modular Spool & Silica Insert')).toEqual({ name: 'Modular Spool & Silica Insert', plate: null })
    // ScadBuddy's own names (#11116): a LAN upload, its copy and a start sent again, and a
    // mesh model's plate file. `-p20` at the end of a person's name reads as a plate; `_p20` does not.
    expect(jobName('scadbuddy-0a1b2c3d-p2')).toEqual({ name: 'Scadbuddy 0a1b2c3d', plate: 2 })
    expect(jobName('scadbuddy-0a1b2c3d-p2-c3-2.3mf')).toEqual({ name: 'Scadbuddy 0a1b2c3d', plate: 2 })
    expect(jobName('lamp-shade-p1.3mf')).toEqual({ name: 'Lamp shade', plate: 1 })
    expect(jobName('gear_p20')).toEqual({ name: 'Gear p20', plate: null })
    expect(jobName('gear-p20')).toEqual({ name: 'gear', plate: 20 })
  })

  it('keys attempts by job and plate, not by printer', () => {
    expect(attemptKey(archive(1, { print_name: 'Keychain(2)_Plate 1', plate_id: null }))).toBe(attemptKey(archive(2, { print_name: 'Keychain_Plate 1', printer_id: null })))
    expect(attemptKey(archive(1, { plate_id: 1 }))).not.toBe(attemptKey(archive(2, { plate_id: 2 })))
    expect(attemptKey(archive(1, { print_name: null }))).not.toBe(attemptKey(archive(2, { print_name: null })))
  })

  it('heads a group with the newest attempt that ran on a printer', () => {
    const groups = groupAttempts([
      archive(3, { printer_id: null, created_at: '2026-11-06T10:00:00Z' }),
      archive(2, { created_at: '2026-11-05T10:00:00Z' }),
      archive(1, { created_at: '2026-11-04T10:00:00Z' }),
      archive(4, { print_name: 'Other', created_at: '2026-11-03T10:00:00Z' }),
    ])
    expect(groups.map((g) => [g.head.id, g.older.map((a) => a.id)])).toEqual([
      [2, [3, 1]],
      [4, []],
    ])
  })

  it('reads status, printer and project tokens', () => {
    const printers = [{ id: 2, name: 'H2C' }]
    expect(readPastQuery('status:failed printer:h2c vase', printers, [])).toEqual({ statuses: ['failed'], printer: 2, project: undefined, free: 'vase' })
    expect(readPastQuery('project:7 printer:nope', printers, [{ id: 7, name: 'Shop' }]).project).toBe(7)
    expect(readPastQuery('printer:nope', printers, []).printer).toBeUndefined()
    expect(statusShown('failed', [])).toBe(false)
    expect(statusShown('cancelled', ['any'])).toBe(true)
    expect(statusShown(null, [])).toBe(true)
    // Bambuddy's archived copy is a status of its own (#11116): asked for by name, and shown
    // with no status: token, but not by status:completed.
    expect(readPastQuery('status:archived', printers, []).statuses).toEqual(['archived'])
    expect(statusShown('archived', ['archived'])).toBe(true)
    expect(statusShown('archived', [])).toBe(true)
    expect(statusShown('archived', ['completed'])).toBe(false)
  })

  it('takes no value the keys do not offer: a half-typed status, an unlisted id', () => {
    const printers = [{ id: 2, name: 'H2C' }]
    const projects = [{ id: 7, name: 'Shop' }]
    expect(readPastQuery('status:c', printers, projects).statuses).toEqual([])
    expect(readPastQuery('status:foo status:failed', printers, projects).statuses).toEqual(['failed'])
    expect(readPastQuery('printer:1', printers, projects).printer).toBeUndefined()
    expect(readPastQuery('printer:2', printers, projects).printer).toBe(2)
    expect(readPastQuery('project:99', printers, projects).project).toBeUndefined()
    expect(readPastQuery('project:7', printers, projects).project).toBe(7)
  })

  it('folds every print of one name and plate into one job, whatever file or month it came from', () => {
    const groups = groupAttempts([
      archive(2, { print_name: 'Benchy.3mf', created_at: '2026-11-05T10:00:00Z' }),
      archive(1, { print_name: 'Benchy', created_at: '2026-06-01T10:00:00Z' }),
    ])
    expect(groups.map((g) => [g.head.id, g.older.map((a) => a.id)])).toEqual([[2, [1]]])
  })
})
