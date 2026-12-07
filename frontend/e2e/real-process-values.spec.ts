import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { zipEntries } from './zip'

/**
 * #9992 — a filament preset's process values on a real Bambu Studio slice, on the real
 * stack (`e2e-stack/compose.yaml`: scadbuddy-core serving the area `filament-presets`, the
 * native slicer worker and the fake H2C).
 *
 * Through the API only, it makes two filament presets from Bambu's "Bambu PLA Basic @BBL
 * H2C" ("E2E line" and "E2E other"), gives each process values (`process_overrides.<key>`),
 * forks "E2E line" as "E2E colour", which owns its own `outer_wall_speed`, changes the base's
 * `initial_layer_speed` and pulls the fork. Then it prints the Name Keychain's two-colour
 * output twice over the LAN on the fake printer, with the print dialog's own choices
 * (its background-slice body), slot 1 on the fork, slot 2 on "E2E other" with a part
 * setting `outer_wall_speed` of the dialog's own. No route serves a background slice's
 * 3MF, so each print's sliced library file is the file read: downloaded, and read with
 * `zip.ts`.
 *
 * The first print applies the values: slot 1's parts hold the fork's `outer_wall_speed`,
 * slot 2's the dialog's (the dialog wins over the filament); print-wide, the most careful
 * of the slots (`slicing/process_values.py` `CAREFUL`): the lowest `initial_layer_speed`,
 * the pulled one, and the largest `elefant_foot_compensation`; and slot 1's own filament
 * setting `nozzle_temperature`. The second sends `filament_process_values: false`: no part
 * holds the fork's speed, and `initial_layer_speed` is the process preset's.
 *
 * `e2e-stack/run.sh` runs this file once, on its first stack, after the hot path, with:
 *
 *   E2E_BASE_URL            the app (http://127.0.0.1:18080)
 *   E2E_PROCESS_VALUES=1    this file's switch: without it (and E2E_BASE_URL) it skips
 *
 * and these default to the stack's ports:
 *
 *   E2E_CORE_URL            scadbuddy-core's own port, where the presets' routes are
 *                           (http://127.0.0.1:18082)
 */
const coreUrl = process.env.E2E_CORE_URL ?? 'http://127.0.0.1:18082'

/** The fake printer's trays (`e2e-stack/fake-printer/report.json`), as `real-hot-path.spec.ts` names them. */
const PINK = 'PLA pink in AMS-A slot 1'
const WHITE = 'PLA white in AMS-A slot 2'

/** The values the presets are given (`process_overrides.<key>`, Ruling 11). */
const LINE = {
  'process_overrides.outer_wall_speed': '150',
  'process_overrides.initial_layer_speed': '30',
  'process_overrides.elefant_foot_compensation': '0.2',
  nozzle_temperature: ['225'],
}
const OTHER = {
  'process_overrides.initial_layer_speed': '45',
  'process_overrides.elefant_foot_compensation': '0.1',
}
const FORK_OUTER_WALL = '140'
const BASE_INITIAL_LAYER = '25'
const DIALOG_OUTER_WALL = '120'

interface Preset {
  id: number
  ref: string
  version: number
  behind?: boolean
  document?: Record<string, unknown> | null
}

interface Run {
  id: string
  status: 'running' | 'succeeded' | 'failed'
  error?: unknown
  result?: { sliced_library_file_id?: number | null; lan_awaiting_clear?: boolean } | null
}

interface Part {
  slot: number
  settings: Record<string, string>
}

/**
 * A filament preset write on core: one `Idempotency-Key` for the write, sent again with
 * the same body while core answers 503 `preset_write_pending` (its activity still runs).
 */
async function presetWrite(
  request: APIRequestContext,
  method: 'POST' | 'PATCH',
  path: string,
  data: unknown,
): Promise<Preset> {
  const headers = { 'Idempotency-Key': randomUUID() }
  const deadline = Date.now() + 120_000
  for (;;) {
    const response = await request.fetch(`${coreUrl}/api/v1/filament/presets${path}`, { method, data, headers })
    const body = (await response.json()) as { code?: string; preset?: Preset } & Preset
    if (response.status() === 503 && body.code === 'preset_write_pending' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2_000))
      continue
    }
    expect([200, 201], `${method} ${path}: ${JSON.stringify(body)}`).toContain(response.status())
    // An edit answers `{changed, preset}`; a new preset answers the preset.
    return body.preset ?? body
  }
}

