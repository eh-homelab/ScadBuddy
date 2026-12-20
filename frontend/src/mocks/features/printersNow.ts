import { HttpResponse, http } from 'msw'
import type { PrinterNow, PrintersNow } from '../../api/types'
import { pngResponse } from './library'
import { pictureResponse } from '../picture'
import { printersState } from './printers'

/**
 * #977 — what each printer is doing now: the H2C paused on the 2026-10-01 spaghetti
 * detection (a job Bambuddy started, which the history does not list), a print
 * ScadBuddy queued and linked (#3741; the history's printing print 37, so the History
 * list shows it once, #3745), and an idle printer.
 */
export const PRINTERS_NOW: PrinterNow[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    path: 'bambuddy',
    printer_id: 1,
    name: '3DP-31B-598',
    activity: 'paused',
    state: 'PAUSE',
    job_name: 'Bracket',
    progress: 32,
    layer: 9,
    total_layers: 90,
    remaining_minutes: 81,
    hms: [
      {
        code: '0C008042',
        description: 'Spaghetti detected: check the print.',
        description_source: 'bambuddy',
        listed: true,
        table: true,
        severity: 2,
        severity_label: 'serious',
        module: null,
      },
      // #9457 — a code no table has text for.
      {
        code: '0700220000020025',
        description: null,
        description_source: null,
        listed: false,
        table: true,
        severity: 2,
        severity_label: 'serious',
        module: 'AMS',
      },
    ],
    awaiting_plate_clear: false,
    archive_id: 90,
    linked: false,
    bambuddy_url: 'http://bambuddy.local/archives/90',
    // #5840: a Bambuddy with a page per archive (1.3.0 or later).
    bambuddy_archive_page: true,
    error: null,
    // #3742 — Bambuddy's cover of the job, through ScadBuddy's farm proxy.
    picture: '/api/v1/farm/printers/1/cover?archive=90',
    camera_live: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    path: 'bambuddy',
    printer_id: 2,
    name: '3DP-77A-114',
    activity: 'printing',
    state: 'RUNNING',
    job_name: 'Nova',
    progress: 66,
    layer: 40,
    total_layers: 79,
    remaining_minutes: 54,
    hms: [],
    awaiting_plate_clear: false,
    archive_id: 37,
    linked: true,
    bambuddy_url: null,
    bambuddy_archive_page: false,
    error: null,
    // #3741 — ScadBuddy queued it: a run of the keychain output sent the queue item
    // this printer prints.
    scadbuddy: {
      subject: 'output:luna-0001',
      output_id: 'luna-0001',
      library_file_id: null,
      slug: 'keychain',
      run_id: 'run-luna',
      archive_id: 37,
      matched_by: 'queue_item',
      plate: 1,
      sliced_library_file_id: null,
    },
    // #3742 — ScadBuddy's own picture of its job.
    picture: '/api/v1/outputs/luna-0001/thumbnail',
    camera_live: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    path: 'bambuddy',
    printer_id: 3,
    name: 'Spare',
    activity: 'idle',
    state: 'IDLE',
    job_name: null,
    progress: null,
    layer: null,
    total_layers: null,
    remaining_minutes: null,
    hms: [],
    awaiting_plate_clear: false,
    archive_id: null,
    linked: false,
    bambuddy_url: null,
    bambuddy_archive_page: false,
    error: null,
    // #7330 — recorded, with the live edge set up: its camera is the live view. Mocks
    // only: a real recorded printer has a LAN link (`camera/store.py` `_sources`).
    camera_live: true,
  },
]

const state: { printers: PrinterNow[] } = { printers: PRINTERS_NOW }

export function reset(): void {
  state.printers = PRINTERS_NOW
}

/** Replace what the printers report, for a test. */
export function setPrintersNow(printers: PrinterNow[]): void {
  state.printers = printers
}

/** The cards as `GET /print/printers/now` answers them now (#7330: the camera mocks). */
export function printersNowState(): PrinterNow[] {
  return withLan(state.printers)
}

/**
 * #3823 — the registry shows as the backend reports it: a card carries the id of the
 * row that links its Bambuddy printer, a row with a LAN link answers its card itself
 * (`path: 'native'`), and a row only the LAN reaches is a card with no Bambuddy id.
 */
function withLan(cards: PrinterNow[]): PrinterNow[] {
  const rows = printersState()
  const lan = rows.filter((row) => row.lan_host)
  const shown = cards.map((card) => {
    // A card's `id` is the registry row that links its Bambuddy printer, as the backend's is.
    const row = card.printer_id === null ? undefined : rows.find((entry) => entry.bambuddy_printer_id === card.printer_id)
    if (!row) return card
    return row.lan_host ? { ...card, id: row.id, path: 'native' as const } : { ...card, id: row.id }
  })
  const lanOnly = lan
    .filter((row) => row.bambuddy_printer_id == null)
    .map(
      (row): PrinterNow => ({
        ...IDLE,
        id: row.id,
        path: 'native',
        printer_id: null,
        name: row.name,
        camera_live: false,
      }),
    )
  // #8231: the backend's `camera_live` needs the printer recorded, and a printer whose
  // `camera_recording` is off is not.
  const recorded = (card: PrinterNow) => rows.find((row) => row.id === card.id)?.camera_recording !== false
  return [...shown, ...lanOnly].map((card) => (card.camera_live && !recorded(card) ? { ...card, camera_live: false } : card))
}

const IDLE = PRINTERS_NOW[2]!

/** #3742 — the mocked jobs' pictures: their output thumbnails and Bambuddy's images. */
const PICTURED_OUTPUTS = new Set(['luna-0001', 'luna-0002'])

export const handlers = [
  http.get('/api/v1/print/printers/now', () =>
    HttpResponse.json({ printers: printersNowState() } satisfies PrintersNow),
  ),
  http.get('/api/v1/farm/library/:id/thumbnail', () => pngResponse()),
  http.get('/api/v1/farm/archives/:id/thumbnail', () => pictureResponse()),
  http.get('/api/v1/farm/printers/:id/cover', () => pngResponse()),
  // Any other output's thumbnail is a picture.
  http.get('/api/v1/outputs/:id/thumbnail', ({ params }) =>
    PICTURED_OUTPUTS.has(String(params.id)) ? pngResponse() : pictureResponse(),
  ),
]
