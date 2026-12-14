import { HttpResponse, http } from 'msw'
import type { components } from '../../../api/schema'
import { parseRgba } from '../../../lib/rgba'
// `same_records`'s rule is the page's own `sameRecords`.
import { ndefMessageBytes, recordsSha256, sameRecords } from '../../../lib/webNfc'
import { newId } from '../../newId'
import type { TagDump } from '../../../api/filament'
import type { AmsReportDecoded, TagReadView } from '../../../api/tagReads'
import { MOCK_UID } from '../devices'
import { amsFor } from '../printerAmsSlots'
import { printersState } from '../printers'
import { hasScanImage } from '../scan'
import { BLACK_DUMP_KEY, BLACK_KEYS, TAG } from './seed'
import { bindOn, cleanTagUid, findByKey, holderOf, parseCode, resolveCodeText, resolvedSpool, seenTag, setOrigin, spoolRowOf, spoolViewOf, tagByKeys, tagOf, tagRowOf, type ChipRead } from './index'

type S = components['schemas']

/**
 * #7273 — `POST /api/v1/filament/tags/reads` (`backend/scadbuddy/filament/tags.py` `read_on`)
 * over the seeded tags, which `index.ts` owns. A read with a UID finds or makes its tag; with
 * `bind_spool_id` it binds it there, through the tag route's own `bindOn`. `next` is
 * `open_spool` when a spool holds the tag; `open_code`, with `resolved`, when no spool holds it
 * and its records name a row (`tag_codes.py`: a `url` record whose path ends `/x/<code>`, a
 * `text` record that is a code or `scadbuddy:spool:<id>`; the first record that parses as one
 * decides, so a code no row has is `bind_or_create`, never a later record's row);
 * `bind_or_create` for a tag no spool holds, and `none` with no UID. Only OpenSpool's JSON is
 * decoded here; an OpenTag3D record reads as no format. A read with `mifare_blocks` gets core's
 * 422 `mifare_invalid` and `mifare_unreadable` refusals (`mifareRefusal`, #8271); one core takes
 * is answered as a read of its UID, with no `bambu` and no draft. A read's `image` and
 * `location` get core's refusals before those (`scanRefusal`). `GET /tags/{id}/dump` answers
 * the seed's Bambu tag's dump, as core's route does (#8271).
 *
 * The write routes (`back_up`, `records_for_spool`, `written`, `restore_records`) keep each
 * tag's backups in memory, append-only; a backup covers a write for 10 minutes. `tag-records`
 * answers one OpenSpool record built from the spool; `tag-written` checks the backup, the
 * read-back and the records, then binds and gives the spool the `openspool` origin and the
 * write's time. Both look the spool up first (404), then check the backup, as the routes do.
 *
 * The agents' NFC jobs (`tags.py` `claim_job`, `finish_job`, `cancel_job`) live in memory too;
 * `seedNfcJob` queues one. A job past its `expires_at` is `expired` at the next request, but for an
 * armed one whose `agent_write` backup exists (`write_begun`), which no cancel ends and which fails
 * `no_read_back` once its newest backup is over 10 minutes old; arming sets `expires_at`
 * `ARM_SECONDS` ahead. A read
 * job's result is the reading's answer, as `/tags/reads` gives it, with the tag marked seen by
 * the agent.
 *
 * #7905 — core's read history: each read `POST /tags/reads` makes with a UID is kept, its id the
 * answer's `tag_read_id`, beside the seed's reads (`SEED_READ`). `GET /tag-reads/{id}` answers one
 * as core's `history.go` `answerOf` does, its tag's kind, Bambu flag and spool read at the request.
 * `POST /tags/reads/slot` records the tag an AMS slot of `printerAmsSlots.ts` reports (`slot.go`):
 * a printer with no LAN link has sent no report, a slot with `rfid` reports the seed's Bambu tag's
 * tray UUID and UID unless `setMockSlotTray` names others, and the refusals come in core's order.
 */

const BASE = '/api/v1/filament'
const OPENSPOOL_MEDIA = 'application/json'
const OPENTAG3D_MEDIA = 'application/opentag3d'

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)

function temp(value: unknown): number | null {
  const raw = typeof value === 'number' ? String(value) : value
  const number = typeof raw === 'string' && /^\d{1,7}$/.test(raw.trim()) ? Number(raw) : null
  return number && number > 0 ? number : null
}

/** `_OPENSPOOL_KEYS`: the keys the decode reads into fields; any other is in `other_keys`. */
const OPENSPOOL_KEYS = new Set(['protocol', 'version', 'type', 'color_hex', 'brand', 'min_temp', 'max_temp', 'subtype', 'bed_min_temp', 'bed_max_temp', 'alpha', 'additional_color_hexes', 'weight', 'diameter'])

/** `_json_text`, as `JSON.stringify` writes it with Python's `", "` and `": "` separators. */
function jsonText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(jsonText).join(', ')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${jsonText(v)}`).join(', ')}}`
  return JSON.stringify(value) ?? 'null'
}

