import { describe, expect, it } from 'vitest'
import type { Location, LocationNode } from '../../api/filament'
import { capacityProblem, createOf, draftOf, editsOf, parentChoices, patchOf, rebaseOf, roleOf } from './locationRules'

const at = '2026-11-01T00:00:00Z'
function place(id: string, over: Partial<LocationNode> = {}): LocationNode {
  return {
    id,
    name: id,
    kind_id: 'shelf',
    parent_id: null,
    identifier: null,
    capacity: null,
    note: null,
    station: false,
    printer_id: null,
    printer_root: false,
    ams_id: null,
    tray_id: null,
    archived_at: null,
    number: 1,
    sort_order: 0,
    spool_count: 0,
    created_at: at,
    updated_at: at,
    ...over,
  }
}
const stored = (over: Partial<Location> = {}): Location => place('p', over)

describe('roleOf', () => {
  it('reads a person place, a printer place, an AMS unit and a tray', () => {
    expect(roleOf(stored())).toBe('place')
    expect(roleOf(stored({ printer_id: 'h2c', printer_root: true }))).toBe('printer')
    expect(roleOf(stored({ printer_id: 'h2c', ams_id: 0 }))).toBe('unit')
    expect(roleOf(stored({ printer_id: 'h2c', ams_id: 0, tray_id: 2 }))).toBe('tray')
  })

  it('reads the external holder (AMS 255) as a tray, not a unit', () => {
    expect(roleOf(stored({ printer_id: 'h2c', ams_id: 255 }))).toBe('tray')
  })
})

describe('editsOf', () => {
  it('gives a new place and a person place every field', () => {
    const every = ['name', 'kind_id', 'parent_id', 'identifier', 'capacity', 'note', 'station']
    expect(editsOf(null)).toEqual(every)
    expect(editsOf(stored())).toEqual(every)
  })

  it("gives a printer's place its parent and note, a unit its name and note, a tray nothing", () => {
    expect(editsOf(stored({ printer_id: 'h2c', printer_root: true }))).toEqual(['parent_id', 'note'])
    expect(editsOf(stored({ printer_id: 'h2c', ams_id: 0 }))).toEqual(['name', 'note'])
    expect(editsOf(stored({ printer_id: 'h2c', ams_id: 0, tray_id: 1 }))).toEqual([])
  })
})

describe('parentChoices', () => {
  const tree = [
    place('workshop', {
      name: 'Workshop',
      children: [
        place('shelf', { name: 'Shelf A', parent_id: 'workshop', children: [place('bin', { name: 'Bin 1', parent_id: 'shelf' })] }),
        place('old', { name: 'Old shelf', parent_id: 'workshop', archived_at: at }),
      ],
    }),
    place('h2c', { name: 'H2C', printer_id: 'h2c', printer_root: true, children: [place('ams', { name: 'AMS-A', printer_id: 'h2c', ams_id: 0, parent_id: 'h2c' })] }),
  ]

  it('leaves out the place itself, a place under it, an archived place and a printer place', () => {
    expect(parentChoices(tree, 'shelf')).toEqual([{ id: 'workshop', name: 'Workshop' }])
  })

  it('offers every active person place, by path, for a new place', () => {
    expect(parentChoices(tree, null)).toEqual([
      { id: 'workshop', name: 'Workshop' },
      { id: 'shelf', name: 'Workshop / Shelf A' },
      { id: 'bin', name: 'Workshop / Shelf A / Bin 1' },
    ])
  })

  it('still shows a current parent it leaves out, first', () => {
    expect(parentChoices(tree, 'ams', { id: 'h2c', name: 'H2C' })).toEqual([
      { id: 'h2c', name: 'H2C' },
      { id: 'workshop', name: 'Workshop' },
      { id: 'shelf', name: 'Workshop / Shelf A' },
      { id: 'bin', name: 'Workshop / Shelf A / Bin 1' },
    ])
    expect(parentChoices(tree, 'bin', { id: 'shelf', name: 'Workshop / Shelf A' })).toEqual([{ id: 'workshop', name: 'Workshop' }, { id: 'shelf', name: 'Workshop / Shelf A' }])
  })
})

describe('capacityProblem', () => {
  it('takes empty or a whole number of 1 or more', () => {
    expect(capacityProblem('')).toBeNull()
    expect(capacityProblem(' 4 ')).toBeNull()
    expect(capacityProblem('0')).toMatch(/whole number/)
    expect(capacityProblem('1.5')).toMatch(/whole number/)
  })

  it('refuses the empty value of a field the browser could not read (#9843)', () => {
    expect(capacityProblem('', true)).toMatch(/whole number/)
  })
})

