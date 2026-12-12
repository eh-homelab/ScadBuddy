import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { ApiError } from '../../../api/client'
import {
  copyPreset,
  detachPreset,
  diffPreset,
  editPreset,
  forkPreset,
  getPreset,
  listPresets,
  listSystemPresets,
  mirrorPreset,
  presetFromSystem,
  pullPreset,
  rebasePreset,
  restorePreset,
  routeMissing,
  type PresetEdit,
} from '../../../api/filamentPresets'
import { resetMockState } from '../../handlers'
import { BEHIND_FORK, EVEN_FORK, FORK_BASE, FORK_RULES, LOST_PRESET, PROCESS_FORK, PROCESS_PRESET, keyReused, mirrorShows, noSystemPresets, presetsOff, writePending, writesOff } from './presets'
import { T } from './seed'

// #7204 — the preset mocks answer as `tools/go/core/internal/filamentpresets` does.

const wire = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../../test-fixtures/filament/preset-wire.json`, 'utf8')) as {
  row: object
  fork_row: object
  detail: { versions: object[]; forks: object[] }
  fork_detail: object
  process_row: object
  process_detail: object
  edited: object
  mirror_again_outcome: object
  diff: { changes: object[] }
}
const keys = (value: object) => Object.keys(value).sort()

const failure = (call: Promise<unknown>) =>
  call.then(
    () => null,
    (cause: unknown) => cause,
  )

describe('the preset mocks (#7204)', () => {
  beforeEach(() => resetMockState())

  it('write a row, a detail and a diff with the keys of the wire fixture', async () => {
    const { rows } = await listPresets()
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(keys(row)).toEqual(keys(wire.row))
    const detail = await getPreset(rows[0]!.id)
    expect(keys(detail)).toEqual(keys(wire.detail))
    for (const version of detail.versions) expect(keys(version)).toEqual(keys(wire.detail.versions[0]!))
    const base = await getPreset(FORK_BASE)
    expect(base.forks.length).toBeGreaterThan(0)
    for (const fork of base.forks) expect(keys(fork)).toEqual(keys(wire.detail.forks[0]!))
    expect(keys(rows.find((row) => row.id === BEHIND_FORK)!)).toEqual(keys(wire.fork_row))
    expect(keys(await getPreset(BEHIND_FORK))).toEqual(keys(wire.fork_detail))
    const manual = rows.find((row) => row.source === 'manual' && row.mirror === 'failed')!
    const diff = await diffPreset(manual.id)
    expect(keys(diff)).toEqual(keys(wire.diff))
    expect(diff.changes.length).toBeGreaterThan(0)
    for (const change of diff.changes) expect(keys(change)).toEqual(keys(wire.diff.changes[0]!))
  })

  it('seed a 3dfp, a bambuddy and a failed manual preset', async () => {
    const { rows, served } = await listPresets()
    expect(served).toBe(true)
    expect(rows.map((row) => [row.source, row.mirror])).toEqual(expect.arrayContaining([['3dfp', 'sent'], ['bambuddy', 'bambuddy_owned'], ['manual', 'failed']]))
  })

  it('filter the list by source', async () => {
    const { rows } = await listPresets({ source: 'bambuddy' })
    expect(rows.map((row) => row.source)).toEqual(['bambuddy'])
  })

  it('answer 409 document_missing for the diff of the lost version', async () => {
    const cause = await failure(diffPreset(LOST_PRESET))
    expect(cause).toBeInstanceOf(ApiError)
    expect(cause).toMatchObject({ status: 409, problem: { code: 'document_missing' } })
    expect(routeMissing(cause)).toBe(false)
  })

  it('answer 404 preset_not_found for an unknown preset', async () => {
    expect(await failure(getPreset(9999))).toMatchObject({ status: 404, problem: { code: 'preset_not_found' } })
  })

  it('answer a bare 404 with no code on every path while presetsOff() is on', async () => {
    presetsOff()
    const cause = await failure(getPreset(1))
    expect(cause).toMatchObject({ status: 404 })
    expect((cause as ApiError).problem).not.toHaveProperty('code')
    expect(routeMissing(cause)).toBe(true)
    expect(routeMissing(await failure(diffPreset(1)))).toBe(true)
    expect(await listPresets()).toEqual({ rows: [], served: false })
    resetMockState()
    expect((await listPresets()).served).toBe(true)
  })
  describe('writes', () => {
    it('answer 409 version_moved, with the current version, for an edit of an old version', async () => {
      const cause = await failure(editPreset(3, { expected_version: 1, name: 'New' }, 'k1'))
      expect(cause).toMatchObject({ status: 409, problem: { code: 'version_moved', current_version: 2 } })
    })

    it('answer 409 not_manual for an edit of a 3dfp preset', async () => {
      expect(await failure(editPreset(1, { expected_version: 1, name: 'New' }, 'k1'))).toMatchObject({ status: 409, problem: { code: 'not_manual' } })
    })

    it('answer 428 with the key problem type when no key is sent', async () => {
      const response = await fetch('/api/v1/filament/presets/3/copy', { method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { 'Content-Type': 'application/json' } })
      expect(response.status).toBe(428)
      expect((await response.json()).type).toBe('https://scadbuddy.dev/problems/crud/idempotency-key-required')
    })

    it('copy a preset to a manual one, and answer the same copy for the same key', async () => {
      const first = await copyPreset(1, 'Mine', 'same')
      expect(first).toMatchObject({ source: 'manual', version: 1, name: 'Mine' })
      expect(keys(first)).toEqual(keys(wire.detail))
      expect((await copyPreset(1, 'Mine', 'same')).id).toBe(first.id)
      expect((await listPresets()).rows.filter((row) => row.name === 'Mine')).toHaveLength(1)
    })

    it('edit to a new version, and say nothing changed for a same edit', async () => {
      const edited = await editPreset(3, { expected_version: 2, set: { nozzle_temperature: '225' }, unset: ['filament_max_volumetric_speed'] }, 'e1')
      expect(edited.changed).toBe(true)
      expect(edited.preset.version).toBe(3)
      expect(edited.preset.document).toEqual({ name: 'My PLA, slower', nozzle_temperature: '225' })
      const again = await editPreset(3, { expected_version: 3, set: { nozzle_temperature: '225' } }, 'e2')
      expect(again).toMatchObject({ changed: false })
      expect(again.preset.version).toBe(3)
    })

    it('edit a process value by its dotted key, and drop the map with its last value (#9992)', async () => {
      const set = await editPreset(3, { expected_version: 2, set: { 'process_overrides.outer_wall_speed': '150' } }, 'e1')
      expect(set.preset.document).toMatchObject({ process_overrides: { outer_wall_speed: '150' } })
      expect(set.preset.document).not.toHaveProperty(['process_overrides.outer_wall_speed'])
      const unset = await editPreset(3, { expected_version: 3, unset: ['process_overrides.outer_wall_speed'] }, 'e2')
      expect(unset.preset.document).not.toHaveProperty('process_overrides')
    })

    it.each([
      ['the bare map', { unset: ['process_overrides'] }, 'process_overrides'],
      ['a sub-key of 111 characters (the whole key is past 128)', { set: { [`process_overrides.${'k'.repeat(111)}`]: '1' } }, `process_overrides.${'k'.repeat(46)}…`],
      ['a dotted sub-key', { set: { 'process_overrides.a.b': '1' } }, 'process_overrides.a.b'],
      ['a credential sub-key', { set: { 'process_overrides.printhost_user': 'u' } }, 'process_overrides.printhost_user'],
    ])('refuse %s of process_overrides as key_refused, as Go does', async (_what, body, key) => {
      const cause = await failure(editPreset(3, { expected_version: 2, ...body } as PresetEdit, 'k'))
      expect(cause).toMatchObject({ status: 422, problem: { code: 'key_refused', key } })
    })

    it('refuse a process value on a process preset as invalid_input, as the activity does', async () => {
      const cause = await failure(editPreset(PROCESS_PRESET, { expected_version: 1, set: { 'process_overrides.wall_loops': '3' } }, 'k'))
      expect(cause).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
    })

    it('take a process value whose sub-key is 110 characters', async () => {
      const edited = await editPreset(3, { expected_version: 2, set: { [`process_overrides.${'k'.repeat(110)}`]: '1' } }, 'k')
      expect(edited.changed).toBe(true)
    })

    it('send a failed preset again, and say in_sync for a sent one', async () => {
      const result = await mirrorPreset(3)
      expect(result.outcome).toBe('sent')
      expect(result.preset).toMatchObject({ mirror: 'sent', mirror_error: null })
      expect(keys(result.preset)).toEqual(keys(wire.row))
      expect((await mirrorPreset(3)).outcome).toBe('in_sync')
    })

    it('answer an edit with the keys of the wire fixture', async () => {
      const edited = await editPreset(3, { expected_version: 2, set: { nozzle_temperature: '225' } }, 'ek')
      expect(keys(edited)).toEqual(keys(wire.edited))
      expect(keys(edited.preset)).toEqual(keys(wire.detail))
    })

    it('answer 428 before it looks the preset up', async () => {
      for (const path of ['/9999/copy', '/9999']) {
        const response = await fetch(`/api/v1/filament/presets${path}`, { method: path.endsWith('copy') ? 'POST' : 'PATCH', body: '{}', headers: { 'Content-Type': 'application/json' } })
        expect(response.status).toBe(428)
      }
    })

    describe('the checks of begin in writes.go', () => {
      const send = (path: string, method: string, headers: Record<string, string>, body = '{"name":"x"}') =>
        fetch(`/api/v1/filament/presets${path}`, { method, body, headers: { 'Content-Type': 'application/json', ...headers } })

      it.each(['0', '01', '-1', 'abc', '1.5', '99999999999999999999'])('answer 404 preset_not_found for the path id %s, before the key and the writes check', async (id) => {
        writesOff()
        for (const [path, method] of [[`/${id}/copy`, 'POST'], [`/${id}`, 'PATCH'], [`/${id}/mirror`, 'POST']] as const) {
          const response = await send(path, method, {})
          expect(response.status).toBe(404)
          expect((await response.json()).code).toBe('preset_not_found')
        }
      })

      it('answer 422 invalid_input for an Idempotency-Key that is empty or longer than 200 characters', async () => {
        for (const key of ['', 'k'.repeat(201)]) {
          const response = await send('/3/copy', 'POST', { 'Idempotency-Key': key })
          expect(response.status).toBe(422)
          expect((await response.json()).code).toBe('invalid_input')
        }
        expect((await send('/3/copy', 'POST', { 'Idempotency-Key': 'k'.repeat(200) })).status).toBe(201)
      })

      it.each(['not json', '[]', 'null', '"x"', '1'])('answer 422 invalid_input for the body %s, as Go does', async (body) => {
        for (const [path, method] of [['/3/copy', 'POST'], ['/3', 'PATCH']] as const) {
          const response = await send(path, method, { 'Idempotency-Key': 'k' }, body)
          expect(response.status).toBe(422)
          expect(await response.json()).toMatchObject({ code: 'invalid_input', detail: 'the body is not a JSON object' })
        }
      })

      it('refuse a credential key whose name has the dotted capital I (U+0130), as Go does', async () => {
        const cause = await failure(editPreset(3, { expected_version: 2, set: { 'PR\u0130NTHOST_AP\u0130KEY': 'x' } }, 'k'))
        expect(cause).toMatchObject({ status: 422, problem: { code: 'key_refused' } })
      })
    })

    describe('the body checks of R7 come before not_manual and the lookup', () => {
      const refused = (body: Partial<PresetEdit>, id = 1) => failure(editPreset(id, { expected_version: 1, ...body } as PresetEdit, 'k'))

      it.each([
        ['a key with a space', { set: { 'a b': 'x' } }, 'a b'],
        ['a key longer than 128 characters', { unset: ['k'.repeat(129)] }, 'k'.repeat(64) + '…'],
        ['the key name', { set: { name: 'x' } }, 'name'],
        ['a credential key', { set: { printhost_apikey: 'x' } }, 'printhost_apikey'],
        ['a key that holds a token', { unset: ['my_Token_key'] }, 'my_Token_key'],
      ])('refuse %s as key_refused 422 with the key', async (_what, body, key) => {
        const cause = await refused(body)
        expect(cause).toMatchObject({ status: 422, problem: { code: 'key_refused', key } })
        expect((cause as ApiError).detail).toBe(`the key ${key} cannot be set or unset`)
      })

      it('refuse a key both set and unset', async () => {
        expect(await refused({ set: { a: 'x' }, unset: ['a'] })).toMatchObject({ status: 422, problem: { code: 'key_refused', key: 'a' } })
      })

      it('refuse more than 500 keys in set and unset together', async () => {
        const set = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`s${i}`, 'x']))
        const unset = Array.from({ length: 201 }, (_, i) => `u${i}`)
        expect(await refused({ set, unset })).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      })

      it('refuse a value that is not a string or a list of strings', async () => {
        const cause = await refused({ set: { a: 1 } as unknown as Record<string, string> })
        expect(cause).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
        expect(await refused({ set: { a: [1] } as unknown as Record<string, string[]> })).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      })

      it('refuse an edit with no name, set or unset', async () => {
        expect(await refused({})).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      })

      it('refuse a body check on a 3dfp preset before not_manual, and not_manual after the checks', async () => {
        expect(await refused({ set: { password: 'x' } }, 1)).toMatchObject({ status: 422 })
        expect(await refused({ name: 'x' }, 1)).toMatchObject({ status: 409, problem: { code: 'not_manual' } })
        expect(await refused({ name: 'x' }, 9999)).toMatchObject({ status: 404, problem: { code: 'preset_not_found' } })
      })
    })

    it('answer 503 preset_write_pending on each write while writePending() is on', async () => {
      writePending()
      for (const call of [() => copyPreset(3, 'x', 'k'), () => editPreset(3, { expected_version: 2, name: 'y' }, 'k'), () => mirrorPreset(3)]) {
        expect(await failure(call())).toMatchObject({ status: 503, problem: { code: 'preset_write_pending' } })
      }
      writePending(false)
      expect((await copyPreset(3, 'x', 'k')).name).toBe('x')
    })

    it.each(['mirror_off', 'not_configured', 'instance_changed'] as const)('answer 409 %s on a send again while mirrorShows() holds it', async (code) => {
      mirrorShows(code)
      expect(await failure(mirrorPreset(3))).toMatchObject({ status: 409, problem: { code } })
      expect(await failure(mirrorPreset(2))).toMatchObject({ status: 409, problem: { code: 'not_mirrored' } })
    })

    it.each(['busy', 'pending', 'failed'] as const)('answer the outcome %s of a send again while mirrorShows() holds it', async (outcome) => {
      mirrorShows(outcome)
      const result = await mirrorPreset(3)
      expect(result.outcome).toBe(outcome)
      expect(keys(result)).toEqual(keys(wire.mirror_again_outcome))
      expect(result.preset.mirror).toBe('failed')
      if (outcome === 'failed') expect(result.preset.mirror_error).not.toBeNull()
    })

    it('answer 422 idempotency_key_reused on a copy and an edit while keyReused() is on', async () => {
      keyReused()
      for (const call of [() => copyPreset(3, 'x', 'k'), () => editPreset(3, { expected_version: 2, name: 'y' }, 'k')]) {
        const cause = await failure(call())
        expect(cause).toMatchObject({ status: 422, problem: { code: 'idempotency_key_reused', type: 'https://scadbuddy.dev/problems/crud/idempotency-key-reused' } })
      }
      expect((await mirrorPreset(3)).outcome).toBe('sent')
      keyReused(false)
      expect((await copyPreset(3, 'x', 'k')).name).toBe('x')
    })

    describe('commit messages and restore (#9989)', () => {
      it('keep an edit\'s message on its version, with a commit', async () => {
        const edited = await editPreset(3, { expected_version: 2, set: { nozzle_temperature: '225' }, message: 'Hotter for silk\n\nIt strung at 220.' }, 'm1')
        expect(edited.preset.versions[0]).toMatchObject({ version: 3, message: 'Hotter for silk\n\nIt strung at 220.' })
        expect(edited.preset.versions[0]!.commit).toMatch(/^[0-9a-f]{40}$/)
      })

      it.each([
        ['an empty message', ''],
        ['a blank subject', '  \nbody'],
        ['a subject over 200 characters', 's'.repeat(201)],
        ['a message over 2000 characters', `subject\n${'b'.repeat(2000)}`],
        ['a message with a NUL', 'subject\nb\0dy'],
      ])('refuse %s as invalid_input on a copy, an edit and a restore', async (_what, message) => {
        for (const call of [
          () => copyPreset(3, 'x', 'k', message),
          () => editPreset(3, { expected_version: 2, name: 'y', message }, 'k'),
          () => restorePreset(3, { version: 1, expected_version: 2, message }, 'k'),
        ]) {
          expect(await failure(call())).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
        }
      })

      it('restore an old version as a new one, with the old document and the message', async () => {
        const restored = await restorePreset(3, { version: 1, expected_version: 2, message: 'Back to the slow one' }, 'r1')
        expect(restored.changed).toBe(true)
        expect(keys(restored)).toEqual(keys(wire.edited))
        expect(restored.preset.version).toBe(3)
        expect(restored.preset.document).toEqual({ name: 'My PLA, slower', nozzle_temperature: ['215'], filament_max_volumetric_speed: ['12'] })
        expect(restored.preset.versions[0]).toMatchObject({ version: 3, message: 'Back to the slow one' })
        expect(restored.preset.versions[0]!.sha256).toBe(restored.preset.versions.find((one) => one.version === 1)!.sha256)
        expect((await restorePreset(3, { version: 1, expected_version: 2, message: 'Back to the slow one' }, 'r1')).preset.version).toBe(3)
      })

      it('give a restore with no message the default one', async () => {
        const restored = await restorePreset(3, { version: 1, expected_version: 2 }, 'r2')
        expect(restored.preset.versions[0]!.message).toBe('Restore sb-3 to version 1')
      })

      it('answer changed false for a restore of the current document', async () => {
        const restored = await restorePreset(3, { version: 2, expected_version: 2 }, 'r3')
        expect(restored).toMatchObject({ changed: false, preset: { version: 2 } })
      })

      it('refuse a restore as Go and the activity do', async () => {
        expect(await failure(restorePreset(1, { version: 1, expected_version: 1 }, 'k'))).toMatchObject({ status: 409, problem: { code: 'not_manual' } })
        expect(await failure(restorePreset(3, { version: 1, expected_version: 1 }, 'k'))).toMatchObject({ status: 409, problem: { code: 'version_moved', current_version: 2 } })
        expect(await failure(restorePreset(3, { version: 9, expected_version: 2 }, 'k'))).toMatchObject({ status: 404, problem: { code: 'version_not_found' } })
        expect(await failure(restorePreset(LOST_PRESET, { version: 1, expected_version: 2 }, 'k'))).toMatchObject({ status: 409, problem: { code: 'document_missing' } })
        expect(await failure(restorePreset(3, { version: 0, expected_version: 2 }, 'k'))).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
        writePending()
        expect(await failure(restorePreset(3, { version: 1, expected_version: 2 }, 'k'))).toMatchObject({ status: 503, problem: { code: 'preset_write_pending' } })
      })
    })

    it('answer 409 name_taken with preset_ref for a copy, an edit, a restore or a fork to a name another preset has (#10093)', async () => {
      const takenBy = (ref: string) => ({ status: 409, detail: `Another filament preset, ${ref}, has this name: choose another name.`, problem: { code: 'name_taken', preset_ref: ref } })
      expect(await failure(copyPreset(1, 'Bambuddy PETG HF', 'c1'))).toMatchObject(takenBy('sb-2'))
      expect(await failure(forkPreset(1, 'Bambuddy PETG HF', 'f1'))).toMatchObject(takenBy('sb-2'))
      expect(await failure(editPreset(3, { expected_version: 2, name: 'Bambuddy PETG HF' }, 'e1'))).toMatchObject(takenBy('sb-2'))
      // A restore takes the old version's name: v1's, once a copy has it.
      expect(await editPreset(3, { expected_version: 2, name: 'Renamed PLA' }, 'e2')).toMatchObject({ changed: true, preset: { version: 3 } })
      const copy = await copyPreset(1, 'My PLA, slower', 'c2')
      expect(await failure(restorePreset(3, { version: 1, expected_version: 3 }, 'r1'))).toMatchObject(takenBy(copy.ref))
      // A process preset's name is of another kind, and a preset keeps a name it has.
      expect((await copyPreset(1, 'Draft 0.20mm Standard @H2C', 'c3')).name).toBe('Draft 0.20mm Standard @H2C')
      expect(await editPreset(3, { expected_version: 3, name: 'Renamed PLA', set: { nozzle_temperature: '230' } }, 'e3')).toMatchObject({ changed: true })
      expect(await failure(copyPreset(PROCESS_FORK, 'Draft 0.20mm Standard @H2C', 'c4'))).toMatchObject({
        status: 409,
        detail: `Another process preset, sb-${PROCESS_PRESET}, has this name: choose another name.`,
        problem: { code: 'name_taken', preset_ref: `sb-${PROCESS_PRESET}` },
      })
    })

    it('answer 503 writes_not_configured on every write while writesOff() is on', async () => {
      writesOff()
      expect(await failure(mirrorPreset(3))).toMatchObject({ status: 503, problem: { code: 'writes_not_configured' } })
      expect(await failure(copyPreset(3, 'x', 'k'))).toMatchObject({ status: 503, problem: { code: 'writes_not_configured' } })
      expect((await getPreset(3)).id).toBe(3)
    })
  })

  describe('forks (#9990)', () => {
    it('show a fork with its base, how far behind it is and its conflicts, and the base with its forks', async () => {
      const fork = await getPreset(BEHIND_FORK)
      expect(fork).toMatchObject({
        source: 'manual',
        base: { id: FORK_BASE, ref: `sb-${FORK_BASE}`, version: 2 },
        base_version: 1,
        own_keys: ['filament_colour', 'name'],
        behind: true,
        conflicts: ['filament_colour'],
        changes_error: null,
      })
      expect(fork.changes).toEqual([
        { key: 'filament_colour', before: ['#FFFFFF'], after: ['#F5F5F5'] },
        { key: 'nozzle_temperature', before: ['220'], after: ['225'] },
      ])
      expect(fork.versions[0]).toMatchObject({ base_id: FORK_BASE, base_version: 1, pulled: false })
      expect(await getPreset(EVEN_FORK)).toMatchObject({ base_version: 2, behind: false, changes: [], conflicts: [] })
      const base = await getPreset(FORK_BASE)
      expect(base).toMatchObject({ base: null, base_version: null, own_keys: null, behind: false, changes: null, conflicts: null })
      expect(base.forks.map((one) => [one.id, one.base_version, one.behind])).toEqual([
        [EVEN_FORK, 2, false],
        [BEHIND_FORK, 1, true],
      ])
    })

    it('a pull merges and moves the pin', async () => {
      const pulled = await pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2 }, 'p1')
      expect(pulled.changed).toBe(true)
      expect(keys(pulled)).toEqual(keys(wire.edited))
      expect(pulled.preset).toMatchObject({ version: 2, base_version: 2, own_keys: ['filament_colour', 'name'], behind: false, changes: [], conflicts: [] })
      expect(pulled.preset.document).toEqual({ name: 'Signal Red PLA Matte', nozzle_temperature: ['225'], filament_colour: ['#C12E1F'] })
      expect(pulled.preset.versions[0]).toMatchObject({
        version: 2,
        base_id: FORK_BASE,
        base_version: 2,
        pulled: true,
        message: `Pull sb-${FORK_BASE} v2 into sb-${BEHIND_FORK}, kept 1 of 1 conflicts`,
      })
      expect((await pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2 }, 'p1')).preset.version).toBe(2)
      expect(await pullPreset(BEHIND_FORK, { expected_version: 2, base_version: 2 }, 'p2')).toMatchObject({ changed: false, preset: { version: 2 } })
    })

    it("a pull takes the base's value for each conflict it names, and refuses a key that is not one", async () => {
      expect(await failure(pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2, take_base: ['nozzle_temperature'] }, 't1'))).toMatchObject({
        status: 422,
        problem: { code: 'not_a_conflict', key: 'nozzle_temperature' },
      })
      const pulled = await pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2, take_base: ['filament_colour'], message: 'Take the new white' }, 't2')
      expect(pulled.preset).toMatchObject({ own_keys: ['name'], document: { filament_colour: ['#F5F5F5'] } })
      expect(pulled.preset.versions[0]!.message).toBe('Take the new white')
    })

    it('an empty take_base and none are one pull under a key', async () => {
      expect((await pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2, take_base: [] }, 'e1')).preset.version).toBe(2)
      expect(await pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2 }, 'e1')).toMatchObject({ changed: true, preset: { version: 2 } })
    })

    it('checks take_base in the order of Go\'s takeBase', async () => {
      const take = (takeBase: unknown, key: string) => failure(pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2, take_base: takeBase as string[] }, key))
      expect(await take('filament_colour', 'b1')).toMatchObject({ status: 422, problem: { code: 'invalid_input', detail: 'take_base: not a list' } })
      expect(await take([1], 'b2')).toMatchObject({ problem: { detail: 'take_base: not a list of strings' } })
      expect(await take(['a b'], 'b3')).toMatchObject({ problem: { detail: 'take_base: a b is not a key' } })
      expect(await take(['filament_colour', 'filament_colour'], 'b4')).toMatchObject({ problem: { detail: 'take_base: filament_colour is named twice' } })
      expect(await take(Array.from({ length: 501 }, () => 1), 'b5')).toMatchObject({ problem: { detail: 'take_base: at most 500 keys' } })
    })

    it('a stale base version answers base_moved', async () => {
      expect(await failure(pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 1 }, 'k1'))).toMatchObject({ status: 409, problem: { code: 'base_moved', current_base_version: 2 } })
      expect(await failure(pullPreset(BEHIND_FORK, { expected_version: 9, base_version: 2 }, 'k2'))).toMatchObject({ status: 409, problem: { code: 'version_moved', current_version: 1 } })
      expect(await failure(pullPreset(FORK_BASE, { expected_version: 2, base_version: 2 }, 'k3'))).toMatchObject({ status: 409, problem: { code: 'not_a_fork' } })
      expect((await getPreset(BEHIND_FORK)).version).toBe(1)
    })

    it('a fork of the fifth level is depth_exceeded', async () => {
      const third = await forkPreset(BEHIND_FORK, 'Third', 'f1')
      expect(keys(third)).toEqual(keys(wire.fork_detail))
      expect(third).toMatchObject({ source: 'manual', version: 1, base: { id: BEHIND_FORK }, base_version: 1, own_keys: ['name'], behind: false })
      expect(third.document).toEqual({ name: 'Third', nozzle_temperature: ['220'], filament_colour: ['#C12E1F'] })
      expect(third.versions[0]!.message).toBe(`Fork sb-${third.id} from sb-${BEHIND_FORK} version 1`)
      expect((await forkPreset(BEHIND_FORK, 'Third', 'f1')).id).toBe(third.id)
      const fourth = await forkPreset(third.id, 'Fourth', 'f2')
      expect(await failure(forkPreset(fourth.id, 'Fifth', 'f3'))).toMatchObject({ status: 409, problem: { code: 'depth_exceeded' } })
      expect((await listPresets()).rows.some((row) => row.name === 'Fifth')).toBe(false)
    })

    it('a fork for another spool type takes that type, and an unknown type is type_not_found', async () => {
      const orange = await forkPreset(FORK_BASE, 'Orange', 't1', undefined, T.ORANGE)
      expect((await listPresets()).rows.find((row) => row.id === orange.id)?.type_id).toBe(T.ORANGE)
      expect(await failure(forkPreset(FORK_BASE, 'Nowhere', 't2', undefined, 'no-such-type'))).toMatchObject({ status: 404, problem: { code: 'type_not_found' } })
      expect((await listPresets()).rows.some((row) => row.name === 'Nowhere')).toBe(false)
    })

    it('an edit of a fork owns what it sets, and refuses to unset a key it inherits', async () => {
      expect(await failure(editPreset(BEHIND_FORK, { expected_version: 1, unset: ['nozzle_temperature'] }, 'e1'))).toMatchObject({
        status: 422,
        problem: { code: 'key_inherited', key: 'nozzle_temperature' },
      })
      const edited = await editPreset(BEHIND_FORK, { expected_version: 1, set: { nozzle_temperature: ['230'] }, unset: ['filament_colour'] }, 'e2')
      expect(edited.preset).toMatchObject({ base_version: 1, own_keys: ['name', 'nozzle_temperature'], document: { nozzle_temperature: ['230'], filament_colour: ['#FFFFFF'] } })
    })

    it('an edit of a fork owns a process value by its dotted key, through later edits (#9992)', async () => {
      await editPreset(BEHIND_FORK, { expected_version: 1, set: { 'process_overrides.outer_wall_speed': '150' } }, 'e1')
      await editPreset(BEHIND_FORK, { expected_version: 2, name: 'Renamed' }, 'e2')
      const edited = await editPreset(BEHIND_FORK, { expected_version: 3, name: 'Renamed again' }, 'e3')
      expect(edited.preset.own_keys).toEqual(['filament_colour', 'name', 'process_overrides.outer_wall_speed'])
      expect(edited.preset.document).toMatchObject({ process_overrides: { outer_wall_speed: '150' } })
    })

    it('a detach keeps the document and drops the pin; a rebase owns only what differs', async () => {
      const detached = await detachPreset(BEHIND_FORK, { expected_version: 1 }, 'd1')
      expect(detached.preset).toMatchObject({ version: 2, base: null, base_version: null, own_keys: null, behind: false })
      expect(detached.preset.versions[0]).toMatchObject({ base_id: null, base_version: null, message: `Detach sb-${BEHIND_FORK} from sb-${FORK_BASE}` })
      expect(await failure(detachPreset(BEHIND_FORK, { expected_version: 2 }, 'd2'))).toMatchObject({ status: 409, problem: { code: 'not_a_fork' } })
      const rebased = await rebasePreset(BEHIND_FORK, { base_id: FORK_BASE, expected_version: 2 }, 'r1')
      expect(rebased.preset).toMatchObject({ version: 3, base: { id: FORK_BASE }, base_version: 2, own_keys: ['filament_colour', 'name', 'nozzle_temperature'], behind: false })
      expect(rebased.preset.versions[0]!.message).toBe(`Rebase sb-${BEHIND_FORK} onto sb-${FORK_BASE} version 2`)
    })

    it('refuse a rebase as the activity does', async () => {
      expect(await failure(rebasePreset(BEHIND_FORK, { base_id: FORK_BASE, expected_version: 1 }, 'k1'))).toMatchObject({ status: 409, problem: { code: 'same_base' } })
      expect(await failure(rebasePreset(3, { base_id: 3, expected_version: 2 }, 'k2'))).toMatchObject({ status: 409, problem: { code: 'cycle' } })
      expect(await failure(rebasePreset(3, { base_id: 9999, expected_version: 2 }, 'k3'))).toMatchObject({ status: 404, problem: { code: 'base_not_found' } })
      expect(await failure(rebasePreset(1, { base_id: 3, expected_version: 1 }, 'k4'))).toMatchObject({ status: 409, problem: { code: 'not_manual' } })
      const third = await forkPreset(BEHIND_FORK, 'Third', 'f1')
      expect(await failure(rebasePreset(BEHIND_FORK, { base_id: third.id, expected_version: 1 }, 'k5'))).toMatchObject({ status: 409, problem: { code: 'cycle' } })
    })

    it('answer 428 with no key and 503 writes_not_configured on each fork write', async () => {
      for (const path of ['fork', 'pull', 'detach', 'rebase']) {
        const response = await fetch(`/api/v1/filament/presets/${BEHIND_FORK}/${path}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })
        expect(response.status).toBe(428)
      }
      writesOff()
      expect(await failure(forkPreset(FORK_BASE, 'x', 'k'))).toMatchObject({ status: 503, problem: { code: 'writes_not_configured' } })
      expect(await failure(pullPreset(BEHIND_FORK, { expected_version: 1, base_version: 2 }, 'k'))).toMatchObject({ status: 503, problem: { code: 'writes_not_configured' } })
    })
  })

  describe('process presets (#9991)', () => {
    it('the list answers by kind', async () => {
      const filament = await listPresets()
      expect(filament.rows.length).toBeGreaterThan(0)
      expect(filament.rows.every((row) => row.kind === 'filament')).toBe(true)
      expect((await listPresets({ kind: 'filament' })).rows).toEqual(filament.rows)
      const { rows } = await listPresets({ kind: 'process' })
      expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([PROCESS_PRESET, PROCESS_FORK]))
      for (const row of rows) {
        expect(row).toMatchObject({ kind: 'process', source: 'manual', type_id: null, printer_model: null, bb_preset_id: null, mirror: 'none' })
        expect(keys(row)).toEqual(keys(wire.process_row))
      }
      expect(keys(await getPreset(PROCESS_PRESET))).toEqual(keys(wire.process_detail))
      expect(rows.find((row) => row.id === PROCESS_FORK)).toMatchObject({ base: { id: PROCESS_PRESET }, behind: false })
      const response = await fetch('/api/v1/filament/presets?kind=resin')
      expect(response.status).toBe(422)
    })

    it('lists the Bambu process presets with their printers', async () => {
      const presets = await listSystemPresets('process')
      expect(presets.length).toBeGreaterThan(1)
      for (const preset of presets) expect(keys(preset)).toEqual(['compatible_printers', 'name'])
      noSystemPresets()
      expect(await failure(listSystemPresets('process'))).toMatchObject({ status: 503, problem: { code: 'no_system_presets' } })
    })

    it('from-system makes a manual process preset that inherits the system one', async () => {
      const [system] = await listSystemPresets('process')
      const made = await presetFromSystem({ kind: 'process', system_name: system!.name, name: 'My standard' }, 'fs1')
      expect(keys(made)).toEqual(keys(wire.process_detail))
      expect(made).toMatchObject({ kind: 'process', source: 'manual', version: 1, name: 'My standard', mirror: 'none', compatible_printers: system!.compatible_printers })
      expect(made.document).toEqual({ name: 'My standard', inherits: system!.name, compatible_printers: system!.compatible_printers })
      expect(made.versions[0]!.message).toBe(`Copy ${JSON.stringify(system!.name)} from Bambu Studio 02.05.00.66`)
      expect((await presetFromSystem({ kind: 'process', system_name: system!.name, name: 'My standard' }, 'fs1')).id).toBe(made.id)
      expect((await listPresets({ kind: 'process' })).rows.filter((row) => row.name === 'My standard')).toHaveLength(1)
      expect((await listPresets()).rows.some((row) => row.name === 'My standard')).toBe(false)
      const named = await presetFromSystem({ kind: 'process', system_name: system!.name, name: 'With a message', message: 'Mine' }, 'fs2')
      expect(named.versions[0]!.message).toBe('Mine')
    })

    it('refuses a from-system as Go and the activity do', async () => {
      const [system] = await listSystemPresets('process')
      const from = (body: object, key = 'k') => failure(presetFromSystem(body as Parameters<typeof presetFromSystem>[0], key))
      expect(await from({ kind: 'process', system_name: system!.name, name: ` ${system!.name} ` })).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      expect(await from({ kind: 'rubber', system_name: system!.name, name: 'x' })).toMatchObject({ status: 422, problem: { code: 'invalid_input', detail: 'kind is filament or process' } })
      expect(await from({ kind: 'filament', system_name: system!.name, name: ' ' + system!.name })).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      expect(await from({ kind: 'filament', system_name: system!.name, name: 'x' })).toMatchObject({ status: 404, problem: { code: 'system_preset_not_found' } })
      expect(await from({ kind: 'process', system_name: 'No such process', name: 'x' })).toMatchObject({ status: 404, problem: { code: 'system_preset_not_found' } })
      const response = await fetch('/api/v1/filament/presets/from-system', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })
      expect(response.status).toBe(428)
      writePending()
      expect(await from({ kind: 'process', system_name: system!.name, name: 'x' })).toMatchObject({ status: 503, problem: { code: 'preset_write_pending' } })
      resetMockState()
      noSystemPresets()
      expect(await from({ kind: 'process', system_name: system!.name, name: 'x' })).toMatchObject({ status: 503, problem: { code: 'no_system_presets' } })
      writesOff()
      expect(await from({ kind: 'process', system_name: system!.name, name: 'x' })).toMatchObject({ status: 503, problem: { code: 'writes_not_configured' } })
    })

    it('a rebase across kinds is kind_mismatch', async () => {
      const cause = await failure(rebasePreset(3, { base_id: PROCESS_PRESET, expected_version: 2 }, 'k1'))
      expect(cause).toMatchObject({ status: 409, problem: { code: 'kind_mismatch' } })
      expect((await getPreset(3)).version).toBe(2)
    })

    it('a write keeps a process preset unmirrored, and a send again is not_mirrored', async () => {
      const edited = await editPreset(PROCESS_PRESET, { expected_version: 1, set: { wall_loops: '3' } }, 'w1')
      expect(edited.preset).toMatchObject({ kind: 'process', mirror: 'none', version: 2 })
      const fork = await forkPreset(PROCESS_PRESET, 'Process fork', 'w2')
      expect(fork).toMatchObject({ kind: 'process', mirror: 'none', type_id: null })
      expect(await failure(forkPreset(PROCESS_PRESET, 'Typed', 'w3', undefined, T.ORANGE))).toMatchObject({ status: 422, problem: { code: 'invalid_input' } })
      expect(await failure(mirrorPreset(PROCESS_PRESET))).toMatchObject({ status: 409, problem: { code: 'not_mirrored' } })
    })
  })

  describe('the fork rules, held to the shared vectors (#9990)', () => {
    type Doc = Record<string, unknown>
    const vectors = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../../backend/tests/fixtures/preset-fork-vectors.json`, 'utf8')) as {
      behind: { name: string; at_pin: Doc; now: Doc; own: Doc; take_base: string[]; changes: unknown[]; conflicts: string[]; pulled: Doc; pulled_own_keys: string[] }[]
      chains: { name: string; whole: Doc; owns: Doc[]; merged: Doc }[]
      rebases: { name: string; doc: Doc; base: Doc; own: Doc }[]
    }

    it.each(vectors.behind.map((one) => [one.name, one] as const))('changes, conflicts and pull: %s', (_, one) => {
      const changes = FORK_RULES.forkChanges(one.at_pin, one.now)
      expect(changes).toEqual(one.changes)
      expect(FORK_RULES.conflictsOf(changes, [...Object.keys(FORK_RULES.flat(FORK_RULES.merge({}, one.own))), 'name'])).toEqual(one.conflicts)
      const { document, ownKeys } = FORK_RULES.pulledOf(one.now, one.own, one.take_base)
      expect(document).toEqual(one.pulled)
      expect(ownKeys).toEqual(one.pulled_own_keys)
    })

    it.each(vectors.chains.map((one) => [one.name, one] as const))('merge along a chain: %s', (_, one) => {
      expect(one.owns.reduce((merged, own) => FORK_RULES.merge(merged, own), one.whole)).toEqual(one.merged)
    })

    it.each(vectors.rebases.map((one) => [one.name, one] as const))('re-base: %s', (_, one) => {
      expect(FORK_RULES.rebasedOwn(one.doc, one.base)).toEqual(one.own)
    })

    it('merge strips a dotted credential key in its map (#9992)', () => {
      const merged = FORK_RULES.merge({ name: 'B', process_overrides: { wall_loops: '2' } }, { name: 'F', 'process_overrides.printhost_user': 'u' })
      expect(merged).toEqual({ name: 'F', process_overrides: { wall_loops: '2' } })
    })
  })
})