function utf8(hex: string): string | null {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let at = 0; at < bytes.length; at += 1) bytes[at] = parseInt(hex.slice(at * 2, at * 2 + 2), 16)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * `tags._set_kind`: the kind a tag takes from records it was read or backed up with. No
 * records keep the kind (`null`); the first record in a spool format names it (OpenSpool
 * `ntag_openspool`, OpenTag3D `ntag_opentag`, as `tag_formats.KIND_OF`); records in no spool
 * format make it `other` (#10365, #10613, #10622).
 */
export function kindOfRecords(records: readonly S['NdefRecord'][]): S['Tag']['kind'] | null {
  if (records.length === 0) return null
  const format = formatOfRecords(records)
  return format === 'openspool' ? 'ntag_openspool' : format === 'opentag3d' ? 'ntag_opentag' : 'other'
}

/** `tag_formats.format_of`: the format of the first record that holds one, in record order. */
function formatOfRecords(records: readonly S['NdefRecord'][]): 'openspool' | 'opentag3d' | null {
  for (const record of records) {
    if (record.record_type !== 'mime' || !record.media_type) continue
    const media = (record.media_type.split(';', 1)[0] ?? '').trim().toLowerCase()
    if (media === OPENTAG3D_MEDIA) return 'opentag3d'
    if (media === OPENSPOOL_MEDIA && decodeOpenSpool([{ ...record, media_type: media }])) return 'openspool'
  }
  return null
}

/** `tag_formats.decode` for OpenSpool: the first `application/json` record whose `protocol` is `openspool`. */
export function decodeOpenSpool(records: readonly S['NdefRecord'][]): S['DecodedSpool'] | null {
  for (const record of records) {
    if ((record.media_type ?? '').toLowerCase() !== OPENSPOOL_MEDIA) continue
    const json = utf8(record.data_hex)
    if (json === null) continue
    let obj: unknown
    try {
      obj = JSON.parse(json)
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object' || (obj as { protocol?: unknown }).protocol !== 'openspool') continue
    const tag = obj as Record<string, unknown>
    const hex = text(tag.color_hex)
    let rgba = hex ? parseRgba(hex.startsWith('#') ? hex : `#${hex}`) : null
    const alpha = text(tag.alpha)
    if (rgba && alpha && /^[0-9a-f]{1,2}$/i.test(alpha)) rgba = rgba.slice(0, 7) + alpha.padStart(2, '0').toUpperCase()
    const extra = Array.isArray(tag.additional_color_hexes)
      ? tag.additional_color_hexes.slice(0, 4).map((one) => (typeof one === 'string' ? parseRgba(one.startsWith('#') ? one : `#${one}`) : null))
      : []
    const diameter = text(typeof tag.diameter === 'number' ? String(tag.diameter) : tag.diameter)
    const other = Object.entries(tag).filter(([key]) => !OPENSPOOL_KEYS.has(key)).slice(0, 32)
    return {
      format: 'openspool',
      version: text(tag.version) ?? '',
      material: text(tag.type),
      subtype: text(tag.subtype),
      brand: text(tag.brand),
      rgba,
      extra_colours: extra.length > 0 && extra.every(Boolean) ? (extra as string[]) : null,
      diameter_mm: diameter && Number(diameter) > 0 ? diameter : null,
      nozzle_temp_min: temp(tag.min_temp),
      nozzle_temp_max: temp(tag.max_temp),
      bed_temp_min: temp(tag.bed_min_temp),
      bed_temp_max: temp(tag.bed_max_temp),
      label_weight_g: temp(tag.weight),
      other_keys: other.length > 0 ? Object.fromEntries(other.map(([key, value]) => [key, jsonText(value).slice(0, 128)])) : null,
      warnings: [],
    }
  }
  return null
}

/** `draft_of`: a new spool as the tag describes it, its material and brand found by key; none without a material. */
function draftOf(decoded: S['DecodedSpool']): S['SpoolCreate-Output'] | null {
  const material = decoded.material ? findByKey('materials', decoded.material) : null
  if (!material) return null
  return {
    material_id: material,
    brand_id: decoded.brand ? findByKey('brands', decoded.brand) : null,
    subtype_id: decoded.subtype ? findByKey('subtypes', decoded.subtype, material) : null,
    rgba: decoded.rgba ?? null,
    extra_colours: decoded.extra_colours ?? null,
    diameter_mm: decoded.diameter_mm ?? null,
    nozzle_temp_min: decoded.nozzle_temp_min ?? null,
    nozzle_temp_max: decoded.nozzle_temp_max ?? null,
    bed_temp_min: decoded.bed_temp_min ?? null,
    bed_temp_max: decoded.bed_temp_max ?? null,
    label_weight_g: decoded.label_weight_g ?? null,
    weight_locked: false,
  }
}

const problem = (status: number, detail: string, code?: string) =>
  HttpResponse.json({ type: 'about:blank', title: status === 404 ? 'Not Found' : 'Unprocessable Content', status, detail, ...(code ? { code } : {}) }, { status, headers: { 'Content-Type': 'application/problem+json' } })

type Backup = S['TagBackup']

/** Every backup, oldest first. */
let backups: Backup[] = []

type Job = S['NfcJob']

/** Every NFC job, oldest first. */
let jobs: Job[] = []

/** The seed's reads (#7905): a phone's read of the Bambu tag on S-4, and one of the OpenSpool tag on S-3. */
export const SEED_READ = {
  BLACK: '62620009-0000-4000-8000-000000000001',
  MOVED: '62620009-0000-4000-8000-000000000002',
}

type StoredRead = Omit<TagReadView, 'tag_kind' | 'bambu' | 'spool'>

const storedRead = (values: Pick<StoredRead, 'id' | 'tag_id' | 'at' | 'source'> & Partial<StoredRead>): StoredRead => ({
  actor: 'owner@example.com',
  uid: null,
  tray_uuid: null,
  tag_type: null,
  records: null,
  dump_key: null,
  image: null,
  location: null,
  withheld: false,
  device_read_id: null,
  printer_id: null,
  ams_id: null,
  tray_id: null,
  job_id: null,
  ...values,
})

function seedReads(): StoredRead[] {
  return [
    storedRead({ id: SEED_READ.BLACK, tag_id: TAG.BLACK, at: '2026-11-02T09:00:00Z', source: 'phone', uid: BLACK_KEYS.uid, tray_uuid: BLACK_KEYS.trayUuid, tag_type: 'mifare_classic', dump_key: BLACK_DUMP_KEY }),
    storedRead({ id: SEED_READ.MOVED, tag_id: TAG.MOVED, at: '2026-11-10T12:05:00Z', source: 'phone', uid: '04A1B2C3D4E5F6', tag_type: 'ntag215', records: [] }),
  ]
}

/** Every read, oldest first. */
let reads: StoredRead[] = seedReads()

/** The tray UUID and UID an AMS slot with `rfid` reports, by `printer/ams/tray`; unset is the seed's Bambu tag's. */
let slotTrays = new Map<string, { trayUuid: string; uid: string }>()

/** Makes an AMS slot report `trayUuid` and `uid` as its tag's ("" for none) (#7905). */
export function setMockSlotTray(printerId: string, amsId: number, trayId: number, trayUuid: string, uid = '') {
  slotTrays.set(`${printerId}/${amsId}/${trayId}`, { trayUuid, uid })
}

/** `slot.go` `cutRunes`: a copied string cut to `slotTextMax` (64) runes. */
const cutRunes = (text: string) => [...text].slice(0, 64).join('')

export function reset() {
  backups = []
  jobs = []
  reads = seedReads()
  slotTrays = new Map()
}

/** `answerOf`: the read with its tag's kind, whether it is Bambu (`isBambu`) and the spool that holds its tag. A Bambu read's records are null. */
function readAnswer(read: StoredRead): TagReadView {
  const kind = tagOf(read.tag_id)?.kind ?? 'other'
  const decoded = read.decoded as Partial<AmsReportDecoded> | null | undefined
  const bambu = kind === 'bambu_mifare' || (decoded != null && ('guide_commit' in decoded || (decoded.format === 'ams_report' && decoded.bambu === true)))
  const spool = holderOf(read.tag_id)
  return { ...read, ...(bambu ? { records: null } : {}), tag_kind: kind, bambu, spool: spool ? { id: spool.id, number: spool.number } : null }
}

const SLOT_PATH = `/api/v1${BASE}/tags/reads/slot`

/** Core's 422 `slot_invalid` (`slot.go` `slotInvalid`): `loc` names the member, or the whole body when empty. */
const slotInvalid = (loc: string, msg: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'the request did not match the expected shape', instance: SLOT_PATH, errors: [{ loc: loc ? ['body', loc] : ['body'], msg }], code: 'slot_invalid' },
    { status: 422, headers: PROBLEM_HEADERS },
  )

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** `parseSlot`: `{printer_id, ams_id, tray_id}` and nothing else, or core's refusal. */
function parseSlot(body: unknown): { printerId: string; amsId: number; trayId: number } | Response {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return slotInvalid('', 'the body is an object {printer_id, ams_id, tray_id}')
  const fields = body as Record<string, unknown>
  const other = Object.keys(fields).find((name) => name !== 'printer_id' && name !== 'ams_id' && name !== 'tray_id')
  if (other !== undefined) return slotInvalid(other, 'the body has only printer_id, ams_id and tray_id')
  const printer = fields.printer_id
  if (typeof printer !== 'string' || !UUID.test(printer.toLowerCase())) return slotInvalid('printer_id', "printer_id is a printer's id")
  for (const [name, max] of [['ams_id', 253], ['tray_id', 3]] as const) {
    const n = fields[name]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > max) return slotInvalid(name, `${name} is a whole number from 0 to ${max}`)
  }
  return { printerId: printer.toLowerCase(), amsId: fields.ams_id as number, trayId: fields.tray_id as number }
}

