import { describe, expect, it } from 'vitest'
import { foldPath, fromSuggestion, localMatches, parseQuery, passes, tellingFolders, toggleTerm, withoutPrinted, type LibraryPick } from './libraryPick'

const file = (id: number, filename: string, folder_path: string[] | null, extra: Partial<LibraryPick> = {}): LibraryPick => ({
  ...fromSuggestion({ id, filename, folder_id: null }),
  folder_path,
  ...extra,
})

describe('the library file picker’s rules (#7337)', () => {
  it('reads type and printed terms out of the words', () => {
    expect(parseQuery('  Bag type:STL clip printed type:stl ')).toEqual({ words: ['Bag', 'clip'], types: ['stl'], printed: true })
    expect(parseQuery('-printed type:sliced')).toEqual({ words: [], types: ['sliced'], printed: false })
    // A type the route does not know is a word.
    expect(parseQuery('type:png')).toEqual({ words: ['type:png'], types: [], printed: undefined })
  })

  it('toggles a chip’s term in the text', () => {
    expect(toggleTerm('bag', 'type:stl')).toBe('bag type:stl ')
    expect(toggleTerm('bag type:STL', 'type:stl')).toBe('bag ')
    expect(withoutPrinted('-printed bag printed')).toBe('bag ')
  })

  it('filters by type and printed state', () => {
    const sliced = file(1, 'a.gcode.3mf', [], { print_count: 2 })
    expect(passes(sliced, ['sliced'], true)).toBe(true)
    expect(passes(sliced, ['3mf'], undefined)).toBe(false)
    expect(passes(sliced, [], false)).toBe(false)
  })

  it('finds each word in the name or a folder, in code points', () => {
    const row = file(1, '🐱 Cat.3mf', ['Pets', 'Cats'])
    expect(localMatches(row, ['cat'])).toEqual([
      { field: 'name', index: 0, start: 2, end: 5 },
      { field: 'path', index: 1, start: 0, end: 3 },
    ])
    expect(localMatches(row, ['pets', 'dog'])).toBeNull()
  })

  it("folds case as Python's casefold does, with spans over the name's own code points (#10791)", () => {
    const row = file(1, 'Straße.3mf', ['ΣΟΦΟΣ'])
    // `straße` and `strasse` match each other, as Python's name-only search finds them.
    expect(localMatches(row, ['strasse'])).toEqual([{ field: 'name', index: 0, start: 0, end: 6 }])
    expect(localMatches(file(2, 'strasse.3mf', []), ['STRAẞE'])).toEqual([{ field: 'name', index: 0, start: 0, end: 7 }])
    // Half of `ß`'s fold is a span over the whole `ß`.
    expect(localMatches(row, ['as'])).toEqual([{ field: 'name', index: 0, start: 3, end: 5 }])
    expect(localMatches(row, ['σοφος'])).toEqual([{ field: 'path', index: 0, start: 0, end: 5 }])
    expect(localMatches(row, ['σοφος'.replace(/σ$/, 'ς')])).not.toBeNull()
    expect(localMatches(file(3, 'ﬁle.3mf', []), ['file'])).toEqual([{ field: 'name', index: 0, start: 0, end: 3 }])
    expect(localMatches(file(4, 'ılık.3mf', []), ['ilik'])).toBeNull()
  })

  it("splits a word on Python's separators, as the name-only search does", () => {
    const row = file(1, 'drawer-label.3mf', [])
    expect(localMatches(row, ['drawer_label'])).toEqual([
      { field: 'name', index: 0, start: 0, end: 6 },
      { field: 'name', index: 0, start: 7, end: 12 },
    ])
    expect(localMatches(row, ['label.3mf'])).not.toBeNull()
  })

  it('names the folder that tells same-name files apart', () => {
    const rows = [
      file(1, 'clip.3mf', ['Home', 'Kitchen', 'Old']),
      file(2, 'Clip.3mf', ['Home', 'Garage', 'Old']),
      file(3, 'other.3mf', ['Home']),
      file(4, 'twin.3mf', ['A']),
      file(5, 'twin.3mf', ['A']),
    ]
    const telling = tellingFolders(rows)
    expect(telling.get(1)).toBe(1)
    expect(telling.get(2)).toBe(1)
    expect(telling.get(3)).toBe(-1)
    expect(telling.get(4)).toBe(-1)
  })

  it('folds the folders between the ones it keeps into one gap', () => {
    expect(foldPath(6, [2])).toEqual([
      { kind: 'folder', index: 0 },
      { kind: 'gap' },
      { kind: 'folder', index: 2 },
      { kind: 'gap' },
      { kind: 'folder', index: 5 },
    ])
    expect(foldPath(3, [])).toEqual([{ kind: 'folder', index: 0 }, { kind: 'gap' }, { kind: 'folder', index: 2 }])
    expect(foldPath(2, [])).toEqual([
      { kind: 'folder', index: 0 },
      { kind: 'folder', index: 1 },
    ])
  })
})
