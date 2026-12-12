import { describe, expect, it } from 'vitest'
import { ApiError } from '../../api/client'
import { behindText, colourForkName, forkFailure, fromSystemFailure, NAME_MAX, nozzleSizes, printerLabel, printerModels, SEND_PENDING_TEXT, sendFailure, writeFailure } from './presetWrites'

function pending() {
  return new ApiError({ title: 'Unavailable', status: 503, detail: 'not done yet', code: 'preset_write_pending' } as never)
}

describe('sendFailure', () => {
  it('reads a pending write as a send, not as a copy or an edit', () => {
    expect(writeFailure(pending()).text).toContain('a copy or an edit')
    const failure = sendFailure(pending())
    expect(failure.text).toBe(SEND_PENDING_TEXT)
    expect(failure.pending).toBe(true)
  })
})

describe('behindText (#9990)', () => {
  const row = (behind: boolean, keys: string[] | null) => ({ behind, changes: keys?.map((key) => ({ key, before: null, after: null })) ?? null })

  it('says how many changes a fork is behind, or Behind when it lists none', () => {
    expect(behindText(row(false, []))).toBeNull()
    expect(behindText(row(false, null))).toBeNull()
    expect(behindText(row(true, ['a']))).toBe('1 change behind')
    expect(behindText(row(true, ['a', 'b']))).toBe('2 changes behind')
    expect(behindText(row(true, []))).toBe('Behind')
    expect(behindText(row(true, null))).toBe('Behind')
  })
})

describe('forkFailure (#9990)', () => {
  const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiError({ title: 'x', status, detail: 'the detail.', code, ...extra } as never)

  it.each(['not_a_fork', 'base_moved', 'cycle', 'depth_exceeded', 'same_base', 'base_not_found', 'kind_mismatch'])('has its own text for %s', (code) => {
    const text = forkFailure(problem(409, code)).text
    expect(text).not.toBe(writeFailure(problem(409, code)).text)
    expect(text).toMatch(/\.$/)
  })

  it('names the key of key_inherited and not_a_conflict', () => {
    expect(forkFailure(problem(422, 'key_inherited', { key: 'nozzle_temperature' })).text).toBe(
      'The key nozzle_temperature comes from the base, so it cannot be removed. Set your own value, or detach the preset first.',
    )
    expect(forkFailure(problem(422, 'not_a_conflict', { key: 'nozzle_temperature' })).text).toBe(
      'The key nozzle_temperature is not a conflict of this pull. Load the preset again and check its changes.',
    )
  })

  it('says base_moved in the words of the pull', () => {
    expect(forkFailure(problem(409, 'base_moved', { current_base_version: 3 })).text).toBe('The base has a newer version: check its changes and pull again.')
  })

  it('says a pending write in words that fit each fork write', () => {
    const failure = forkFailure(pending())
    expect(failure.text).toBe('The write has not finished yet, and it may still run. Try again: it is not done twice.')
    expect(failure.pending).toBe(true)
  })

  it('keeps the shared texts and flags', () => {
    expect(forkFailure(problem(409, 'version_moved')).moved).toBe(true)
    expect(forkFailure(problem(503, 'writes_not_configured')).off).toBe(true)
  })
})

describe('colourForkName', () => {
  it('puts the colour before the last " @" suffix', () => {
    expect(colourForkName('DEEPLEE PLA Silk X @H2C 0.6n', 'Amethyst')).toBe('DEEPLEE PLA Silk X Amethyst @H2C 0.6n')
    expect(colourForkName('A @B @C', 'Red')).toBe('A @B Red @C')
  })

  it('appends the colour with a space when there is no suffix', () => {
    expect(colourForkName('Signal PLA', 'Amethyst')).toBe('Signal PLA Amethyst')
  })

  it('cuts the name part and keeps the suffix when the name is too long', () => {
    const name = colourForkName(`${'x'.repeat(250)} @H2C 0.6n`, 'Amethyst')
    expect(Array.from(name)).toHaveLength(NAME_MAX)
    expect(name.endsWith(' Amethyst @H2C 0.6n')).toBe(true)
  })

  it('cuts the end of the colour and suffix when they alone exceed NAME_MAX', () => {
    const name = colourForkName(`Base @${'s'.repeat(250)}`, 'Amethyst')
    expect(Array.from(name)).toHaveLength(NAME_MAX)
    expect(name.startsWith(' Amethyst @')).toBe(true)
  })

  it('cuts the end of a name with no suffix', () => {
    expect(Array.from(colourForkName('🎨'.repeat(250), 'Red'))).toHaveLength(NAME_MAX)
  })
})

describe('fromSystemFailure (#9991)', () => {
  const problem = (status: number, code: string, detail = 'the detail.') => new ApiError({ title: 'x', status, detail, code } as never)

  it.each(['system_preset_not_found', 'no_system_presets'])('has its own text for %s', (code) => {
    const text = fromSystemFailure(problem(404, code)).text
    expect(text).not.toBe(writeFailure(problem(404, code)).text)
    expect(text).toMatch(/\.$/)
  })

  it('names what the server refused as not valid, and keeps the flags', () => {
    expect(fromSystemFailure(problem(422, 'invalid_input', "the name is the system preset's own name")).text).toBe("The copy is not valid: the name is the system preset's own name.")
    const pending = fromSystemFailure(problem(503, 'preset_write_pending'))
    expect(pending.pending).toBe(true)
    expect(pending.text).toContain('The copy has not finished yet')
    expect(fromSystemFailure(problem(503, 'writes_not_configured')).off).toBe(true)
  })
})

describe('printers and nozzles (#9991)', () => {
  it('names a Bambu printer by its model and nozzle', () => {
    expect(printerLabel('Bambu Lab H2C 0.4 nozzle')).toBe('H2C 0.4 mm')
    expect(printerLabel('My printer')).toBe('My printer')
  })

  it('lists the nozzle sizes the printers name, once each, smallest first', () => {
    expect(nozzleSizes(['Bambu Lab H2C 0.6 nozzle', 'Bambu Lab X1C 0.4 nozzle', 'Bambu Lab H2C 0.4 nozzle', 'Other'])).toEqual(['0.4', '0.6'])
  })

  it('lists the printer models the printers name, once each, in their order', () => {
    expect(printerModels(['Bambu Lab H2C 0.4 nozzle', 'Bambu Lab X1 Carbon 0.4 nozzle', 'Bambu Lab H2C 0.6 nozzle', 'Other'])).toEqual(['H2C', 'X1 Carbon', 'Other'])
  })
})