// -- MIFARE reads and dumps (#8271) ----------------------------------------------------------

const PROBLEM_HEADERS = { 'Content-Type': 'application/problem+json' }
const READS_PATH = `/api/v1${BASE}/tags/reads`
/** The AMS's 8-byte form of a 4-byte UID ends with these digits. */
const MIFARE_SUFFIX = '00000100'
const BLOCK_COUNT = 64
const isTrailer = (index: number) => index % 4 === 3
const isHexBlock = (value: unknown) => typeof value === 'string' && /^[0-9a-fA-F]{32}$/.test(value)

/** Core's 422 `mifare_invalid`: its shape check (`httpx.Invalid` with the read's code). */
const mifareInvalid = (loc: string, msg: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'the request did not match the expected shape', instance: READS_PATH, errors: [{ loc: ['body', loc], msg }], code: 'mifare_invalid' },
    { status: 422, headers: PROBLEM_HEADERS },
  )

/** Core's 422 `mifare_unreadable`: the decoder's error as the detail. */
const mifareUnreadable = (detail: string) =>
  HttpResponse.json({ type: 'about:blank', title: 'Unprocessable Content', status: 422, detail, instance: READS_PATH, code: 'mifare_unreadable' }, { status: 422, headers: PROBLEM_HEADERS })

/**
 * Core's refusals of a MIFARE read (`tools/go/core/internal/tagreads/tagreads.go` `parse`, then
 * `internal/bambutag` `Decode`), in their order: 422 `mifare_invalid` for the body's shape (a UID
 * that is not 4 bytes, records beside the blocks, a block that is not an index from 0 to 63 with
 * 16 bytes of hex), and 422 `mifare_unreadable` for a data block given twice or a block 0 that
 * names another UID. Null for a read core takes. Key trailers are dropped before the decode.
 */
