import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '../../api/client'
import { searchLibraryRanked } from '../../api/librarySearch'
import { setLibrarySearchNative, setLibrarySearchServed, similarity, wordSimilarity } from './librarySearch'

// #7336 — the ranked search mock answers as Go's `internal/librarysearch` does, over the
// mocked library (`library.ts`): Raegan's folder (14) holds keychain-reagan.3mf (140),
// keychain-reagan-2.3mf (141) and keychain-reagan.gcode.3mf (142).

const shown = (text: string, start: number, end: number) => Array.from(text).slice(start, end).join('')

describe('the ranked library search mock (#7336)', () => {
  afterEach(() => {
    setLibrarySearchServed(true)
    setLibrarySearchNative(true)
  })

  it('ports pg_trgm: similarity and word_similarity', () => {
    // pg_trgm 1.6: similarity('word', 'two words') = 0.36363637.
    expect(similarity('word', 'two words')).toBeCloseTo(0.3636, 3)
    expect(wordSimilarity('word', 'two words')).toBeCloseTo(0.8, 3)
  })

  it('ranks a word start in the name first, with spans the client can highlight', async () => {
    const page = await searchLibraryRanked({ q: 'keychain reagan' })
    expect(page.served).toBe(true)
    expect(page.words).toEqual(['keychain', 'reagan'])
    expect(page.items.map((hit) => hit.id).sort()).toEqual([140, 141, 142])
    for (const hit of page.items) {
      expect(hit.folder_path).toEqual([{ id: 14, name: 'Raegan' }])
      for (const match of hit.matches) {
        expect(match.field).toBe('name')
        expect(shown(hit.name, match.start, match.end).toLowerCase()).toBe(match.word)
      }
    }
    // The name closest to the query as a whole ranks first.
    expect(page.items[0]!.score).toBeGreaterThanOrEqual(page.items[1]!.score)
  })

  it('matches a folder and a typo, and every word must match', async () => {
    const byFolder = await searchLibraryRanked({ q: 'raegan' })
    const inFolder = byFolder.items.find((hit) => hit.id === 140)!
    expect(inFolder.matches.some((m) => m.field === 'path' && m.index === 0 && m.kind === 'prefix')).toBe(true)
    const typo = await searchLibraryRanked({ q: 'desicant' })
    expect(typo.items.map((hit) => hit.id)).toEqual([46])
    expect(typo.items[0]!.matches[0]).toMatchObject({ kind: 'fuzzy', field: 'name', start: 0, end: 9 })
    expect((await searchLibraryRanked({ q: 'keychain nothinglikeit' })).items).toEqual([])
  })

  it('filters by type and folder, and pages with a cursor bound to the search', async () => {
    const sliced = await searchLibraryRanked({ q: 'keychain', types: ['sliced'] })
    expect(sliced.items.map((hit) => hit.id)).toEqual([142])
    const scoped = await searchLibraryRanked({ q: 'part', folderId: 9, limit: 2 })
    expect(scoped.items).toHaveLength(2)
    expect(scoped.next_cursor).not.toBeNull()
    const next = await searchLibraryRanked({ q: 'part', folderId: 9, limit: 2, cursor: scoped.next_cursor! })
    expect(next.items.map((hit) => hit.id)).not.toContain(scoped.items[0]!.id)
    await expect(searchLibraryRanked({ q: 'part', limit: 2, cursor: scoped.next_cursor! })).rejects.toBeInstanceOf(ApiError)
    await expect(searchLibraryRanked({ q: 'part', folderId: 999 })).rejects.toMatchObject({ status: 404 })
  })

  it('counts same-bytes copies', async () => {
    const page = await searchLibraryRanked({ q: 'bag clip', types: ['3mf'] })
    const first = page.items.find((hit) => hit.id === 89)!
    expect(first).toMatchObject({ copies: 1, copy_ids: [91] })
  })

  it('says unserved when core lacks the area or the library is not native', async () => {
    setLibrarySearchServed(false)
    expect((await searchLibraryRanked({ q: 'keychain' })).served).toBe(false)
    setLibrarySearchServed(true)
    setLibrarySearchNative(false)
    expect((await searchLibraryRanked({ q: 'keychain' })).served).toBe(false)
  })
})
