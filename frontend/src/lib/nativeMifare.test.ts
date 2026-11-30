import { SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, describe, expect, it } from 'vitest'
import { takeMifare } from './nativeMifare'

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

  it('records the read as an nfc.read span with its block count, never the UID or data (#9097)', () => {
    const exporter = new InMemorySpanExporter()
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }))
    try {
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), block(2)] } }
      takeMifare('9CC69CE3')
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [block(1), { index: 2, dataHex: '00' }] } }
      takeMifare('9CC69CE3')
      window.ScadBuddyNfc = { native: true, lastMifare: { uid: '9CC69CE3', blocks: [{ index: 99, dataHex: block(1).dataHex }] } }
      expect(takeMifare('9CC69CE3')).toBeNull()
      const spans = exporter.getFinishedSpans()
      expect(spans.map((span) => [span.name, span.attributes])).toEqual([
        ['nfc.read', { 'nfc.kind': 'mifare_classic', 'nfc.outcome': 'complete', 'nfc.mifare.blocks': 2 }],
        ['nfc.read', { 'nfc.kind': 'mifare_classic', 'nfc.outcome': 'partial', 'nfc.mifare.blocks': 1 }],
        ['nfc.read', { 'nfc.kind': 'mifare_classic', 'nfc.outcome': 'error', 'nfc.mifare.blocks': 0, 'nfc.error.kind': 'no_usable_blocks' }],
      ])
      expect(spans[2]?.status.code).toBe(SpanStatusCode.ERROR)
      expect(JSON.stringify(spans.map((span) => span.attributes))).not.toMatch(/9CC69CE3|4131/i)
    } finally {
      trace.disable()
    }
  })

  it('is null in a browser without the app', () => {
    expect(takeMifare('9CC69CE3')).toBeNull()
  })
})