export function mifareRefusal(body: Record<string, unknown>): Response | null {
  const uid = body.uid
  if (typeof uid !== 'string') return mifareInvalid('uid', "a MIFARE read needs the tag's 4-byte UID")
  let digits = uid.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  if (digits.length === 16 && digits.endsWith(MIFARE_SUFFIX)) digits = digits.slice(0, 8)
  if (digits.length !== 8 || new TextEncoder().encode(uid).length > 64) return mifareInvalid('uid', 'a MIFARE Classic UID is 4 bytes')
  if ('tag_type' in body) {
    const type = body.tag_type
    if (type !== null && (typeof type !== 'string' || new TextEncoder().encode(type).length > 32)) return mifareInvalid('tag_type', 'tag_type is text of at most 32 characters')
  }
  if ('records' in body && body.records !== null && (!Array.isArray(body.records) || body.records.length > 0)) return mifareInvalid('records', 'a MIFARE read carries no NDEF records')
  const blocks = body.mifare_blocks
  const shaped = (one: unknown) => {
    if (typeof one !== 'object' || one === null || Array.isArray(one)) return false
    const { index, data_hex: hex } = one as Record<string, unknown>
    return (index == null || Number.isInteger(index)) && (hex == null || typeof hex === 'string')
  }
  if (!Array.isArray(blocks) || !blocks.every(shaped)) return mifareInvalid('mifare_blocks', 'mifare_blocks is a list of {index, data_hex}')
  if (blocks.length > BLOCK_COUNT) return mifareInvalid('mifare_blocks', 'a MIFARE Classic 1K tag has 64 blocks')
  const data = new Map<number, string>()
  const twice: number[] = []
  for (const one of blocks as { index?: number | null; data_hex?: string | null }[]) {
    if (one.index == null || one.data_hex == null || one.index < 0 || one.index >= BLOCK_COUNT) return mifareInvalid('mifare_blocks', 'each block has an index from 0 to 63 and its data_hex')
    if (!isHexBlock(one.data_hex)) return mifareInvalid('mifare_blocks', "each block's data_hex is 16 bytes as hex")
    if (isTrailer(one.index)) continue
    if (data.has(one.index)) twice.push(one.index)
    data.set(one.index, one.data_hex.toUpperCase())
  }
  if (twice.length > 0) return mifareUnreadable(`bambutag: block ${twice[0]} appears twice`)
  const named = data.get(0)?.slice(0, 8)
  if (named !== undefined && named !== digits) return mifareUnreadable(`bambutag: block 0 names uid ${named}, not ${digits}`)
  return null
}

/** Core's 422 for a read's photo or place that does not fit (`httpx.Invalid`, with no code). */
const scanInvalid = (loc: 'image' | 'location', msg: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'the request did not match the expected shape', instance: READS_PATH, errors: [{ loc: ['body', loc], msg }] },
    { status: 422, headers: PROBLEM_HEADERS },
  )

const LOCATION_SKEW_MS = 24 * 60 * 60 * 1000
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Core's refusals of a read's photo and place (#8271, `tools/go/core/internal/tagreads/image.go`
 * `imageOf`, `location.go` `locationOf`), checked before the MIFARE blocks and before anything is
 * recorded: an `image` that is not `{key, media_type}` of a `scan_image` key and an image type, an
 * `image` whose key names no stored photo (`scan.ts` `hasScanImage`; 422 `image_not_found`), and a
 * `location` without `lat`, `lon` and `at`, out of range, or taken more than a day from now.
 * Null for a read core takes, or one with neither.
 */
export function scanRefusal(body: Record<string, unknown>): Response | null {
  const image = body.image as { key?: unknown; media_type?: unknown } | null | undefined
  if (image != null) {
    if (typeof image !== 'object' || typeof image.key !== 'string' || !/^scan_image-[0-9a-f]{64}$/.test(image.key) || typeof image.media_type !== 'string' || !/^image\/(jpeg|png|webp)$/.test(image.media_type))
      return scanInvalid('image', "image is {key, media_type}: a scan_image blob's key and an image/jpeg, image/png or image/webp type")
    if (!hasScanImage(image.key))
      return HttpResponse.json(
        { type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: 'no scan_image blob has this key; upload the photo first', instance: READS_PATH, code: 'image_not_found' },
        { status: 422, headers: PROBLEM_HEADERS },
      )
  }
  const at = body.location as { lat?: unknown; lon?: unknown; accuracy_m?: unknown; at?: unknown } | null | undefined
  if (at != null) {
    if (typeof at !== 'object') return scanInvalid('location', 'location is {lat, lon, accuracy_m, at}')
    const when = typeof at.at === 'string' ? Date.parse(at.at) : NaN
    if (!isNumber(at.lat) || !isNumber(at.lon) || Number.isNaN(when)) return scanInvalid('location', 'location is {lat, lon, accuracy_m, at}')
    if (at.lat < -90 || at.lat > 90) return scanInvalid('location', 'lat is from -90 to 90')
    if (at.lon < -180 || at.lon > 180) return scanInvalid('location', 'lon is from -180 to 180')
    if (at.accuracy_m != null && (!isNumber(at.accuracy_m) || at.accuracy_m < 0 || at.accuracy_m > 100000)) return scanInvalid('location', 'accuracy_m is from 0 to 100000')
    if (Math.abs(when - Date.now()) > LOCATION_SKEW_MS) return scanInvalid('location', 'at is within a day of now')
  }
  return null
}

/** ASCII text as one block's hex, padded with zero bytes. */
const textBlock = (text: string) => Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(32, '0').toUpperCase()

