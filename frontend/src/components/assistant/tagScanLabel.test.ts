import { describe, expect, it } from 'vitest'
import type { TagReadView } from '../../api/tagReads'
import { tagScanLabel } from './tagScanLabel'

const NOW = Date.parse('2026-12-02T12:00:00Z')

function view(values: Partial<TagReadView>): TagReadView {
  return {
    id: '62620009-0000-4000-8000-0000000000aa',
    tag_id: '62620009-0000-4000-8000-0000000000bb',
    at: '2026-11-26T10:00:00Z',
    source: 'phone',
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
    tag_kind: 'other',
    bambu: false,
    spool: null,
    ...values,
  }
}

describe('tagScanLabel (#7905)', () => {
  it("names the owner's measured Bambu tag of 2026-11-26 by its detailed type and colour", () => {
    const label = tagScanLabel(
      view({
        tag_kind: 'bambu_mifare',
        bambu: true,
        uid: 'A1B2C3D4',
        decoded: { guide_commit: 'x', variant_id: 'A00-N0', material_id: 'GFA00', filament_type: 'PLA', detailed_filament_type: 'PLA Basic', color: '#9D432CFF' },
        spool: { id: 's', number: 142 },
      }),
    )
    expect(label.title).toBe('PLA Basic')
    expect(label.colour?.startsWith('#9D432C')).toBe(true)
    expect(label.spool).toBe('Spool #142')
    expect(label.origin).toBeNull()
  })

  it('falls back to the filament type, then to "Bambu tag"', () => {
    expect(tagScanLabel(view({ bambu: true, decoded: { filament_type: 'PETG' } })).title).toBe('PETG')
    expect(tagScanLabel(view({ bambu: true, decoded: null })).title).toBe('Bambu tag')
  })

  it('names an AMS read by its sub-brand and says which slot reported it, and when', () => {
    const label = tagScanLabel(
      view({
        source: 'ams',
        bambu: true,
        ams_id: 1,
        tray_id: 2,
        decoded: { format: 'ams_report', decoder_version: 1, reported_at: '2026-12-02T11:55:00Z', bambu: true, tray_type: 'PLA', tray_sub_brands: 'PLA Matte', tray_color: '9D432CFF' },
        spool: null,
      }),
      NOW,
    )
    expect(label).toEqual({ title: 'PLA Matte', colour: '#9D432CFF', spool: 'No spool holds this tag', origin: 'From AMS-B, slot 3, reported 5 minutes ago' })
  })

  it('falls back to the tray type, then to "AMS tag", and shows no swatch for a colour that is not hex', () => {
    const ams = (decoded: Record<string, unknown>) =>
      tagScanLabel(view({ source: 'ams', ams_id: 0, tray_id: 0, decoded: { format: 'ams_report', decoder_version: 1, reported_at: '2026-12-02T11:59:00Z', bambu: false, ...decoded } }), NOW)
    expect(ams({ tray_type: 'PETG', tray_color: '00FF00' }).title).toBe('PETG')
    expect(ams({ tray_type: 'PETG', tray_color: '00FF00' }).colour).toBe('#00FF00')
    expect(ams({}).title).toBe('AMS tag')
    expect(ams({}).colour).toBeNull()
    expect(ams({ tray_color: 'red;background:url(x)' }).colour).toBeNull()
  })

  it('leaves out when the slot reported, for a missing or invalid report time', () => {
    const ams = (reported: Record<string, unknown>) =>
      tagScanLabel(view({ source: 'ams', ams_id: 0, tray_id: 1, decoded: { format: 'ams_report', decoder_version: 1, bambu: true, tray_type: 'PLA', ...reported } as never }), NOW)
    expect(ams({}).origin).toBe('From AMS-A, slot 2')
    expect(ams({ reported_at: 'not a date' }).origin).toBe('From AMS-A, slot 2')
  })

  it('names the AMS unit as the Printers page does, and says ? for an id the read lacks', () => {
    const origin = (ams_id: number | null, tray_id: number | null) =>
      tagScanLabel(view({ source: 'ams', ams_id, tray_id, decoded: { format: 'ams_report', decoder_version: 1, bambu: true, tray_type: 'PLA' } as never }), NOW).origin
    expect(origin(3, 3)).toBe('From AMS-D, slot 4')
    expect(origin(128, 0)).toBe('From HT-A, slot 1')
    expect(origin(null, null)).toBe('From AMS ?, slot ?')
  })

  it('names an NDEF read with no decode by its UID, with no colour', () => {
    expect(tagScanLabel(view({ uid: '04A1B2C3D4E5F6', tag_type: 'ntag215', records: [], spool: { id: 's', number: 3 } }))).toEqual({
      title: 'Tag 04A1B2C3D4E5F6',
      colour: null,
      spool: 'Spool #3',
      origin: null,
    })
  })

  it('keeps a material name that looks like markup as plain text', () => {
    const label = tagScanLabel(view({ bambu: true, decoded: { detailed_filament_type: '<script>alert(1)</script>', color: 'javascript:alert(1)' } }))
    expect(label.title).toBe('<script>alert(1)</script>')
    expect(label.colour).toBeNull()
  })
})