describe('patchOf', () => {
  const fields = editsOf(stored())

  it('sends nothing for an untouched place', () => {
    const was = stored({ name: 'Shelf', identifier: 'A1', capacity: 4, note: 'top', parent_id: 'workshop', station: true })
    expect(patchOf(was, draftOf(was, ''), fields)).toEqual({})
  })

  it('sends only the changed fields', () => {
    const was = stored({ name: 'Shelf', note: 'top' })
    expect(patchOf(was, { ...draftOf(was, ''), name: ' Shelf B ', capacity: '1', station: true }, fields)).toEqual({ name: 'Shelf B', capacity: 1, station: true })
  })

  it('sends a cleared label and note as none', () => {
    const was = stored({ identifier: 'A1', note: 'top' })
    expect(patchOf(was, { ...draftOf(was, ''), identifier: '  ', note: '' }, fields)).toEqual({ identifier: null, note: null })
  })

  it('counts a stored blank label or note as none', () => {
    const was = stored({ identifier: '', note: '' })
    expect(patchOf(was, draftOf(was, ''), fields)).toEqual({})
  })

  it('strips the spaces around a stored label or note when saved untouched (#9839)', () => {
    const was = stored({ identifier: ' A1 ', note: ' x ' })
    expect(patchOf(was, draftOf(was, ''), fields)).toEqual({ identifier: 'A1', note: 'x' })
  })

  it('sends only the fields the role edits', () => {
    const unit = stored({ printer_id: 'h2c', ams_id: 0, name: 'AMS-A', parent_id: 'h2c' })
    const draft = { ...draftOf(unit, ''), name: 'Left rack', parent_id: null, kind_id: 'other' }
    expect(patchOf(unit, draft, editsOf(unit))).toEqual({ name: 'Left rack' })
  })
})

describe('rebaseOf (#9845)', () => {
  it('takes each field the person has not changed from the reloaded place, and keeps each one they changed', () => {
    const opened = stored({ name: 'Shelf A', parent_id: 'workshop', note: 'old' })
    const current = stored({ name: 'Shelf North', parent_id: 'dry-box', note: 'theirs', capacity: 20 })
    const draft = { ...draftOf(opened, ''), note: 'mine' }
    const next = rebaseOf(opened, current, draft)
    expect(next.draft).toEqual({ ...draftOf(current, ''), note: 'mine' })
    expect(next.opened).toMatchObject({ name: 'Shelf North', parent_id: 'dry-box', capacity: 20, note: 'old' })
    // Only the person's change is sent.
    expect(patchOf(next.opened, next.draft, editsOf(opened))).toEqual({ note: 'mine' })
  })

  it('sends a field the person sets back to the value it had when the editor opened', () => {
    const opened = stored({ name: 'Shelf A' })
    const next = rebaseOf(opened, stored({ name: 'Shelf North' }), draftOf(opened, ''))
    expect(patchOf(next.opened, { ...next.draft, name: 'Shelf A' }, editsOf(opened))).toEqual({ name: 'Shelf A' })
  })

  it('keeps the text as typed in a field the reload did not change', () => {
    const opened = stored({ name: 'Shelf' })
    const draft = { ...draftOf(opened, ''), name: 'Shelf ' }
    expect(rebaseOf(opened, stored({ name: 'Shelf', note: 'theirs' }), draft).draft.name).toBe('Shelf ')
  })

  it("sends only a printer place's parent and note after a reload changed its other fields (#9849)", () => {
    const opened = stored({ printer_id: 'h2c', printer_root: true, name: 'H2C', kind_id: 'printer', parent_id: 'workshop' })
    const current = stored({ printer_id: 'h2c', printer_root: true, name: 'H2C left', kind_id: 'rack', parent_id: 'workshop', identifier: 'P1', capacity: 3, station: true })
    const fields = editsOf(opened)
    const untouched = rebaseOf(opened, current, draftOf(opened, ''))
    expect(patchOf(untouched.opened, untouched.draft, fields)).toEqual({})
    // A draft value of a field the role does not edit (the name) is never sent.
    const edited = rebaseOf(opened, current, { ...draftOf(opened, ''), name: 'Stray', parent_id: 'dry-box', note: 'mine' })
    expect(patchOf(edited.opened, edited.draft, fields)).toEqual({ parent_id: 'dry-box', note: 'mine' })
  })

  it('answers the same draft and place when the reload changed none of the fields', () => {
    const opened = stored()
    const draft = draftOf(opened, '')
    const next = rebaseOf(opened, stored({ updated_at: '2026-12-01T00:00:00Z' }), draft)
    expect(next.draft).toBe(draft)
    expect(next.opened).toBe(opened)
  })
})

describe('createOf', () => {
  it('sends the name, the kind and only the fields given', () => {
    expect(createOf({ ...draftOf(null, 'shelf'), name: ' Drawer 2 ' })).toEqual({ name: 'Drawer 2', kind_id: 'shelf', sort_order: 0 })
    expect(createOf({ ...draftOf(null, 'box'), name: 'Box 9', parent_id: 'workshop', identifier: ' B9 ', capacity: '1', note: 'n', station: true })).toEqual({
      name: 'Box 9',
      kind_id: 'box',
      sort_order: 0,
      parent_id: 'workshop',
      identifier: 'B9',
      capacity: 1,
      note: 'n',
      station: true,
    })
  })
})
