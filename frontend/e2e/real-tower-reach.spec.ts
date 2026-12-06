import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'

/**
 * #9441 — a real Bambu Studio slice of an H2C plate whose prime tower brim stands
 * `BRIM_OVERRUN` (0.5 mm) inside the reach of both extruders (x 25..325,
 * `backend/scadbuddy/render/plate.py` `tower_reaches`), on the real stack
 * (`e2e-stack/compose.yaml`: the native slicer worker and its Bambu Studio, and the fake
 * H2C).
 *
 * The plate is the Name Keychain's two-colour output, sliced as the print dialog asks for
 * it: the test reads the dialog's own background-slice body and sends it again with process
 * overrides that put the tower where it wants (`wipe_tower_x`/`wipe_tower_y`, as the
 * dialog's "Move the prime tower" does), fix the brim at `PRIME_TOWER_BRIM` (3 mm,
 * `prime_tower_brim_width`; the keychain is too short for the auto brim to reach it) and
 * turn "No sparse layers" off (`wipe_tower_no_sparse_layers`).
 * It slices once with the brim 0.5 mm right of x 25 (the right nozzle's reach), and once
 * with it 0.5 mm left of x 325 (the left nozzle's reach), so whichever nozzle prints the
 * brim prints it 0.5 mm from its own reach edge in one of the two. The second tower's place
 * takes the tower's width from the first slice's toolpath. Each slice must complete, and
 * its toolpath's tower must reach to within 1 mm of that edge without passing it.
 *
 * `e2e-stack/run.sh` runs this file once, on its first stack, with:
 *
 *   E2E_BASE_URL       the app (http://127.0.0.1:18080)
 *   E2E_TOWER_REACH=1  this file's switch: without it (and E2E_BASE_URL) it skips
 */

/** `render/plate.py` `BRIM_OVERRUN` and `PRIME_TOWER_BRIM`, mm. */
const BRIM_OVERRUN = 0.5
const BRIM = 3
/** The H2C's x range that both extruders reach (`render/plate_profiles.py`). */
const REACH = { min: 25, max: 325 }
/** The tower's y: clear of the keychain, which the send centres on the plate. */
const TOWER_Y = 140
/**
 * The tower's side as ScadBuddy estimates it for two filaments on the H2C
 * (`render/plate.py` `tower_footprint`), for the second slice when the first gave no
 * toolpath to measure.
 */
const ESTIMATED_SIDE = 35.514

interface SlicePreview {
  job_id: number
  status: string
  failure?: string | null
  slots?: { slot_id: number; side?: 'L' | 'R' | null }[]
  warnings?: string[]
}

interface Extent {
  min: number
  max: number
  features: string[]
}

