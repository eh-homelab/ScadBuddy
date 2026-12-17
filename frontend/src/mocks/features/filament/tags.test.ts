import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, requestWithStatus } from '../../../api/client'
import { claimNfcJob, createTagBackup, getSpool, listTags, postNfcJobResult, postTagRead, spoolTagRecords, spoolTagWritten } from '../../../api/filament'
import { storeScanImage } from '../../../api/scan'
import { getTagRead, recordSlotRead, type TagReadView } from '../../../api/tagReads'
import { resetMockState } from '../../handlers'
import { H2C } from '../printerAmsSlots'
import { setLanLinked } from '../printers'
import { L, spoolId, TAG } from './seed'
import { SEED_READ, seedNfcJob, setMockSlotTray } from './tags'

// #7273 — the tag mocks answer as the real routes do (`backend/scadbuddy/api/filament.py`, `filament/tags.py`).

const NOBODY = '00000000-0000-4000-8000-000000000000'
const UID = '04:0B:0B:0B:0B:0B:0B'

const codeOf = (call: Promise<unknown>) =>
  call.then(
    () => null,
    (cause: unknown) => (cause instanceof ApiError ? { status: cause.status, code: cause.problem.code } : cause),
  )

describe('the tag mocks (#7273)', () => {
  beforeEach(() => resetMockState())
  afterEach(() => vi.useRealTimers())

  it("ends a read job with the reading's answer, as POST /tags/reads gives it, and marks the tag seen by the agent", async () => {
    const job = seedNfcJob({ kind: 'read' })
    await claimNfcJob(job.id)
    const done = await postNfcJobResult(job.id, { uid: '04:a1:b2:c3:d4:e5:f6', records: [] })
    expect(done.state).toBe('done')
    expect(done.result).toMatchObject({ next: 'open_spool', spool: { number: 3 }, decoded: null, draft: null, uid: '04A1B2C3D4E5F6', records: [] })
    expect(done.result).toHaveProperty('tag.last_seen_source', 'agent')
    const tag = (await listTags()).find((one) => one.tag_uid === '04A1B2C3D4E5F6')!
    expect(tag.last_seen_source).toBe('agent')
  })

  it("keeps a read's chip on the tag, and tag-records warn when the tag is too small (#8366)", async () => {
    const read = await postTagRead({ uid: '04:0d:0d:0d', tag_type: null, records: [], chip: 'NTAG213', max_ndef_bytes: 40, writable: true })
    expect(read.tag).toMatchObject({ chip: 'NTAG213', max_ndef_bytes: 40, writable: true })
    const again = await postTagRead({ uid: '04:0d:0d:0d', tag_type: null, records: [] })
    expect(again.tag).toMatchObject({ chip: 'NTAG213', max_ndef_bytes: 40 })
    const { backup_id } = await createTagBackup({ uid: '04:0d:0d:0d', records: [], reason: 'spool_write' })
    const out = await spoolTagRecords(spoolId(3), { uid: '04:0d:0d:0d', records: [], backup_id })
    expect((out.warnings ?? []).some((one) => one.includes('this NTAG213 holds 40'))).toBe(true)
  })

  it('a backup or a read of records in no spool format makes an OpenSpool tag an other tag; no records keep its kind (#10613)', async () => {
    const uid = '04:A1:B2:C3:D4:E5:F6'
    const kindOf = async () => (await listTags()).find((one) => one.tag_uid === '04A1B2C3D4E5F6')!.kind
    expect(await kindOf()).toBe('ntag_openspool')
    await createTagBackup({ uid, records: [], reason: 'spool_write' })
    expect(await kindOf()).toBe('ntag_openspool')
    const place = { record_type: 'url', data_hex: Array.from(new TextEncoder().encode('https://scadbuddy.example/x/L-4'), (byte) => byte.toString(16).padStart(2, '0')).join('') }
    await createTagBackup({ uid, records: [place], reason: 'place_write' })
    expect(await kindOf()).toBe('other')
    await postTagRead({ uid, tag_type: null, records: [] })
    expect(await kindOf()).toBe('other')
  })

  it('a backup or a read of OpenTag3D records makes the tag an OpenTag3D tag (#10622)', async () => {
    const uid = '04:A1:B2:C3:D4:E5:F6'
    const kindOf = async () => (await listTags()).find((one) => one.tag_uid === '04A1B2C3D4E5F6')!.kind
    const opentag = { record_type: 'mime', media_type: 'application/opentag3d', data_hex: '00' }
    await createTagBackup({ uid, records: [opentag], reason: 'spool_write' })
    expect(await kindOf()).toBe('ntag_opentag')
    await postTagRead({ uid, tag_type: null, records: [{ ...opentag, media_type: 'Application/OpenTag3D; v=1' }] })
    expect(await kindOf()).toBe('ntag_opentag')
  })

  it('the first record in a spool format names the tag kind, as tag_formats.format_of does (#10628)', async () => {
    const uid = '04:A1:B2:C3:D4:E5:F6'
    const kindOf = async () => (await listTags()).find((one) => one.tag_uid === '04A1B2C3D4E5F6')!.kind
    const opentag = { record_type: 'mime', media_type: 'application/opentag3d', data_hex: '00' }
    const json = JSON.stringify({ protocol: 'openspool', version: '1.0', type: 'PLA', color_hex: '00AE42' })
    const openspool = { record_type: 'mime', media_type: 'application/json', data_hex: Array.from(new TextEncoder().encode(json), (byte) => byte.toString(16).padStart(2, '0')).join('') }
    await createTagBackup({ uid, records: [opentag, openspool], reason: 'spool_write' })
    expect(await kindOf()).toBe('ntag_opentag')
    await createTagBackup({ uid, records: [openspool, opentag], reason: 'spool_write' })
    expect(await kindOf()).toBe('ntag_openspool')
    await postTagRead({ uid, tag_type: null, records: [opentag, openspool] })
    expect(await kindOf()).toBe('ntag_opentag')
    await postTagRead({ uid, tag_type: null, records: [openspool, opentag] })
    expect(await kindOf()).toBe('ntag_openspool')
  })

  // The hand-held Scan mode (#6955): `tag_codes.resolve_records` over the seed's places and spools.
  const hex = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const url = (href: string) => ({ record_type: 'url', data_hex: hex(href) })
  const text = (value: string) => ({ record_type: 'text', encoding: 'utf-8', data_hex: hex(value) })

  it('a read with a place-code URL answers open_code and the place', async () => {
    const got = await postTagRead({ uid: '04:0c:0c:0c:0c:0c:0c', tag_type: null, records: [url('https://scadbuddy.example/x/L-4?from=label')] })
    expect(got.next).toBe('open_code')
    expect(got.resolved).toEqual({ kind: 'location', id: L.AMS_A1, code: 'L-4', name: expect.any(String), archived: false })
    expect(got.tag?.tag_uid).toBe('040C0C0C0C0C0C')
    expect(got.spool).toBeNull()
  })

  it('a read with a text S-<n> answers the spool', async () => {
    const got = await postTagRead({ uid: null, tag_type: null, records: [text('s3')] })
    expect(got.next).toBe('open_code')
    expect(got.resolved).toEqual({ kind: 'spool', id: spoolId(3), code: 'S-3', name: null, archived: false })
    expect(got.tag).toBeNull()
  })

  it('a scadbuddy:spool text answers the spool', async () => {
    const got = await postTagRead({ uid: null, tag_type: null, records: [text(`scadbuddy:spool:${spoolId(3)}`)] })
    expect(got.next).toBe('open_code')
    expect(got.resolved).toMatchObject({ kind: 'spool', id: spoolId(3), code: 'S-3' })
  })

  it('a bound tag ignores a code in its records', async () => {
    const got = await postTagRead({ uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [url('https://h/x/L-4')] })
    expect(got.next).toBe('open_spool')
    expect(got.spool?.number).toBe(3)
    expect(got.resolved ?? null).toBeNull()
  })

  it('an unknown code is a new tag', async () => {
    const got = await postTagRead({ uid: '04:0c:0c:0c:0c:0c:0c', tag_type: null, records: [text('L-999999')] })
    expect(got.next).toBe('bind_or_create')
    expect(got.resolved ?? null).toBeNull()
  })

  it('stops at the first record that is a code, as `tag_codes.code_in` does, even when it names nothing', async () => {
    const got = await postTagRead({ uid: '04:0c:0c:0c:0c:0c:0c', tag_type: null, records: [text('L-999999'), url('https://h/x/L-4')] })
    expect(got.next).toBe('bind_or_create')
    expect(got.resolved ?? null).toBeNull()
  })

  it('a record that is no code is skipped for a later one that is', async () => {
    const got = await postTagRead({ uid: null, tag_type: null, records: [text('hello'), url('https://h/x/L-4')] })
    expect(got.next).toBe('open_code')
    expect(got.resolved).toMatchObject({ kind: 'location', code: 'L-4' })
  })

  it('looks the spool up before it checks the backup', async () => {
    expect(await codeOf(spoolTagRecords(NOBODY, { uid: UID, records: [], backup_id: NOBODY }))).toEqual({ status: 404, code: undefined })
    expect(await codeOf(spoolTagRecords(spoolId(1), { uid: UID, records: [], backup_id: NOBODY }))).toEqual({ status: 409, code: 'backup_mismatch' })
    expect(await codeOf(spoolTagWritten(NOBODY, { uid: UID, records: [], backup_id: NOBODY, sent: [], read_back: [] } as never))).toEqual({ status: 404, code: undefined })
    expect(await codeOf(spoolTagWritten(spoolId(1), { uid: UID, records: [], backup_id: NOBODY, sent: [], read_back: [] } as never))).toEqual({ status: 409, code: 'backup_mismatch' })
    const { backup_id } = await createTagBackup({ uid: UID, records: [], reason: 'spool_write' })
    expect(await codeOf(spoolTagRecords(NOBODY, { uid: UID, records: [], backup_id }))).toEqual({ status: 404, code: undefined })
  })

  it('refuses a backup over 10 minutes old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { backup_id } = await createTagBackup({ uid: UID, records: [], reason: 'spool_write' })
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1000)
    expect(await codeOf(spoolTagRecords(spoolId(1), { uid: UID, records: [], backup_id }))).toEqual({ status: 409, code: 'backup_mismatch' })
  })

  // #8364: `_openspool_encode` writes the extended keys after the published 7, in a fixed order.
  it("writes the spool's extended OpenSpool keys after the published ones, and reads them back", async () => {
    const { backup_id } = await createTagBackup({ uid: UID, records: [], reason: 'spool_write' })
    const { records } = await spoolTagRecords(spoolId(1), { uid: UID, records: [], backup_id })
    const json = new TextDecoder().decode(Uint8Array.from(records[0]!.data_hex.match(/../g)!, (byte) => parseInt(byte, 16)))
    const keys = Object.keys(JSON.parse(json) as object)
    const order = ['protocol', 'version', 'type', 'color_hex', 'brand', 'min_temp', 'max_temp', 'subtype', 'bed_min_temp', 'bed_max_temp', 'alpha', 'additional_color_hexes', 'weight', 'diameter']
    expect(keys).toEqual(order.filter((key) => keys.includes(key)))
    const spool = await getSpool(spoolId(1))
    if (spool.effective?.label_weight_g != null) expect(keys).toContain('weight')
    if (spool.effective?.diameter_mm != null) expect(keys).toContain('diameter')
    const read = await postTagRead({ uid: '04:0d:0d:0d:0d:0d:0d', tag_type: null, records })
    expect(read.decoded).toMatchObject({ format: 'openspool', label_weight_g: spool.effective?.label_weight_g ?? null })
  })

  it('reads an OpenSpool tag\'s unknown keys as their JSON text', async () => {
    const tag = { protocol: 'openspool', version: '1.0', type: 'PLA', weight: '1000', diameter: '1.75', lot: 7, note: '<b>hi</b>' }
    const read = await postTagRead({ uid: '04:0e:0e:0e:0e:0e:0e', tag_type: null, records: [{ record_type: 'mime', media_type: 'application/json', data_hex: hex(JSON.stringify(tag)) }] })
    expect(read.decoded).toMatchObject({ label_weight_g: 1000, diameter_mm: '1.75', other_keys: { lot: '7', note: '"<b>hi</b>"' } })
  })

  it("gives a checked write the format's origin and the write's time", async () => {
    const { backup_id } = await createTagBackup({ uid: UID, records: [], reason: 'spool_write' })
    const { records } = await spoolTagRecords(spoolId(1), { uid: UID, records: [], backup_id })
    const before = Date.now()
    const result = await spoolTagWritten(spoolId(1), { uid: UID, backup_id, sent: records, read_back: records })
    expect(result.spool).toMatchObject({ data_origin: 'openspool' })
    const spool = await getSpool(spoolId(1))
    expect(spool.data_origin).toBe('openspool')
    expect(Date.parse(spool.tag_encoded_at!)).toBeGreaterThanOrEqual(before - 1000)
  })
})

