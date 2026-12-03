import { waitFor } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getTag, spoolTagRecords, spoolTagWritten } from '../api/filament'
import { spoolId, TAG } from '../mocks/features/filament/seed'
import { server } from '../mocks/server'
import { installNdefStub, type NdefStub, type StubReading } from '../test/ndefStub'
import type { TagHolds } from './tagGuard'
import { clearTag, TAP_AGAIN_MS, writeWithBackup, type WriteStep } from './tagWrite'
import { ndefMessageBytes, NfcSession, type WireRecord } from './webNfc'

const SPOOL = spoolId(3)
/** Spool #3's tag in the seed. */
const UID = '04:a1:b2:c3:d4:e5:f6'
const bytesOf = (hex: string) => new Uint8Array(hex.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? [])
/** A tap of a tag that holds these wire records. */
const tapOf = (serialNumber: string, records: WireRecord[]): StubReading => ({
  serialNumber,
  records: records.map((one) => ({ recordType: one.record_type, ...(one.media_type ? { mediaType: one.media_type } : {}), data: bytesOf(one.data_hex) })),
})
/** The stub's last write, as wire records. */
const lastWrite = (stub: NdefStub): WireRecord[] =>
  stub.writes.at(-1)!.map((one) => ({ record_type: one.recordType, media_type: one.mediaType ?? null, data_hex: Array.from(one.data as Uint8Array, (b) => b.toString(16).padStart(2, '0')).join('') }))

/** Each API request, as `METHOD path`, in the order sent. */
function sent() {
  const lines: string[] = []
  const listener = ({ request }: { request: Request }) => void lines.push(`${request.method} ${new URL(request.url).pathname}`)
  server.events.on('request:start', listener)
  return { lines, off: () => server.events.removeListener('request:start', listener) }
}