/**
 * The seed's Bambu tag's dump (`seed.ts` `BLACK_DUMP_KEY`), in core's `tag_dump` shape: a black
 * PLA Basic tag, every data block read, the signature blocks (40 to 62) filled with made-up bytes.
 */
function blackDump(): TagDump {
  const fixed: Record<number, string> = {
    0: 'A1B2C3D4880400C80000000000000000',
    1: textBlock('A00-K0\0\0GFA00'),
    2: textBlock('PLA'),
    4: textBlock('PLA Basic'),
    5: '000000FFE80300000000E03F00000000',
    6: '3700080000000000F000C80000000000',
    9: '7F3E1C0A9B8D4E2F8A6B5C4D3E2F1A0B',
    12: textBlock('2026_06_23_05_03'),
  }
  const blocks = Array.from({ length: BLOCK_COUNT }, (_, index) => index)
    .filter((index) => !isTrailer(index))
    .map((index) => ({
      index,
      data_hex:
        fixed[index] ??
        (index >= 40 ? Array.from({ length: 16 }, (_, i) => ((index * 37 + i * 101) & 0xff).toString(16).padStart(2, '0')).join('').toUpperCase() : '0'.repeat(32)),
    }))
  return { format: 'scadbuddy.mifare_classic_1k.v1', uid: 'A1B2C3D4', tag_type: 'mifare_classic', blocks, missing_blocks: [] }
}

/** The stored dumps by blob key. */
const dumps = (): Map<string, TagDump> => new Map([[BLACK_DUMP_KEY, blackDump()]])

/** Queues an agent's job: a `read`, or a `write` of `records`; it waits `ttl_s` seconds (default 600). */
export function seedNfcJob(job: { kind: Job['kind']; records?: S['NdefRecord'][]; ttl_s?: number }): Job {
  const created = new Date()
  const made: Job = {
    id: newId(),
    kind: job.kind,
    records: job.kind === 'write' ? (job.records ?? []).map((one) => ({ media_type: null, id: null, encoding: null, lang: null, ...one, data_hex: one.data_hex.toLowerCase() })) : null,
    created_by: 'agent@example.com',
    state: 'pending',
    result: null,
    created_at: created.toISOString(),
    expires_at: new Date(created.getTime() + (job.ttl_s ?? 600) * 1000).toISOString(),
    armed_by: null,
    write_begun: false,
  }
  jobs.push(made)
  return made
}

/** `ARM_SECONDS`: how long an armed run has. */
const ARM_MS = 60_000

/** `expire_jobs`: every open job whose time is up ends as `expired`, but a begun write, which fails `no_read_back` once its newest backup is too old. */
function expireJobs() {
  const now = Date.now()
  for (const job of jobs) {
    if ((job.state !== 'pending' && job.state !== 'armed') || Date.parse(job.expires_at) > now) continue
    const newest = backups.filter((one) => one.job_id === job.id && one.reason === 'agent_write').at(-1)
    if (!newest) job.state = 'expired'
    else if (job.state === 'armed' && now - Date.parse(newest.at) > BACKUP_TTL_MS)
      Object.assign(job, { state: 'failed', result: { error: 'no read-back came within 10 minutes of the backup', code: 'no_read_back', backup_id: newest.id } })
  }
}

const jobOf = (id: string) => {
  expireJobs()
  return jobs.find((one) => one.id === id)
}

const hexOfText = (value: string) => Array.from(new TextEncoder().encode(value), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** `_openspool_encode` for the spool as its routes answer it. */
function openSpoolRecords(spool: NonNullable<ReturnType<typeof spoolViewOf>>): S['TagRecords'] {
  const obj: Record<string, string | string[]> = { protocol: 'openspool', version: '1.0' }
  const warnings: string[] = []
  const e = spool.effective
  if (spool.names?.material) obj.type = spool.names.material
  else warnings.push('type')
  const rgba = (e?.rgba ?? spool.rgba)?.toUpperCase()
  if (rgba) obj.color_hex = rgba.slice(1, 7)
  obj.brand = spool.names?.brand ?? 'Generic'
  const extras = (e?.extra_colours ?? []).map((one) => one.toUpperCase().slice(1, 7))
  if (extras.length > 4) warnings.push('additional_color_hexes')
  const whole = (value: number | null | undefined) => (value == null ? null : String(value))
  const alpha = rgba?.slice(7, 9)
  const rest: Record<string, string | string[] | null> = {
    min_temp: whole(e?.nozzle_temp_min),
    max_temp: whole(e?.nozzle_temp_max),
    subtype: spool.names?.subtype || null,
    bed_min_temp: whole(e?.bed_temp_min),
    bed_max_temp: whole(e?.bed_temp_max),
    alpha: alpha && alpha !== 'FF' ? alpha : null,
    additional_color_hexes: extras.length > 0 ? extras.slice(0, 4) : null,
    weight: whole(e?.label_weight_g),
    // `format(value.normalize(), "f")`: no trailing zeros.
    diameter: e?.diameter_mm != null ? String(Number(e.diameter_mm)) : null,
  }
  for (const [key, value] of Object.entries(rest)) if (value != null) obj[key] = value
  return { format: 'openspool', records: [{ record_type: 'mime', media_type: OPENSPOOL_MEDIA, data_hex: hexOfText(JSON.stringify(obj)) }], warnings }
}

const conflict = (code: string, detail: string) =>
  HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, detail, code }, { status: 409, headers: { 'Content-Type': 'application/problem+json' } })

/** `BACKUP_TTL`: a backup covers a write for 10 minutes. */
const BACKUP_TTL_MS = 10 * 60 * 1000