// #8271 — a MIFARE read gets core's own refusals (`tools/go/core/internal/tagreads/tagreads.go` `parse`, `bambutag.Decode`).
describe("the tag mocks' MIFARE refusals (#8271)", () => {
  beforeEach(() => resetMockState())

  type Read = Parameters<typeof postTagRead>[0]
  const BLOCK1 = '4131372d503100004746413137000000'
  const read = (body: Record<string, unknown>) => ({ uid: '1A2B3C4D', tag_type: 'mifare_classic', records: [], mifare_blocks: [{ index: 1, data_hex: BLOCK1 }], ...body }) as Read
  const refusal = (call: Promise<unknown>) =>
    call.then(
      () => null,
      (cause: unknown) => (cause instanceof ApiError ? { ...cause.problem, status: cause.status } : cause),
    )

  it.each([
    ['a 7-byte UID', { uid: '04A1B2C3D4E5F6' }, ['body', 'uid'], 'a MIFARE Classic UID is 4 bytes'],
    ['no UID', { uid: null }, ['body', 'uid'], "a MIFARE read needs the tag's 4-byte UID"],
    ['records beside the blocks', { records: [{ record_type: 'text', data_hex: '00' }] }, ['body', 'records'], 'a MIFARE read carries no NDEF records'],
    ['a long tag_type', { tag_type: 'x'.repeat(33) }, ['body', 'tag_type'], 'tag_type is text of at most 32 characters'],
    ['a block that is no object', { mifare_blocks: ['00'] }, ['body', 'mifare_blocks'], 'mifare_blocks is a list of {index, data_hex}'],
    ['65 blocks', { mifare_blocks: Array.from({ length: 65 }, () => ({ index: 1, data_hex: BLOCK1 })) }, ['body', 'mifare_blocks'], 'a MIFARE Classic 1K tag has 64 blocks'],
    ['block 64', { mifare_blocks: [{ index: 64, data_hex: BLOCK1 }] }, ['body', 'mifare_blocks'], 'each block has an index from 0 to 63 and its data_hex'],
    ['15 bytes', { mifare_blocks: [{ index: 1, data_hex: BLOCK1.slice(2) }] }, ['body', 'mifare_blocks'], "each block's data_hex is 16 bytes as hex"],
  ])('refuses %s as mifare_invalid', async (_name, body, loc, msg) => {
    expect(await refusal(postTagRead(read(body)))).toMatchObject({ status: 422, code: 'mifare_invalid', detail: 'the request did not match the expected shape', errors: [{ loc, msg }] })
  })

  it.each([
    ['a block given twice', { mifare_blocks: [{ index: 1, data_hex: BLOCK1 }, { index: 1, data_hex: BLOCK1 }] }, 'bambutag: block 1 appears twice'],
    ['a block 0 of another UID', { mifare_blocks: [{ index: 0, data_hex: 'deadbeef880400c80000000000000000' }] }, 'bambutag: block 0 names uid DEADBEEF, not 1A2B3C4D'],
  ])('refuses %s as mifare_unreadable', async (_name, body, detail) => {
    expect(await refusal(postTagRead(read(body)))).toMatchObject({ status: 422, code: 'mifare_unreadable', detail })
  })

  it('takes a read core takes: the AMS form of the UID, a key trailer, a partial read', async () => {
    const trailer = { index: 3, data_hex: 'ffffffffffff078069ffffffffffff00' }
    const got = await postTagRead(read({ uid: '1A2B3C4D00000100', mifare_blocks: [{ index: 0, data_hex: '1a2b3c4d880400c80000000000000000' }, { index: 1, data_hex: BLOCK1 }, trailer, trailer] }))
    expect(got.next).toBe('bind_or_create')
  })
})