describe('writeWithBackup (#7273)', () => {
  let stub: NdefStub
  let session: NfcSession
  let steps: WriteStep[]
  beforeEach(async () => {
    stub = installNdefStub()
    session = new NfcSession()
    await session.start()
    steps = []
  })
  afterEach(() => {
    session.stop()
    stub.restore()
    vi.useRealTimers()
  })

  const write = () =>
    writeWithBackup({
      session,
      reason: 'spool_write',
      prepare: (now, backupId) => spoolTagRecords(SPOOL, { uid: now.uid, records: now.records, backup_id: backupId }).then((answer) => answer.records),
      confirm: (now, backupId, records, back) => spoolTagWritten(SPOOL, { uid: now.uid, backup_id: backupId, sent: records, read_back: back.records }),
      onStep: (step) => steps.push(step),
    })

  /** Waits for the stub's write, then holds the tag that answers the read-back. */
  async function readBack(serialNumber: string, records?: WireRecord[]) {
    // `reading_back` comes once the read-back listener is set.
    await waitFor(() => expect(steps).toContain('reading_back'))
    stub.tap(tapOf(serialNumber, records ?? lastWrite(stub)))
  }

  it('backs up before it writes, then checks the read-back', async () => {
    const log = sent()
    try {
      const outcome = write()
      stub.tap({ serialNumber: UID, records: [] })
      await waitFor(() => expect(steps).toContain('writing'))
      const before = [...log.lines]
      await readBack(UID)
      const done = await outcome
      expect(done.status).toBe('checked')
      expect(done.status === 'checked' && done.result?.spool?.number).toBe(3)
      expect(steps).toEqual(['backing_up', 'writing', 'reading_back'])
      // The backup and the records come before the write; the check after it.
      expect(before).toEqual(['POST /api/v1/filament/tags/backups', `POST /api/v1/filament/spools/${SPOOL}/tag-records`])
      expect(log.lines).toEqual([...before, `POST /api/v1/filament/spools/${SPOOL}/tag-written`])
      expect(lastWrite(stub)[0]).toMatchObject({ record_type: 'mime', media_type: 'application/json' })
    } finally {
      log.off()
    }
  })

  it('writes nothing when the backup fails', async () => {
    server.use(http.post('/api/v1/filament/tags/backups', () => HttpResponse.json({ title: 'Internal Server Error', status: 500, detail: 'the store is down' }, { status: 500 })))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: null })
    expect(done.status === 'failed' && done.message).toMatch(/the store is down/)
    expect(stub.writes).toEqual([])
  })

  it('writes nothing to a tag with no serial number', async () => {
    const log = sent()
    try {
      const outcome = write()
      stub.tap({ serialNumber: '', records: [] })
      expect(await outcome).toEqual({ status: 'failed', message: 'This tag gives no serial number, so it cannot be backed up. Nothing was written.', backupId: null })
      expect(log.lines).not.toContain('POST /api/v1/filament/tags/backups')
      expect(stub.writes).toEqual([])
    } finally {
      log.off()
    }
  })

  it('says a different tag answered and binds nothing', async () => {
    const log = sent()
    try {
      const outcome = write()
      stub.tap({ serialNumber: UID, records: [] })
      await readBack('04:99:88:77:66:55:44')
      const done = await outcome
      expect(done.status).toBe('other_tag')
      expect(done.status === 'other_tag' && done.backupId).toEqual(expect.any(String))
      expect(log.lines).not.toContain(`POST /api/v1/filament/spools/${SPOOL}/tag-written`)
    } finally {
      log.off()
    }
  })

  it('reports a read-back that differs as a mismatch', async () => {
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    await readBack(UID, [{ record_type: 'mime', media_type: 'application/json', data_hex: '7b7d' }])
    const done = await outcome
    expect(done.status).toBe('mismatch')
    expect(done.status === 'mismatch' && done.backupId).toEqual(expect.any(String))
    // What the tag holds goes with the mismatch, so an agent's job can report it.
    expect(done.status === 'mismatch' && done.readBack).toEqual({ uid: UID, records: [expect.objectContaining({ record_type: 'mime', data_hex: '7b7d' })] })
  })

  it('says the browser refused a record rather than that the tag is too small', async () => {
    stub.failNextWrite(new TypeError('The data for url NDEFRecord must be a USVString.'))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    const done = await outcome
    expect(done.status === 'failed' && done.message).toBe('The tag was not written: the browser refused a record (The data for url NDEFRecord must be a USVString.).')
  })

  it('writes nothing when a record cannot be handed to Web NFC', async () => {
    const outcome = writeWithBackup({
      session,
      reason: 'restore',
      prepare: async () => [{ record_type: 'url', data_hex: 'ff' }],
      confirm: async () => null,
      onStep: (step) => steps.push(step),
    })
    stub.tap({ serialNumber: UID, records: [] })
    const done = await outcome
    expect(done.status === 'failed' && done.message).toBe("This record cannot be written from this page: the url record's URL is not valid text. Nothing was written.")
    expect(stub.writes).toEqual([])
    expect(steps).not.toContain('writing')
  })

  it('reports a read_back_mismatch refusal from the server as a mismatch', async () => {
    server.use(http.post('/api/v1/filament/spools/:id/tag-written', () => HttpResponse.json({ title: 'Conflict', status: 409, detail: 'no', code: 'read_back_mismatch' }, { status: 409 })))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    await readBack(UID)
    expect((await outcome).status).toBe('mismatch')
  })

  it('says the tag changed after its backup, and writes nothing', async () => {
    server.use(http.post('/api/v1/filament/spools/:id/tag-records', () => HttpResponse.json({ title: 'Conflict', status: 409, detail: 'the backup does not hold these records', code: 'backup_mismatch' }, { status: 409 })))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: expect.any(String) })
    expect(done.status === 'failed' && done.message).toBe('The tag changed after it was backed up, or the backup is too old. Nothing was written. Hold the tag to the phone again.')
    expect(stub.writes).toEqual([])
  })

  it('says the spool changed during the write, and binds nothing', async () => {
    server.use(http.post('/api/v1/filament/spools/:id/tag-written', () => HttpResponse.json({ title: 'Conflict', status: 409, detail: 'sent is not what the spool gives now', code: 'sent_mismatch' }, { status: 409 })))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    await readBack(UID)
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: expect.any(String) })
    expect(done.status === 'failed' && done.message).toBe('The spool changed while the tag was written, so the tag was not bound. Write the tag again.')
  })

  it('asks for a second tap when no read-back comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    await vi.waitFor(() => expect(steps).toContain('reading_back'))
    await vi.advanceTimersByTimeAsync(2_900)
    expect(steps).not.toContain('tap_again')
    await vi.advanceTimersByTimeAsync(200)
    expect(steps.at(-1)).toBe('tap_again')
    stub.tap(tapOf(UID, lastWrite(stub)))
    expect((await outcome).status).toBe('checked')
  })

  it("shows the browser's write error and keeps the backup", async () => {
    stub.failNextWrite(new DOMException('x', 'NetworkError'))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: expect.any(String) })
    expect(done.status === 'failed' && done.message).toBe('The tag was not written: x. The tag may be too small for the record, or it moved away too soon.')
  })

  it('writes one empty record to put back a blank tag', async () => {
    // Web NFC refuses a message with no records; a blank tag reads back as none or one empty record.
    const outcome = writeWithBackup({ session, reason: 'restore', prepare: async () => [], confirm: async () => null, onStep: (step) => steps.push(step) })
    stub.tap({ serialNumber: UID, records: [{ recordType: 'text', data: new TextEncoder().encode('hi') }] })
    await waitFor(() => expect(steps).toContain('reading_back'))
    expect(stub.writes[0]).toEqual([{ recordType: 'empty' }])
    stub.tap({ serialNumber: UID, records: [] })
    expect(await outcome).toEqual({ status: 'checked', result: null })
  })

  it('refuses a second write while one runs', async () => {
    const log = sent()
    try {
      const first = write()
      const second = await write()
      expect(second).toEqual({ status: 'failed', message: 'Another write is running. Nothing was written.', backupId: null })
      stub.tap({ serialNumber: UID, records: [] })
      await readBack(UID)
      expect((await first).status).toBe('checked')
      expect(log.lines.filter((line) => line === 'POST /api/v1/filament/tags/backups')).toHaveLength(1)
    } finally {
      log.off()
    }
  })

  it('takes no backup when cancelled after the first tap', async () => {
    const log = sent()
    try {
      const stop = new AbortController()
      const outcome = writeWithBackup({
        session,
        reason: 'spool_write',
        prepare: async () => [],
        confirm: async () => null,
        onStep: (step) => steps.push(step),
        signal: stop.signal,
      })
      stub.tap({ serialNumber: UID, records: [] })
      stop.abort()
      expect(await outcome).toMatchObject({ status: 'failed', backupId: null })
      expect(log.lines).not.toContain('POST /api/v1/filament/tags/backups')
      expect(stub.writes).toEqual([])
    } finally {
      log.off()
    }
  })

  it('keeps the page from seeing the taps of a write', async () => {
    const seen: string[] = []
    session.onReading((reading) => seen.push(reading.uid))
    const outcome = write()
    stub.tap({ serialNumber: UID, records: [] })
    await readBack(UID)
    await outcome
    expect(seen).toEqual([])
    stub.tap({ serialNumber: UID, records: [] })
    expect(seen).toEqual([UID])
  })
})