/** POST `path` with `data` until it answers 200: a 202 is the operation still running, and the same key follows it. */
async function started(request: APIRequestContext, path: string, data: unknown): Promise<{ job_id: number }> {
  const headers = { 'Idempotency-Key': randomUUID() }
  const deadline = Date.now() + 120_000
  for (;;) {
    const response = await request.post(path, { data, headers })
    const body = (await response.json()) as { job_id: number }
    expect([200, 202], `POST ${path}: ${JSON.stringify(body)}`).toContain(response.status())
    if (response.status() === 200) return body
    expect(Date.now(), `POST ${path} still running`).toBeLessThan(deadline)
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
}

/** The x extent of the toolpath's prime tower (`backend/scadbuddy/bambuddy/toolpath.py`'s format). */
function towerExtent(buffer: Buffer): Extent {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const headLength = view.getUint32(0, true)
  const header = JSON.parse(buffer.subarray(4, 4 + headLength).toString('utf8')) as { features: string[] }
  const tower = new Set(header.features.flatMap((name, index) => (/tower/i.test(name) ? [index + 1] : [])))
  let min = Infinity
  let max = -Infinity
  for (let at = 4 + headLength; at + 32 <= buffer.byteLength; at += 32) {
    if (!tower.has(view.getFloat32(at + 28, true))) continue
    const x0 = view.getFloat32(at, true)
    const x1 = view.getFloat32(at + 12, true)
    min = Math.min(min, x0, x1)
    max = Math.max(max, x0, x1)
  }
  return { min, max, features: header.features }
}

test.use({ trace: 'retain-on-failure' })

test.describe('prime tower brim at the H2C reach edge (real stack)', () => {
  test.skip(
    !process.env.E2E_BASE_URL || process.env.E2E_TOWER_REACH !== '1',
    'set E2E_BASE_URL and E2E_TOWER_REACH=1: e2e-stack/run.sh does',
  )
  test.describe.configure({ retries: 0 })

  test('a tower whose brim stands BRIM_OVERRUN inside each reach edge slices', async ({ page, request }) => {
    test.setTimeout(900_000)

    await page.goto('/')
    await page.getByRole('link', { name: /Name Keychain/ }).first().click()
    const generate = page.getByTestId('generate')
    await expect(generate).toBeEnabled({ timeout: 180_000 })
    await generate.click()
    await expect(page.getByText(/^Saved /)).toBeVisible({ timeout: 180_000 })

    // The dialog's own background slice: its body names the trays and choices it settled on.
    const asked = page.waitForRequest(
      (sent) => sent.method() === 'POST' && /\/print\/outputs\/[^/]+\/preview-slice/.test(sent.url()),
      { timeout: 120_000 },
    )
    await page.getByTestId('print').click()
    const sent = await asked
    const path = new URL(sent.url()).pathname
    const body = sent.postDataJSON() as Record<string, unknown>
    const output = path.replace(/\/preview-slice$/, '')

    async function slice(towerX: number, label: string): Promise<{ preview: SlicePreview; extent: Extent | null }> {
      const data = {
        ...body,
        process_overrides: {
          ...(body.process_overrides as Record<string, unknown> | undefined),
          prime_tower_brim_width: String(BRIM),
          // The keychain's `print_settings` turn "No sparse layers" on, whose keep-out
          // (about 96 mm from the objects) refuses a tower this near them for another
          // reason than the reach.
          wipe_tower_no_sparse_layers: '0',
          wipe_tower_x: [towerX.toFixed(3)],
          wipe_tower_y: [String(TOWER_Y)],
        },
      }
      const { job_id: job } = await started(request, path, data)
      let preview: SlicePreview = { job_id: job, status: 'running' }
      await expect
        .poll(
          async () => {
            preview = (await (await request.get(`${output}/preview-slices/${job}?slicer=native`)).json()) as SlicePreview
            return preview.status
          },
          { message: `the ${label} slice`, timeout: 300_000, intervals: [2_000] },
        )
        .not.toBe('running')
      let extent: Extent | null = null
      if (preview.status === 'completed') {
        const toolpath = await request.get(`${output}/preview-slices/${job}/toolpath?slicer=native`)
        expect(toolpath.status(), `the ${label} toolpath`).toBe(200)
        extent = towerExtent(await toolpath.body())
      }
      // The measurement, for #9441's record beside BRIM_OVERRUN.
      console.log(
        `#9441 ${label}: wipe_tower_x ${towerX.toFixed(3)}, status ${preview.status}, failure ${preview.failure ?? 'none'}, ` +
          `slot sides ${JSON.stringify(preview.slots?.map((slot) => [slot.slot_id, slot.side]) ?? [])}, ` +
          `tower x ${extent ? `${extent.min.toFixed(3)}..${extent.max.toFixed(3)}` : 'unread'}, ` +
          `features ${JSON.stringify(extent?.features ?? [])}`,
      )
      return { preview, extent }
    }

    // The brim's left edge at REACH.min + BRIM_OVERRUN.
    const leftX = REACH.min + BRIM_OVERRUN + BRIM
    const left = await slice(leftX, 'left edge')
    expect(left.preview.status, `left edge: ${left.preview.failure ?? ''}`).toBe('completed')
    expect(left.extent?.min, 'the tower reaches past x 25').toBeGreaterThanOrEqual(REACH.min)
    expect(left.extent?.min, 'the tower stands within 1 mm of x 25').toBeLessThan(REACH.min + 1)

    // The tower with its brim, as sliced: what it reaches past its corner on the right.
    const right = left.extent ? left.extent.max - leftX : ESTIMATED_SIDE + BRIM
    const overrun = left.extent ? REACH.min + BRIM_OVERRUN - left.extent.min : 0
    const rightX = REACH.max - BRIM_OVERRUN - (right - overrun)
    const second = await slice(rightX, 'right edge')
    expect(second.preview.status, `right edge: ${second.preview.failure ?? ''}`).toBe('completed')
    expect(second.extent?.max, 'the tower reaches past x 325').toBeLessThanOrEqual(REACH.max)
    expect(second.extent?.max, 'the tower stands within 1 mm of x 325').toBeGreaterThan(REACH.max - 1)
  })
})