describe("the tag mocks' photo and place (#8271)", () => {
  beforeEach(() => resetMockState())

  type Read = Parameters<typeof postTagRead>[0]
  const KEY = `scan_image-${'0'.repeat(64)}`
  const now = () => new Date().toISOString()
  const read = (body: Record<string, unknown>) => ({ uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [], ...body }) as Read
  const refusal = (call: Promise<unknown>) =>
    call.then(
      () => null,
      (cause: unknown) => (cause instanceof ApiError ? { ...cause.problem, status: cause.status } : cause),
    )

  it('takes a stored photo and a fix, as core does', async () => {
    const photo = await storeScanImage(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))
    const got = await postTagRead(read({ image: { key: photo.key, media_type: 'image/jpeg' }, location: { lat: 43.65, lon: -79.38, accuracy_m: 9, at: now() } }))
    expect(got.spool?.number).toBe(3)
  })

  it.each([
    ['an image with no key', { image: { media_type: 'image/jpeg' } }, 'image', "image is {key, media_type}: a scan_image blob's key and an image/jpeg, image/png or image/webp type"],
    ['an image of another type', { image: { key: KEY, media_type: 'image/gif' } }, 'image', "image is {key, media_type}: a scan_image blob's key and an image/jpeg, image/png or image/webp type"],
    ['a location with no time', { location: { lat: 1, lon: 2 } }, 'location', 'location is {lat, lon, accuracy_m, at}'],
    ['a location that is no object', { location: 'here' }, 'location', 'location is {lat, lon, accuracy_m, at}'],
    ['an image that is no object', { image: 'scan_image-x' }, 'image', "image is {key, media_type}: a scan_image blob's key and an image/jpeg, image/png or image/webp type"],
    ['a latitude past 90', { location: { lat: 91, lon: 2, at: now() } }, 'location', 'lat is from -90 to 90'],
    ['a longitude past 180', { location: { lat: 1, lon: -181, at: now() } }, 'location', 'lon is from -180 to 180'],
    ['a negative accuracy', { location: { lat: 1, lon: 2, accuracy_m: -1, at: now() } }, 'location', 'accuracy_m is from 0 to 100000'],
    ['a fix two days old', { location: { lat: 1, lon: 2, at: new Date(Date.now() - 2 * 86_400_000).toISOString() } }, 'location', 'at is within a day of now'],
  ])('refuses %s as core does', async (_name, body, loc, msg) => {
    expect(await refusal(postTagRead(read(body)))).toMatchObject({ status: 422, detail: 'the request did not match the expected shape', errors: [{ loc: ['body', loc], msg }] })
  })

  it('refuses a photo it never stored as image_not_found, before the MIFARE blocks', async () => {
    const body = read({ uid: '04A1B2C3D4E5F6', mifare_blocks: [{ index: 1, data_hex: '4131372d503100004746413137000000' }], image: { key: KEY, media_type: 'image/jpeg' } })
    expect(await refusal(postTagRead(body))).toMatchObject({ status: 422, code: 'image_not_found' })
  })
})