describe('the write guard (#8068)', () => {
  let stub: NdefStub
  let session: NfcSession
  beforeEach(async () => {
    stub = installNdefStub()
    session = new NfcSession()
    await session.start()
  })
  afterEach(() => {
    session.stop()
    stub.restore()
  })

  const hexOf = (text: string) => Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('')
  /** An OpenSpool record, which the mock read decodes. */
  const openSpool: WireRecord = { record_type: 'mime', media_type: 'application/json', data_hex: hexOf('{"protocol":"openspool","version":"1.0","type":"PLA"}') }
  const openPrintTag: WireRecord = { record_type: 'mime', media_type: 'application/vnd.openprinttag', data_hex: 'a100' }

  /** A spool write, as "Write tag" runs it, of spool `id`, asking `confirmOverwrite` when given. */
  const writeSpool = (id: string, confirmOverwrite?: (holds: TagHolds) => Promise<boolean>, signal?: AbortSignal) => {
    const steps: WriteStep[] = []
    const outcome = writeWithBackup({
      session,
      reason: 'spool_write',
      target: { kind: 'spool', id },
      confirmOverwrite,
      signal,
      prepare: (now, backupId) => spoolTagRecords(id, { uid: now.uid, records: now.records, backup_id: backupId }).then((answer) => answer.records),
      confirm: (now, backupId, records, back) => spoolTagWritten(id, { uid: now.uid, backup_id: backupId, sent: records, read_back: back.records }),
      onStep: (step) => steps.push(step),
    })
    return { outcome, steps }
  }

  it('refuses a tag that holds OpenPrintTag data when no one can be asked', async () => {
    const log = sent()
    try {
      const { outcome } = writeSpool(SPOOL)
      stub.tap(tapOf(UID, [openPrintTag]))
      const done = await outcome
      expect(done).toEqual({ status: 'failed', message: 'This tag holds OpenPrintTag data. Nothing was written.', backupId: expect.any(String) })
      expect(stub.writes).toEqual([])
      // The records name the format: no read of the tag is needed.
      expect(log.lines).not.toContain('POST /api/v1/filament/tags/reads')
    } finally {
      log.off()
    }
  })

  it('writes over the data once the person says yes and the same tag answers again', async () => {
    const asked: TagHolds[] = []
    const { outcome, steps } = writeSpool(SPOOL, async (holds) => {
      asked.push(holds)
      return true
    })
    stub.tap(tapOf(UID, [openPrintTag]))
    // After the yes, nothing is written until the tag asked about answers again.
    await waitFor(() => expect(steps).toContain('checking_tag'))
    expect(asked).toEqual([{ kind: 'openprinttag' }])
    expect(stub.writes).toEqual([])
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(steps).toContain('reading_back'))
    stub.tap(tapOf(UID, lastWrite(stub)))
    expect((await outcome).status).toBe('checked')
  })

  it('writes nothing when a different tag answers after the yes', async () => {
    const { outcome, steps } = writeSpool(SPOOL, async () => true)
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(steps).toContain('checking_tag'))
    stub.tap(tapOf('04:99:88:77:66:55:44', []))
    const done = await outcome
    expect(done).toEqual({ status: 'failed', message: 'A different tag answered after the question. Nothing was written. Keep the same tag on the phone.', backupId: expect.any(String) })
    expect(stub.writes).toEqual([])
  })

  it('writes nothing when the tag holds other records after the yes', async () => {
    const { outcome, steps } = writeSpool(SPOOL, async () => true)
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(steps).toContain('checking_tag'))
    stub.tap(tapOf(UID, [openSpool]))
    const done = await outcome
    expect(done).toEqual({ status: 'failed', message: 'The tag changed after the question. Nothing was written. Write the tag again.', backupId: expect.any(String) })
    expect(stub.writes).toEqual([])
  })

  it('writes nothing when the run stops as the confirming tap lands (#9585)', async () => {
    const controller = new AbortController()
    const { outcome, steps } = writeSpool(SPOOL, async () => true, controller.signal)
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(steps).toContain('checking_tag'))
    // The tap's reading comes first, then the stop, before the run goes on.
    stub.tap(tapOf(UID, [openPrintTag]))
    controller.abort('expired')
    const done = await outcome
    expect(done).toEqual({ status: 'failed', message: 'Stopped. Nothing was written.', backupId: expect.any(String) })
    expect(steps).not.toContain('writing')
    expect(stub.writes).toEqual([])
  })

  it('writes nothing when a plain stop comes with the confirming tap', async () => {
    const controller = new AbortController()
    const { outcome, steps } = writeSpool(SPOOL, async () => true, controller.signal)
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(steps).toContain('checking_tag'))
    stub.tap(tapOf(UID, [openPrintTag]))
    controller.abort()
    const done = await outcome
    expect(done).toEqual({ status: 'failed', message: 'Stopped. Nothing was written.', backupId: expect.any(String) })
    expect(stub.writes).toEqual([])
  })

  it('asks for a second tap when the tag does not answer again after the yes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { outcome, steps } = writeSpool(SPOOL, async () => true)
      stub.tap(tapOf(UID, [openPrintTag]))
      await vi.waitFor(() => expect(steps).toContain('checking_tag'))
      await vi.advanceTimersByTimeAsync(TAP_AGAIN_MS + 100)
      expect(steps.at(-1)).toBe('tap_to_write')
      stub.tap(tapOf(UID, [openPrintTag]))
      await vi.waitFor(() => expect(steps).toContain('reading_back'))
      stub.tap(tapOf(UID, lastWrite(stub)))
      expect((await outcome).status).toBe('checked')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the tag as it is when the person says no', async () => {
    const { outcome } = writeSpool(SPOOL, async () => false)
    stub.tap(tapOf(UID, [openPrintTag]))
    const done = await outcome
    expect(done).toEqual({ status: 'failed', message: 'This tag holds OpenPrintTag data. The tag keeps it. Nothing was written.', backupId: expect.any(String) })
    expect(stub.writes).toEqual([])
  })

  it("asks before it writes over another spool's record", async () => {
    const asked: TagHolds[] = []
    const { outcome } = writeSpool(spoolId(5), async (holds) => {
      asked.push(holds)
      return false
    })
    // Spool #3 holds this tag in the seed.
    stub.tap(tapOf(UID, [openSpool]))
    const done = await outcome
    expect(asked).toEqual([{ kind: 'other_spool', spool: 'spool #3' }])
    expect(done.status === 'failed' && done.message).toBe('This tag holds the record of spool #3. The tag keeps it. Nothing was written.')
    expect(stub.writes).toEqual([])
  })

  it("writes a spool's own tag again without a question", async () => {
    const log = sent()
    try {
      const { outcome, steps } = writeSpool(SPOOL, () => Promise.reject(new Error('asked')))
      stub.tap(tapOf(UID, [openSpool]))
      await waitFor(() => expect(steps).toContain('reading_back'))
      stub.tap(tapOf(UID, lastWrite(stub)))
      expect((await outcome).status).toBe('checked')
      // The read that finds the tag's spool is a lookup, after the records and before the write.
      expect(log.lines.slice(0, 3)).toEqual(['POST /api/v1/filament/tags/backups', `POST /api/v1/filament/spools/${SPOOL}/tag-records`, 'POST /api/v1/filament/tags/reads'])
    } finally {
      log.off()
    }
  })

  it('writes nothing, asks nothing and keeps the backup when the tag cannot be looked up', async () => {
    server.use(http.post('/api/v1/filament/tags/reads', () => HttpResponse.json({ title: 'Internal Server Error', status: 500, detail: 'the store is down' }, { status: 500 })))
    const asked: TagHolds[] = []
    const { outcome } = writeSpool(SPOOL, async (holds) => {
      asked.push(holds)
      return true
    })
    stub.tap(tapOf(UID, [openSpool]))
    const done = await outcome
    // The backup was taken before the guard's read, so its id stays with the outcome.
    expect(done).toEqual({ status: 'failed', message: 'ScadBuddy could not read what the tag holds, so nothing was written: the store is down', backupId: expect.any(String) })
    expect(asked).toEqual([])
    expect(stub.writes).toEqual([])
  })

  describe('a tag that reads as blank (#9566)', () => {
    /** A spool write, as "Write tag" runs it, that records each question and each "cannot check" note. */
    const writeBlank = (answer?: boolean) => {
      const asked: TagHolds[] = []
      let unchecked = 0
      const steps: WriteStep[] = []
      const outcome = writeWithBackup({
        session,
        reason: 'spool_write',
        target: { kind: 'spool', id: SPOOL },
        confirmOverwrite:
          answer === undefined
            ? undefined
            : async (holds) => {
                asked.push(holds)
                return answer
              },
        onUnchecked: () => void (unchecked += 1),
        prepare: (now, backupId) => spoolTagRecords(SPOOL, { uid: now.uid, records: now.records, backup_id: backupId }).then((records) => records.records),
        confirm: (now, backupId, records, back) => spoolTagWritten(SPOOL, { uid: now.uid, backup_id: backupId, sent: records, read_back: back.records }),
        onStep: (step) => steps.push(step),
      })
      return { outcome, steps, asked, unchecked: () => unchecked }
    }

    it('says it cannot check a blank tag in a browser, and writes it with no question', async () => {
      const { outcome, steps, asked, unchecked } = writeBlank(true)
      stub.tap({ serialNumber: UID, records: [] })
      await waitFor(() => expect(steps).toContain('reading_back'))
      expect(unchecked()).toBe(1)
      expect(asked).toEqual([])
      stub.tap(tapOf(UID, lastWrite(stub)))
      expect((await outcome).status).toBe('checked')
    })

    it("asks before it writes over data the app found outside an NDEF message", async () => {
      const { outcome, steps, asked, unchecked } = writeBlank(false)
      stub.tap({ serialNumber: UID, records: [], tag: { tech: 'ndef_formatable', raw_memory: 'data' } })
      const done = await outcome
      expect(asked).toEqual([{ kind: 'raw_data' }])
      expect(unchecked()).toBe(0)
      expect(done.status === 'failed' && done.message).toBe("This tag holds data outside an NDEF message, maybe another app's. The tag keeps it. Nothing was written.")
      expect(steps).not.toContain('writing')
      expect(stub.writes).toEqual([])
    })

    it('refuses such a tag when no one can be asked', async () => {
      const { outcome } = writeBlank()
      stub.tap({ serialNumber: UID, records: [], tag: { tech: 'ndef_formatable', raw_memory: 'data' } })
      const done = await outcome
      expect(done.status === 'failed' && done.message).toBe("This tag holds data outside an NDEF message, maybe another app's. Nothing was written.")
      expect(stub.writes).toEqual([])
    })

    it('writes with no note when the app found the memory blank', async () => {
      const { outcome, steps, asked, unchecked } = writeBlank(true)
      stub.tap({ serialNumber: UID, records: [], tag: { tech: 'ndef', raw_memory: 'blank' } })
      await waitFor(() => expect(steps).toContain('reading_back'))
      stub.tap(tapOf(UID, lastWrite(stub)))
      expect((await outcome).status).toBe('checked')
      expect(asked).toEqual([])
      expect(unchecked()).toBe(0)
    })
  })

  it('does not guard a restore, which puts a backup back by choice', async () => {
    const outcome = writeWithBackup({ session, reason: 'restore', prepare: async () => [openSpool], confirm: async () => null, onStep: () => {} })
    stub.tap(tapOf(UID, [openPrintTag]))
    await waitFor(() => expect(stub.writes).toHaveLength(1))
    stub.tap(tapOf(UID, lastWrite(stub)))
    expect((await outcome).status).toBe('checked')
  })
})