/** `valid_backup`: the backup of this write, of the tag as just read, with this reason, at most 10 minutes old. */
function covering(body: { uid: string; backup_id: string; records?: S['NdefRecord'][] }, reason: Backup['reason']): Backup | Response {
  const backup = backups.find((one) => one.id === body.backup_id)
  if (
    !backup ||
    backup.reason !== reason ||
    cleanTagUid(backup.uid) !== cleanTagUid(body.uid) ||
    Date.now() - Date.parse(backup.at) > BACKUP_TTL_MS ||
    (body.records && !sameRecords(backup.records, body.records))
  ) {
    return conflict('backup_mismatch', 'the backup does not cover this write')
  }
  return backup
}

/** What `tag_codes.code_in` finds in a reading's records: a typed code's text, or a spool id. */
type CodeFound = { code: string } | { spoolId: string }

const SPOOL_TEXT = /^scadbuddy:spool:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * `tag_codes.code_in`: the first record that parses as a code (a `url` whose path ends `x/<code>`,
 * a `text` that is a bare code) or as a `scadbuddy:spool:<id>` text decides, whether or not it
 * names a row; a later record is never read. Text records are read as UTF-8 only: the real route
 * also reads UTF-16 (`tag_codes.decode_text`), which no mock case needs.
 */
function codeIn(records: readonly S['NdefRecord'][]): CodeFound | null {
  for (const record of records) {
    const decoded = utf8(record.data_hex)
    if (decoded === null) continue
    if (record.record_type === 'url') {
      let path: string
      try {
        path = new URL(decoded).pathname
      } catch {
        continue
      }
      const segments = path.split('/').filter(Boolean)
      if (segments.length < 2 || segments[segments.length - 2] !== 'x') continue
      const last = segments[segments.length - 1]!
      if (parseCode(last)) return { code: last }
    } else if (record.record_type === 'text') {
      const trimmed = decoded.trim()
      if (parseCode(trimmed)) return { code: trimmed }
      const spool = SPOOL_TEXT.exec(trimmed)
      if (spool) return { spoolId: spool[1]!.toLowerCase() }
    }
  }
  return null
}

/** `tag_codes.resolve_records`: the row the found code or spool id names, or null (`code_in`'s rule above). */
function resolveRecords(records: readonly S['NdefRecord'][]): S['Resolved'] | null {
  const found = codeIn(records)
  if (!found) return null
  if ('code' in found) return resolveCodeText(found.code)
  const row = spoolRowOf(found.spoolId)
  return row ? resolvedSpool(row) : null
}

/** `read_on`: a reading's answer. A read with a UID finds or makes its tag, marked seen by `source`; with `bindSpoolId` it binds it there. */
function readOn(uid: string | null, records: readonly S['NdefRecord'][], source: 'phone' | 'agent', bindSpoolId?: string | null, chip: ChipRead = {}): S['TagReadResult'] | Response {
  const decoded = decodeOpenSpool(records)
  if (bindSpoolId && uid === null) return problem(422, 'a tag with no UID cannot be bound', 'no_uid')
  if (uid === null) {
    const resolved = resolveRecords(records)
    return { tag: null, spool: null, decoded, draft: decoded ? draftOf(decoded) : null, resolved, next: resolved ? 'open_code' : 'none' }
  }
  const kind = kindOfRecords(records)
  const tag = seenTag(uid, kind, source, chip)
  if (bindSpoolId) {
    const bound = bindOn(bindSpoolId, uid, null, kind ?? tag.kind, false)
    if (bound instanceof Response) return bound
  }
  const spool = holderOf(tag.id)
  // A tag a spool holds opens the spool, whatever its records say: the binding is the stronger claim.
  const resolved = spool ? null : resolveRecords(records)
  return {
    tag: tagRowOf(tag),
    spool,
    decoded,
    draft: decoded && !spool ? draftOf(decoded) : null,
    resolved,
    next: spool ? 'open_spool' : resolved ? 'open_code' : 'bind_or_create',
  }
}

