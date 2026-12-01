import type { PrinterNow } from '../../api/types'

/** Each activity's badge: its label and its colours. */
export const ACTIVITY: Record<PrinterNow['activity'], { label: string; tone: string }> = {
  printing: { label: 'Printing', tone: 'border-primary/30 bg-muted' },
  paused: { label: 'Paused', tone: 'border-warn/40 bg-warn/10 text-warn' },
  idle: { label: 'Idle', tone: 'text-muted-foreground' },
  finished: { label: 'Finished', tone: 'border-ok/40 bg-ok/10 text-ok' },
  failed: { label: 'Failed', tone: 'border-warn/40 bg-warn/10 text-warn' },
  offline: { label: 'Offline', tone: 'border-dashed text-muted-foreground' },
  unknown: { label: 'Unknown', tone: 'text-muted-foreground' },
}

/** Which link answered for a card (`PrinterNow.path`); a printer never heard from has none. */
export const PATH_LABEL: Record<PrinterNow['path'], string | null> = { native: 'LAN', bambuddy: 'Bambuddy', none: null }

/** One printer's card as shown: its last good read, and why that is not this read. */
export interface NowCard {
  printer: PrinterNow
  /** When `printer` was read, in ms since the epoch. */
  seenAt: number
  /** Why the card is not current (a failed or empty read), or `null` while it is. */
  stale: string | null
}

/**
 * #3632 — why a card is not current, and when it was: "Last seen at 14:05 · <why>".
 * #5940 — a working job's row says the same, from the same card.
 */
export function lastSeen(card: NowCard): string {
  const at = new Date(card.seenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return `Last seen at ${at} · ${card.stale}`
}

const UNLISTED = 'Bambuddy did not list this printer in the last read.'

/**
 * #3632 — the cards after a read. A printer whose status read failed keeps its last
 * good card, and one the read left out keeps its card, each marked stale: a "Finished,
 * clear the plate" card must not vanish for a poll because one Bambuddy read was slow.
 */
export function mergeCards(previous: NowCard[] | null, read: PrinterNow[], now: number): NowCard[] {
  const before = new Map((previous ?? []).map((card) => [card.printer.id, card]))
  const cards = read.map((printer): NowCard => {
    const last = before.get(printer.id)
    if (printer.error && last && !last.printer.error) return { ...last, stale: printer.error }
    return { printer, seenAt: now, stale: null }
  })
  const listed = new Set(read.map((printer) => printer.id))
  for (const card of previous ?? []) {
    if (!listed.has(card.printer.id)) cards.push({ ...card, stale: card.stale ?? UNLISTED })
  }
  return cards
}