describe('the tag size check (#8362)', () => {
  let stub: NdefStub
  let session: NfcSession
  beforeEach(async () => {
    stub = installNdefStub()
    session = new NfcSession()
    await session.start()
  })
  afterEach(() => {
    session.stop()
    stub.restore()
  })

  it('counts an NDEF message as Android does', () => {
    expect(ndefMessageBytes([])).toBe(3)
    expect(ndefMessageBytes([{ record_type: 'empty', data_hex: '' }])).toBe(3)
    // Header, type length, payload length (SR), "application/json" (16), 2 bytes.
    expect(ndefMessageBytes([{ record_type: 'mime', media_type: 'application/json', data_hex: '7b7d' }])).toBe(21)
    // 300 bytes: a 4-byte payload length.
    expect(ndefMessageBytes([{ record_type: 'mime', media_type: 'application/json', data_hex: '00'.repeat(300) }])).toBe(2 + 4 + 16 + 300)
    // Status byte and "en", then the text.
    expect(ndefMessageBytes([{ record_type: 'text', data_hex: '6869' }])).toBe(2 + 1 + 1 + 1 + 2 + 2)
  })

  it('stops before the write when the record is bigger than the tag holds', async () => {
    const outcome = writeWithBackup({
      session,
      reason: 'spool_write',
      prepare: (now, backupId) => spoolTagRecords(SPOOL, { uid: now.uid, records: now.records, backup_id: backupId }).then((answer) => answer.records),
      confirm: () => Promise.resolve(null),
      onStep: () => {},
    })
    stub.tap({ serialNumber: UID, records: [], tag: { chip: 'NTAG213', user_bytes: 144, max_ndef_bytes: 40, writable: true } })
    const done = await outcome
    expect(done.status).toBe('failed')
    expect(done.status === 'failed' && done.message).toMatch(/^This tag holds 40 bytes; the record needs \d+\. Nothing was written\.$/)
    expect(done.status === 'failed' && done.backupId).toBeTruthy()
    expect(stub.writes).toHaveLength(0)
  })
})