// #7905 — core's read history and AMS slot reads (`tools/go/core/internal/tagreads/history.go`, `slot.go`).
describe("the tag mocks' reads and slot reads (#7905)", () => {
  beforeEach(() => {
    resetMockState()
    setLanLinked(H2C)
  })

  const slot = (ams_id: number, tray_id: number, printer_id = H2C) => recordSlotRead({ printer_id, ams_id, tray_id })

  it("records the AMS slot's tag as a read of source ams, and answers 201 with the one-read answer", async () => {
    const answered = await requestWithStatus<TagReadView>('/filament/tags/reads/slot', { method: 'POST', body: JSON.stringify({ printer_id: H2C, ams_id: 0, tray_id: 0 }) })
    expect(answered.status).toBe(201)
    const read = answered.body
    expect(read).toMatchObject({
      source: 'ams',
      printer_id: H2C,
      ams_id: 0,
      tray_id: 0,
      tag_id: TAG.BLACK,
      tag_kind: 'bambu_mifare',
      bambu: true,
      records: null,
      spool: { id: spoolId(4), number: 4 },
      uid: 'A1B2C3D4',
      tray_uuid: '7F3E1C0A9B8D4E2F8A6B5C4D3E2F1A0B',
      decoded: { format: 'ams_report', decoder_version: 1, bambu: true, tray_type: 'PLA', tray_color: '000000FF', tag_uid: 'A1B2C3D4', tray_uuid: '7F3E1C0A9B8D4E2F8A6B5C4D3E2F1A0B' },
    })
    expect(await getTagRead(read.id)).toEqual(read)
  })

  it('finds a slot that reports only a UID by that UID, and calls it no Bambu tag', async () => {
    setMockSlotTray(H2C, 0, 0, '', '04A1B2C3D4E5F6')
    const read = await slot(0, 0)
    expect(read).toMatchObject({ tag_id: TAG.MOVED, uid: '04A1B2C3D4E5F6', tray_uuid: null, bambu: false, spool: { number: 3 }, decoded: { bambu: false, tag_uid: '04A1B2C3D4E5F6' } })
    expect(read.decoded).not.toHaveProperty('tray_uuid')
  })

  it('answers a seed read, and each read POST /tags/reads made by its tag_read_id', async () => {
    expect(await getTagRead(SEED_READ.BLACK)).toMatchObject({ tag_id: TAG.BLACK, bambu: true, records: null, spool: { number: 4 } })
    const made = await postTagRead({ uid: '04:a1:b2:c3:d4:e5:f6', tag_type: null, records: [] })
    expect(made.tag_read_id).toEqual(expect.any(String))
    expect(await getTagRead(made.tag_read_id!)).toMatchObject({ source: 'phone', uid: '04A1B2C3D4E5F6', bambu: false, records: [], spool: { number: 3 } })
    expect(await codeOf(getTagRead(NOBODY))).toEqual({ status: 404, code: 'tag_read_not_found' })
  })

  it('refuses in the order core checks: the body, the report, the slot, its tag, the tag row', async () => {
    // A bad body comes first, even for a printer with no report.
    expect(await codeOf(slot(254, 0, NOBODY))).toEqual({ status: 422, code: 'slot_invalid' })
    expect(await codeOf(recordSlotRead({ printer_id: H2C, ams_id: 0, tray_id: 0, extra: 1 } as never))).toEqual({ status: 422, code: 'slot_invalid' })
    // A printer that has sent no report, before its slot is looked for.
    expect(await codeOf(slot(5, 0, NOBODY))).toEqual({ status: 409, code: 'no_report' })
    expect(await codeOf(slot(5, 0))).toEqual({ status: 404, code: 'slot_not_found' })
    // A filled slot with no tag, and an empty one.
    expect(await codeOf(slot(0, 2))).toEqual({ status: 409, code: 'no_tag' })
    expect(await codeOf(slot(0, 3))).toEqual({ status: 409, code: 'no_tag' })
    setMockSlotTray(H2C, 0, 0, 'F'.repeat(32))
    expect(await codeOf(slot(0, 0))).toEqual({ status: 404, code: 'tag_not_found' })
  })
})