export const handlers = [
  http.get(`${BASE}/nfc-jobs`, () => {
    expireJobs()
    return HttpResponse.json(jobs.filter((one) => one.state === 'pending'))
  }),
  http.post(`${BASE}/nfc-jobs`, async ({ request }) => {
    const body = (await request.json()) as S['NfcJobIn']
    return HttpResponse.json(seedNfcJob({ kind: body.kind, records: body.records ?? undefined, ttl_s: body.ttl_s }), { status: 201 })
  }),
  http.get(`${BASE}/nfc-jobs/:id`, ({ params }) => {
    const job = jobOf(String(params.id))
    return job ? HttpResponse.json(job) : problem(404, `no NFC job ${String(params.id)}`)
  }),
  http.post(`${BASE}/nfc-jobs/:id/claim`, async ({ params, request }) => {
    const job = jobOf(String(params.id))
    if (!job) return problem(404, `no NFC job ${String(params.id)}`)
    const text = await request.text()
    const sha = text ? ((JSON.parse(text) as S['NfcJobClaimIn']).records_sha256 ?? null) : null
    if (job.state !== 'pending') return conflict('job_not_pending', 'the job is not pending')
    if (job.records === null) {
      if (sha !== null) return problem(422, 'a read job takes no records_sha256', 'records_sha256_not_taken')
    } else if (sha?.toLowerCase() !== (await recordsSha256(job.records))) return conflict('records_mismatch', 'the records are not the ones the page showed')
    Object.assign(job, { state: 'armed', armed_by: 'owner@example.com', expires_at: new Date(Date.now() + ARM_MS).toISOString() })
    return HttpResponse.json(job)
  }),
  http.post(`${BASE}/nfc-jobs/:id/cancel`, ({ params }) => {
    const job = jobOf(String(params.id))
    if (!job) return problem(404, `no NFC job ${String(params.id)}`)
    if (job.write_begun && job.state === 'armed') return conflict('write_begun', 'the write has begun: the job ends only with its result')
    if (job.state === 'pending' || job.state === 'armed') job.state = 'cancelled'
    return HttpResponse.json(job)
  }),
  http.post(`${BASE}/nfc-jobs/:id/result`, async ({ params, request }) => {
    const job = jobOf(String(params.id))
    if (!job) return problem(404, `no NFC job ${String(params.id)}`)
    if (job.state !== 'armed') return conflict('job_not_armed', 'the job is not armed')
    const body = (await request.json()) as S['NfcJobResultIn']
    if (body.error != null) return HttpResponse.json(Object.assign(job, { state: 'failed', result: { error: body.error } }))
    const uid = cleanTagUid(body.uid ?? null)
    const records = body.records ?? []
    if (job.kind === 'read') {
      const chip = { chip: body.chip ?? null, max_ndef_bytes: body.max_ndef_bytes ?? null, writable: body.writable ?? null }
      const found = readOn(uid, records, 'agent', null, chip)
      if (found instanceof Response) return found
      return HttpResponse.json(Object.assign(job, { state: 'done', result: { ...found, uid, records, ...chip } }))
    }
    const backup = backups.find((one) => one.id === body.backup_id)
    if (!backup || uid === null || backup.reason !== 'agent_write' || backup.job_id !== job.id || backup.uid !== uid) return conflict('backup_mismatch', 'the backup does not cover this write')
    const result = { uid, records, backup_id: backup.id }
    if (!sameRecords(job.records ?? [], records)) return HttpResponse.json(Object.assign(job, { state: 'failed', result: { error: 'the tag does not hold what was sent', ...result } }))
    return HttpResponse.json(Object.assign(job, { state: 'done', result }))
  }),
  http.post(`${BASE}/tags/backups`, async ({ request }) => {
    const body = (await request.json()) as S['TagBackupIn']
    const uid = cleanTagUid(body.uid)
    if (uid === null) return problem(422, 'a tag with no UID cannot be backed up', 'no_uid')
    const tag = seenTag(uid, kindOfRecords(body.records))
    const backup: Backup = { id: newId(), tag_id: tag.id, uid, records: body.records, reason: body.reason, job_id: body.job_id ?? null, actor: 'owner@example.com', at: new Date().toISOString() }
    backups.push(backup)
    const job = backup.job_id === null ? undefined : jobs.find((one) => one.id === backup.job_id)
    if (job && backup.reason === 'agent_write') job.write_begun = true
    return HttpResponse.json({ backup_id: backup.id } satisfies S['TagBackupMade'], { status: 201 })
  }),
  http.get(`${BASE}/tags/:id/backups`, ({ params }) => {
    if (!tagOf(String(params.id))) return problem(404, `no tag ${String(params.id)}`)
    return HttpResponse.json(backups.filter((one) => one.tag_id === params.id).reverse().slice(0, 50))
  }),
  // `records_for_spool` and `written` look the spool up first, then check the backup.
  http.post(`${BASE}/spools/:id/tag-records`, async ({ params, request }) => {
    const body = (await request.json()) as S['TagRecordsIn']
    const spool = spoolViewOf(String(params.id))
    if (!spool) return problem(404, `no spool ${String(params.id)}`)
    const backup = covering(body, 'spool_write')
    if (backup instanceof Response) return backup
    const out = openSpoolRecords(spool)
    // #8366: a message larger than the tag's last known capacity gets a warning.
    const tag = tagOf(backup.tag_id)
    const needs = ndefMessageBytes(out.records)
    if (tag?.max_ndef_bytes != null && needs > tag.max_ndef_bytes) {
      out.warnings = [...(out.warnings ?? []), `The records need ${needs} bytes, and ${tag.chip ? `this ${tag.chip}` : 'this tag'} holds ${tag.max_ndef_bytes}: the write would fail. Use a tag that holds more.`]
    }
    return HttpResponse.json(out)
  }),
  http.post(`${BASE}/spools/:id/tag-written`, async ({ params, request }) => {
    const body = (await request.json()) as S['TagWrittenIn']
    const spool = spoolViewOf(String(params.id))
    if (!spool) return problem(404, `no spool ${String(params.id)}`)
    const backup = covering(body, 'spool_write')
    if (backup instanceof Response) return backup
    if (!sameRecords(body.read_back, body.sent)) return conflict('read_back_mismatch', 'the tag does not hold what was sent')
    if (body.sent.length !== 1 || !decodeOpenSpool(body.sent)) return problem(422, 'the records sent are in no known format', 'unknown_format')
    if (!sameRecords(body.sent, openSpoolRecords(spool).records)) return conflict('sent_mismatch', 'sent is not what the spool gives now')
    // The read-back gives the tag its format's kind (R13).
    seenTag(backup.uid, 'ntag_openspool')
    const bound = bindOn(spool.id, backup.uid, null, 'ntag_openspool', false, false)
    if (bound instanceof Response) return bound
    // R11: the format's origin and the write's time.
    setOrigin(spool.id, 'openspool', new Date().toISOString())
    const tag = tagOf(bound.tag_id)!
    return HttpResponse.json({
      tag: tagRowOf(tag),
      spool: holderOf(tag.id),
      decoded: decodeOpenSpool(body.read_back),
      draft: null,
      next: 'open_spool',
    } satisfies S['TagReadResult'])
  }),
  http.post(`${BASE}/tags/:id/backups/:backup/restore`, async ({ params, request }) => {
    const tag = tagOf(String(params.id))
    const old = backups.find((one) => one.id === params.backup && one.tag_id === params.id)
    if (!tag || !old) return problem(404, `no backup ${String(params.backup)} of tag ${String(params.id)}`)
    const body = (await request.json()) as S['TagRecordsIn']
    const fresh = covering(body, 'restore')
    if (fresh instanceof Response) return fresh
    if (fresh.tag_id !== tag.id) return conflict('backup_mismatch', 'the fresh backup is of another tag')
    return HttpResponse.json({ format: decodeOpenSpool(old.records) ? 'openspool' : null, records: old.records, warnings: [] } satisfies S['TagRecords'])
  }),
  http.get(`${BASE}/tags/:id/dump`, ({ params }) => {
    const tag = tagOf(String(params.id))
    if (!tag) return problem(404, `no tag ${String(params.id)}`, 'tag_not_found')
    const dump = tag.raw_blob ? dumps().get(tag.raw_blob) : undefined
    return dump ? HttpResponse.json(dump) : problem(404, 'the tag has no raw dump: no complete read of it was stored', 'no_dump')
  }),
  http.post(`${BASE}/tags/reads`, async ({ request }) => {
    const body = (await request.json()) as S['TagReadIn']
    // #8271: core's refusals of the photo and the place, then of a MIFARE read, come before anything is recorded.
    const refused = scanRefusal(body as Record<string, unknown>) ?? (body.mifare_blocks != null ? mifareRefusal(body as Record<string, unknown>) : null)
    if (refused) return refused
    // #8758: a paired phone's read (`read_id`) is the mock phone's tag (`devices.ts` `MOCK_UID`), as core loads it.
    const uid = cleanTagUid(body.read_id ? MOCK_UID : body.uid)
    const found = readOn(uid, body.records ?? [], 'phone', body.bind_spool_id, body)
    if (found instanceof Response) return found
    // #7905: core keeps each read of a tag in its history and answers its id.
    if (!found.tag) return HttpResponse.json(found)
    const read = storedRead({ id: newId(), tag_id: found.tag.id, at: new Date().toISOString(), source: 'phone', uid, tray_uuid: found.tag.tray_uuid ?? null, tag_type: body.tag_type ?? null, records: body.records ?? null })
    reads.push(read)
    return HttpResponse.json({ ...found, tag_read_id: read.id })
  }),
  http.get(`${BASE}/tag-reads/:id`, ({ params }) => {
    const read = reads.find((one) => one.id === String(params.id).toLowerCase())
    return read ? HttpResponse.json(readAnswer(read)) : problem(404, `no tag read ${String(params.id)}`, 'tag_read_not_found')
  }),
  // Core's checks, in its order: the body, the printer's report, the slot, its tag, the tag's row.
  http.post(`${BASE}/tags/reads/slot`, async ({ request }) => {
    const slot = parseSlot(await request.json().catch(() => null))
    if (slot instanceof Response) return slot
    if (!printersState().some((one) => one.id === slot.printerId && one.lan_linked)) return conflict('no_report', 'the printer has sent no report')
    const tray = amsFor(slot.printerId)
      .units.find((unit) => unit.ams_id === slot.amsId)
      ?.slots.find((one) => one.tray_id === slot.trayId)
    if (!tray) return problem(404, "the printer's report has no such AMS tray", 'slot_not_found')
    const { trayUuid, uid } = tray.filled && tray.rfid ? (slotTrays.get(`${slot.printerId}/${slot.amsId}/${slot.trayId}`) ?? BLACK_KEYS) : { trayUuid: '', uid: '' }
    if (!trayUuid && !uid) return conflict('no_tag', 'the AMS tray reports no tag')
    const tag = tagByKeys(trayUuid, uid)
    if (!tag) return problem(404, "no tag has the tray's tray UUID or UID", 'tag_not_found')
    // The mock's AMS keeps no report time, so the report is taken as made now.
    const decoded: AmsReportDecoded = {
      format: 'ams_report',
      decoder_version: 1,
      reported_at: new Date().toISOString(),
      // `cleanTray`: a tray UUID that is not empty or all zeros.
      bambu: /[1-9A-F]/i.test(trayUuid),
      ...(tray.preset_id ? { tray_info_idx: cutRunes(tray.preset_id) } : {}),
      ...(tray.material ? { tray_type: cutRunes(tray.material) } : {}),
      ...(tray.colour ? { tray_color: cutRunes(tray.colour.slice(1).toUpperCase()) } : {}),
      ...(tray.nozzle_temp_min != null ? { nozzle_temp_min: cutRunes(String(tray.nozzle_temp_min)) } : {}),
      ...(tray.nozzle_temp_max != null ? { nozzle_temp_max: cutRunes(String(tray.nozzle_temp_max)) } : {}),
      ...(uid ? { tag_uid: cutRunes(uid) } : {}),
      ...(trayUuid ? { tray_uuid: cutRunes(trayUuid) } : {}),
    }
    const read = storedRead({ id: newId(), tag_id: tag.id, at: new Date().toISOString(), source: 'ams', uid: uid || null, tray_uuid: trayUuid || null, decoded, printer_id: slot.printerId, ams_id: slot.amsId, tray_id: slot.trayId })
    reads.push(read)
    return HttpResponse.json(readAnswer(read), { status: 201 })
  }),
]