describe('clearTag (#8362)', () => {
  let stub: NdefStub
  let session: NfcSession
  let steps: WriteStep[]
  beforeEach(async () => {
    stub = installNdefStub()
    session = new NfcSession()
    await session.start()
    steps = []
  })
  afterEach(() => {
    session.stop()
    stub.restore()
  })

  /** Starts a clear of the tag once it is read, so a tap after it reaches the run. */
  const clear = async (tagId: string) => {
    const tag = await getTag(tagId)
    return { outcome: clearTag({ session, tag, onStep: (step) => steps.push(step) }) }
  }

  it('backs up, writes one empty record, checks it, then takes the tag off its spool', async () => {
    const log = sent()
    try {
      const { outcome } = await clear(TAG.MOVED)
      stub.tap(tapOf(UID, [{ record_type: 'mime', media_type: 'application/json', data_hex: '7b7d' }]))
      await waitFor(() => expect(steps).toContain('reading_back'))
      expect(stub.writes.at(-1)).toEqual([{ recordType: 'empty' }])
      stub.tap({ serialNumber: UID, records: [{ recordType: 'empty', data: new Uint8Array() }] })
      const done = await outcome
      expect(done.status).toBe('checked')
      expect(done.status === 'checked' && done.result?.next).toBe('bind_or_create')
      expect(log.lines.filter((line) => !line.startsWith('GET'))).toEqual([
        'POST /api/v1/filament/tags/backups',
        `DELETE /api/v1/filament/tags/${TAG.MOVED}/binding`,
        'POST /api/v1/filament/tags/reads',
      ])
      const tag = await getTag(TAG.MOVED)
      expect(tag.binding).toBeNull()
      expect(tag.history?.[0]).toMatchObject({ spool_id: spoolId(3), reason: 'cleared' })
    } finally {
      log.off()
    }
  })

  it('never writes a Bambu tag', async () => {
    const { outcome } = await clear(TAG.BLACK)
    stub.tap({ serialNumber: 'a1:b2:c3:d4', records: [], tag: { tech: 'mifare_classic' } })
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: null })
    expect(done.status === 'failed' && done.message).toMatch(/Bambu \(MIFARE Classic\) tag\. ScadBuddy never writes one/)
    expect(stub.writes).toHaveLength(0)
  })

  it('clears only the tag on screen', async () => {
    const { outcome } = await clear(TAG.MOVED)
    stub.tap({ serialNumber: '04:ff:ee:00:11:22:33:44', records: [] })
    const done = await outcome
    expect(done).toMatchObject({ status: 'failed', backupId: null })
    expect(done.status === 'failed' && done.message).toMatch(/^A different tag answered/)
    expect(stub.writes).toHaveLength(0)
    expect((await getTag(TAG.MOVED)).binding).not.toBeNull()
  })
})
