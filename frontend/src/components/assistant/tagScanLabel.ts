import { isAmsReport, type TagReadView } from '../../api/tagReads'
import { amsUnitLabel } from '../../lib/filaments'
import { timeAgo } from '../../lib/format'

/** A colour a swatch may show: `#RRGGBB` or `#RRGGBBAA`. A tag is untrusted, so nothing else is drawn. */
const SWATCH_HEX = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/

/** A decoded field as text, or undefined when it is missing, empty or not a string. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function swatchColour(value: string | undefined): string | null {
  return value !== undefined && SWATCH_HEX.test(value) ? value : null
}

/**
 * #7905 — what a tag scan's chip says: the material, the colour of its swatch, the spool
 * that holds the tag and, for an AMS slot's read, the slot and when it reported. Every value
 * comes from the tag or the printer, so the chip renders each one as React text.
 */
export function tagScanLabel(
  view: TagReadView,
  now = Date.now(),
): { title: string; colour: string | null; spool: string; origin: string | null } {
  const spool = view.spool ? `Spool #${view.spool.number}` : 'No spool holds this tag'
  const decoded = view.decoded
  if (isAmsReport(decoded)) {
    const unit = view.ams_id === null ? 'AMS ?' : amsUnitLabel(view.ams_id)
    const tray = view.tray_id === null ? '?' : String(view.tray_id + 1)
    // `timeAgo` throws on a date that does not parse, so a bad report time says no time.
    const reportedAt = text(decoded.reported_at)
    const reported = reportedAt !== undefined && Number.isFinite(Date.parse(reportedAt)) ? `, reported ${timeAgo(reportedAt, now)}` : ''
    return {
      title: text(decoded.tray_sub_brands) ?? text(decoded.tray_type) ?? 'AMS tag',
      colour: swatchColour(text(decoded.tray_color) && `#${decoded.tray_color}`),
      spool,
      origin: `From ${unit}, slot ${tray}${reported}`,
    }
  }
  if (view.bambu) {
    return {
      title: text(decoded?.detailed_filament_type) ?? text(decoded?.filament_type) ?? 'Bambu tag',
      colour: swatchColour(text(decoded?.color)),
      spool,
      origin: null,
    }
  }
  return { title: view.uid ? `Tag ${view.uid}` : 'Tag with no UID', colour: null, spool, origin: null }
}
