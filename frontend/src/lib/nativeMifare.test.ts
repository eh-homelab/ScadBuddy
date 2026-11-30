import { trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'
import { mifareSpan, takeMifare } from './nativeMifare'

const block = (index: number) => ({ index, dataHex: '4131372d503100004746413137000000' })

describe('takeMifare', () => {
  afterEach(() => {
    delete window.ScadBuddyNfc
  })

  it('takes the app’s blocks for the tap of the same tag, once', () => {
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), block(2)] } }
    // The app hands the page the AMS's form of the serial number.
    expect(takeMifare('9c:c6:9c:e3:00:00:01:00')).toEqual({
      uid: '9CC69CE3',
      tag_type: 'mifare_classic',
      mifare_blocks: [
        { index: 1, data_hex: '4131372d503100004746413137000000' },
        { index: 2, data_hex: '4131372d503100004746413137000000' },
      ],
    })
    expect(takeMifare('9c:c6:9c:e3:00:00:01:00')).toBeNull()
  })

  it('leaves another tag’s blocks alone', () => {
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: 'DCAE1CE1', blocks: [block(1)] } }
    expect(takeMifare('04:a2:b3:c4')).toBeNull()
    expect(window.ScadBuddyNfc.lastMifare).not.toBeNull()
  })

  it('drops a block that is not 16 bytes at an index from 0 to 63', () => {
    window.ScadBuddyNfc = {
      native: true,
      lastMifare: { uid: '9CC69CE3', blocks: [block(1), { index: 64, dataHex: block(1).dataHex }, { index: 2, dataHex: '00' }] },
    }
    expect(takeMifare('9CC69CE3')?.mifare_blocks.map((b) => b.index)).toEqual([1])
  })

  it('records no span: NfcSession records the tap’s span (#9109)', () => {
    const exporter = new InMemorySpanExporter()
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }))
    try {
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), block(2)] } }
      expect(takeMifare('9CC69CE3')).not.toBeNull()
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [{ index: 99, dataHex: block(1).dataHex }] } }
      expect(takeMifare('9CC69CE3')).toBeNull()
      expect(exporter.getFinishedSpans()).toHaveLength(0)
    } finally {
      trace.disable()
    }
  })

  it('is null in a browser without the app', () => {
    expect(takeMifare('9CC69CE3')).toBeNull()
  })
})

describe('mifareSpan (#9097)', () => {
  afterEach(() => {
    delete window.ScadBuddyNfc
  })

  it('gives the read’s span with its block count, never the UID or data, and leaves the blocks for takeMifare', () => {
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), block(2)] } }
    expect(mifareSpan('9c:c6:9c:e3')).toEqual({ kind: 'mifare_classic', outcome: 'complete', blocks: 2 })
    expect(window.ScadBuddyNfc.lastMifare).not.toBeNull()
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), { index: 2, dataHex: '00' }] } }
    expect(mifareSpan('9CC69CE3')).toEqual({ kind: 'mifare_classic', outcome: 'partial', blocks: 1 })
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [{ index: 99, dataHex: block(1).dataHex }] } }
    const failed = mifareSpan('9CC69CE3')
    expect(failed).toEqual({ kind: 'mifare_classic', outcome: 'error', blocks: 0, error: 'no_usable_blocks' })
    expect(JSON.stringify(failed)).not.toMatch(/9CC69CE3|4131/i)
  })

  it('is null for another tag and in a browser without the app', () => {
    expect(mifareSpan('9CC69CE3')).toBeNull()
    window.ScadBuddyNfc = { native: true, lastMifare: { uid: 'DCAE1CE1', blocks: [block(1)] } }
    expect(mifareSpan('04:a2:b3:c4')).toBeNull()
  })
})