async function preset(request: APIRequestContext, id: number): Promise<Preset> {
  const response = await request.get(`${coreUrl}/api/v1/filament/presets/${id}`)
  expect(response.status(), `GET preset ${id}`).toBe(200)
  return (await response.json()) as Preset
}

/** A value as numbers: each item of a list, and each comma-separated one of a text (a per-extruder value). */
function numbers(value: unknown): number[] {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  return items.flatMap((item) => String(item).split(',')).map((text) => Number(text.trim()))
}

/** Every printed part of `Metadata/model_settings.config`: its slot (its `extruder`, else its object's) and its metadata. */
function partsOf(config: string): Part[] {
  const metadata = (block: string) =>
    Object.fromEntries([...block.matchAll(/<metadata\s+key="([^"]*)"\s+value="([^"]*)"/g)].map((m) => [m[1], m[2]]))
  return [...config.matchAll(/<object\b[^>]*>([\s\S]*?)<\/object>/g)].flatMap((object) => {
    const body = object[1]
    const own = metadata(body.replace(/<part\b[\s\S]*?<\/part>/g, ''))
    return [...body.matchAll(/<part\b([^>]*)>([\s\S]*?)<\/part>/g)]
      .filter((part) => !/subtype="/.test(part[1]) || /subtype="normal_part"/.test(part[1]))
      .map((part) => {
        const settings = metadata(part[2])
        return { slot: Number(settings.extruder ?? own.extruder), settings }
      })
  })
}

/**
 * Slot `slot`'s items of a per-filament list of `Metadata/project_settings.config`: by
 * `filament_self_index` when it lists one item per entry (a filament per extruder variant),
 * else the slot's place.
 */
function slotItems(settings: Record<string, unknown>, key: string, slot: number): unknown[] {
  const items = settings[key]
  expect(Array.isArray(items), `${key} is a list: ${JSON.stringify(items)}`).toBe(true)
  const list = items as unknown[]
  const self = settings.filament_self_index
  if (Array.isArray(self) && self.length === list.length) return list.filter((_, at) => String(self[at]) === String(slot))
  return [list[slot - 1]]
}

test.use({ trace: 'retain-on-failure' })

test.describe("a filament preset's process values on a real slice (real stack)", () => {
  test.skip(
    !process.env.E2E_BASE_URL || process.env.E2E_PROCESS_VALUES !== '1',
    'set E2E_BASE_URL and E2E_PROCESS_VALUES=1: e2e-stack/run.sh does',
  )
  test.describe.configure({ retries: 0 })

  test('a fork applies its process values per part and print-wide, and the switch turns them off', async ({
    page,
    request,
  }) => {
    test.setTimeout(1_200_000)

    // Core has no healthcheck in the stack: wait until it answers the presets' list.
    await expect
      .poll(async () => (await request.get(`${coreUrl}/api/v1/filament/presets`)).status(), {
        message: "GET /api/v1/filament/presets on core's port",
        timeout: 60_000,
      })
      .toBe(200)

    // The presets, from Bambu's system preset (Ruling 16), and their values.
    const system = 'Bambu PLA Basic @BBL H2C'
    let line = await presetWrite(request, 'POST', '/from-system', { kind: 'filament', system_name: system, name: 'E2E line' })
    let other = await presetWrite(request, 'POST', '/from-system', { kind: 'filament', system_name: system, name: 'E2E other' })
    line = await presetWrite(request, 'PATCH', `/${line.id}`, { expected_version: line.version, set: LINE })
    other = await presetWrite(request, 'PATCH', `/${other.id}`, { expected_version: other.version, set: OTHER })

    // The fork owns its outer wall speed; the base's initial layer speed changes after it,
    // and the pull brings that in.
    let fork = await presetWrite(request, 'POST', `/${line.id}/fork`, { name: 'E2E colour' })
    fork = await presetWrite(request, 'PATCH', `/${fork.id}`, {
      expected_version: fork.version,
      set: { 'process_overrides.outer_wall_speed': FORK_OUTER_WALL },
    })
    line = await presetWrite(request, 'PATCH', `/${line.id}`, {
      expected_version: line.version,
      set: { 'process_overrides.initial_layer_speed': BASE_INITIAL_LAYER },
    })
    expect((await preset(request, fork.id)).behind, 'the fork is behind its base').toBe(true)
    await presetWrite(request, 'POST', `/${fork.id}/pull`, { expected_version: fork.version, base_version: line.version })
    fork = await preset(request, fork.id)
    expect(fork.document?.process_overrides, 'the pulled fork').toEqual({
      outer_wall_speed: FORK_OUTER_WALL,
      initial_layer_speed: BASE_INITIAL_LAYER,
      elefant_foot_compensation: '0.2',
    })

    // The dialog's own choices, as `real-hot-path.spec.ts` makes them: slot 2 on the pink
    // tray, slot 1 on the white, changed by hand where the dialog suggests a shelf spool
    // the fake printer never loads. Each background slice's body is kept; the last is the
    // plan on screen once none runs.
    await page.goto('/')
    await page.getByRole('link', { name: /Name Keychain/ }).first().click()
    const generate = page.getByTestId('generate')
    await expect(generate).toBeEnabled({ timeout: 180_000 })
    await generate.click()
    await expect(page.getByText(/^Saved /)).toBeVisible({ timeout: 180_000 })

    let sliced: { path: string; body: Record<string, unknown> } | null = null
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && /\/print\/outputs\/[^/]+\/preview-slice$/.test(new URL(sent.url()).pathname)) {
        sliced = { path: new URL(sent.url()).pathname, body: sent.postDataJSON() as Record<string, unknown> }
      }
    })
    await page.getByTestId('print').click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog.getByText('ScadBuddy slices it and sends it to the printer over the LAN.')).toBeVisible({
      timeout: 60_000,
    })
    const first = dialog.getByTestId('filament-slot-1')
    const second = dialog.getByTestId('filament-slot-2')
    await expect(second.getByRole('radio', { name: new RegExp(PINK, 'i') })).toBeChecked({ timeout: 60_000 })
    const white = first.getByRole('radio', { name: new RegExp(WHITE, 'i') })
    const shelf = first.getByRole('radio', { name: /Neon City/i, checked: true })
    await expect(first.getByRole('radio', { name: new RegExp(`${WHITE}|Neon City`, 'i'), checked: true })).toBeVisible({
      timeout: 60_000,
    })
    if ((await shelf.count()) > 0) {
      await first.getByTestId('change-slot-1').click()
      await white.click()
    }
    await expect(white).toBeChecked()
    await expect(dialog.getByTestId('slice-time')).toHaveText(/\d/, { timeout: 300_000 })
    await expect(dialog.getByTestId('slice-status')).toHaveCount(0, { timeout: 300_000 })
    const asked = sliced as { path: string; body: Record<string, unknown> } | null
    expect(asked, "the dialog's background slice").not.toBeNull()
    if (!asked) return
    const output = asked.path.replace(/\/preview-slice$/, '')
    const choices = asked.body.choices as Record<string, unknown>
    const partSettings = (asked.body.part_settings ?? {}) as Record<string, Record<string, unknown>>

    /**
     * One print over the LAN with the dialog's body, the presets on slots 1 and 2 and the
     * dialog's part setting on slot 2, followed to its end on the fake printer; its sliced
     * library file's `model_settings.config` parts and `project_settings.config`.
     */
    async function printed(label: string, extra: Record<string, unknown>) {
      const data = {
        ...asked!.body,
        ...extra,
        path: 'native',
        request_id: randomUUID(),
        choices: {
          ...choices,
          filament_overrides: {
            '1': { source: 'local', id: fork.ref },
            '2': { source: 'local', id: other.ref },
          },
        },
        part_settings: { ...partSettings, '2': { ...partSettings['2'], outer_wall_speed: DIALOG_OUTER_WALL } },
      }
      // A run no worker has taken yet answers 503; the same request is the same run.
      let run: Run | null = null
      const deadline = Date.now() + 120_000
      while (!run) {
        const response = await request.post(`${output}/run`, { data })
        const body = (await response.json()) as Run
        if (response.status() === 503 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2_000))
          continue
        }
        expect([200, 202], `the ${label} print: ${JSON.stringify(body)}`).toContain(response.status())
        run = body
      }
      const id = run.id
      // To the end of its print: the run queued it, the printer finished it. A plate-clear
      // hold (`lan_require_plate_clear`, or a printer that holds an ended print) is answered.
      await expect
        .poll(
          async () => {
            run = (await (await request.get(`/api/v1/print/runs/${id}`)).json()) as Run
            if (run.status === 'failed') return `failed: ${JSON.stringify(run.error)}`
            if (run.result?.lan_awaiting_clear) await request.post(`/api/v1/print/runs/${id}/plate-cleared`)
            const progress = (await (await request.get(`${output}/progress`)).json()) as {
              run_id?: string
              stage?: string
            } | null
            return progress?.run_id === id ? progress.stage : 'not started'
          },
          { message: `the ${label} print`, timeout: 600_000, intervals: [2_000] },
        )
        .toBe('done')
      const file = (run as Run).result?.sliced_library_file_id
      expect(file, `the ${label} print's sliced library file`).toBeTruthy()
      const download = await request.get(`/api/v1/print/library/files/${file}/download`)
      expect(download.status(), `the ${label} print's sliced file`).toBe(200)
      const entries = zipEntries(await download.body())
      const model = entries.get('Metadata/model_settings.config')?.toString('utf8') ?? ''
      const project = entries.get('Metadata/project_settings.config')?.toString('utf8') ?? '{}'
      const parts = partsOf(model)
      console.log(
        `#9992 ${label}: sliced file ${file}, parts ${JSON.stringify(parts.map((part) => [part.slot, part.settings.outer_wall_speed ?? null]))}`,
      )
      return { parts, settings: JSON.parse(project) as Record<string, unknown> }
    }

    const on = await printed('first', {})
    const ofSlot = (slot: number) => on.parts.filter((part) => part.slot === slot)
    expect(ofSlot(1), "slot 1's parts").not.toHaveLength(0)
    expect(ofSlot(2), "slot 2's parts").not.toHaveLength(0)
    for (const part of ofSlot(1)) {
      expect(new Set(numbers(part.settings.outer_wall_speed)), "a slot 1 part's outer_wall_speed (the fork's)").toEqual(
        new Set([Number(FORK_OUTER_WALL)]),
      )
    }
    for (const part of ofSlot(2)) {
      expect(new Set(numbers(part.settings.outer_wall_speed)), "a slot 2 part's outer_wall_speed (the dialog's)").toEqual(
        new Set([Number(DIALOG_OUTER_WALL)]),
      )
    }
    expect(new Set(numbers(on.settings.initial_layer_speed)), 'initial_layer_speed: the lowest, after the pull').toEqual(
      new Set([Number(BASE_INITIAL_LAYER)]),
    )
    expect(new Set(numbers(on.settings.elefant_foot_compensation)), 'elefant_foot_compensation: the largest').toEqual(
      new Set([0.2]),
    )
    expect(new Set(numbers(slotItems(on.settings, 'nozzle_temperature', 1))), "slot 1's nozzle_temperature").toEqual(
      new Set([225]),
    )

    // The switch off: the process preset's values, and none of the fork's.
    const off = await printed('second', { filament_process_values: false })
    for (const part of off.parts) {
      expect(numbers(part.settings.outer_wall_speed), `a slot ${part.slot} part's outer_wall_speed`).not.toContain(
        Number(FORK_OUTER_WALL),
      )
    }
    const values = await request.post('/api/v1/print/process-values', { data: { choices } })
    expect(values.status(), 'the process preset values').toBe(200)
    const processPreset = ((await values.json()) as { values: Record<string, unknown> }).values
    expect(new Set(numbers(off.settings.initial_layer_speed)), "initial_layer_speed: the process preset's").toEqual(
      new Set(numbers(processPreset.initial_layer_speed)),
    )
  })
})
