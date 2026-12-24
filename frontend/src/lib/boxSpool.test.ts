import { beforeEach, describe, expect, it } from 'vitest'
import { getLocation, getSpool, moveSpool, upsertLocation } from '../api/filament'
import type { UnknownSpoolTray } from '../api/unknownTrays'
import { seedHomeReturn } from '../mocks/features/filament'
import { L, spoolId } from '../mocks/features/filament/seed'
import { resetMockState } from '../mocks/handlers'
import { likelyTrays, recommendedTray, takeOut } from './boxSpool'
import { undoSteps, type DoneStep } from './undo'

describe('the spool a dry box’s record holds (#11547)', () => {
  beforeEach(() => resetMockState())

  /** Dry box 2 with S-7, and a second box with S-9. */
  async function twoBoxes() {
    const box = await getLocation(seedHomeReturn().box)
    const made = await upsertLocation({ name: 'Dry box 3', kind_id: box.kind_id, capacity: 1 })
    await moveSpool(spoolId(9), made.id)
    return { box, second: await getLocation(made.id), held: box.spools[0]! }
  }

  it('takes it out to no place, with its grams', async () => {
    const { box, held } = await twoBoxes()
    await takeOut(held, box, null, await getSpool(spoolId(11)), [])
    expect(await getSpool(held.id)).toMatchObject({ location_id: null, archived_at: null, grams_left: held.grams_left })
  })

  it('changes boxes with the spool that goes in', async () => {
    const { box, second, held } = await twoBoxes()
    const done: DoneStep[] = []
    await takeOut(held, box, second, await getSpool(spoolId(9)), done)
    expect((await getSpool(held.id)).location_id).toBe(second.id)
    expect((await getSpool(spoolId(9))).location_id).toBeNull()
    await undoSteps(done)
    expect((await getSpool(held.id)).location_id).toBe(box.id)
    expect((await getSpool(spoolId(9))).location_id).toBe(second.id)
  })

  it('leaves it in the box when the place holds a third spool', async () => {
    const { box, second, held } = await twoBoxes()
    await expect(takeOut(held, box, second, await getSpool(spoolId(11)), [])).rejects.toThrow('Dry box 3 holds another spool. Choose another place for S-7.')
    expect((await getSpool(held.id)).location_id).toBe(box.id)
    expect((await getSpool(spoolId(9))).location_id).toBe(second.id)
  })

  it('does not move it again when it left the box meanwhile', async () => {
    const { box, held } = await twoBoxes()
    await moveSpool(held.id, L.SHELF_A)
    await expect(takeOut(held, box, null, await getSpool(spoolId(11)), [])).rejects.toThrow('S-7 is not in Dry box 2 any more.')
    expect((await getSpool(held.id)).location_id).toBe(L.SHELF_A)
  })

  const tray = (id: string, material: string | null, colour_rgba: string | null = '#FF0000FF') => ({ id, material, colour_rgba }) as UnknownSpoolTray
  const red = { material: 'PLA', colour_rgba: '#E01010FF' }

  it('puts the slots that fit it best first', () => {
    const trays = [tray('petg', 'PETG'), tray('orange', 'PLA', '#FF6A00FF'), tray('none', ''), tray('red', 'pla')]
    expect(likelyTrays(trays, red).map((one) => one.id)).toEqual(['red', 'orange', 'petg', 'none'])
  })

  it('recommends only a slot of its material and a close colour', () => {
    expect(recommendedTray([tray('blue', 'PLA', '#0000FFFF'), tray('red', 'PLA')], red)?.id).toBe('red')
    expect(recommendedTray([tray('blue', 'PLA', '#0000FFFF')], red)).toBeNull()
    expect(recommendedTray([tray('plus', 'PLA+')], red)).toBeNull()
    expect(recommendedTray([tray('plain', 'PLA', null)], red)).toBeNull()
    expect(recommendedTray([tray('red', 'PLA')], { material: null, colour_rgba: null })).toBeNull()
  })
})
