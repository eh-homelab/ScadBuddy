import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { markUntrusted } from '../src/safety/untrusted.js'
import { EXTRACTORS, NATIVE_ID_BASE, RECORDED_WHEN_FAILED, resultJson, TOUCHES_NOTHING, type TouchedCall, touchesOf } from '../src/sessions/touched.js'
import { harnessTools } from '../src/tools/harness.js'
import { ALL_TOOLS } from '../src/tools/index.js'
import { SERVER_NAME } from '../src/tools/projections.js'
import { harnessPrincipal } from '../src/auth/principal.js'
import { z } from 'zod'
import { defineTool, ERROR_DETAIL_SOURCE, json, type Risk, runToolWithOutcome } from '../src/tools/registry.js'
import { RenderLimiter } from '../src/tools/renderLimits.js'
import { BACKEND, services } from './helpers/mcp.js'

// What a session touched (#931, src/sessions/touched.ts): the per-tool
// extractors, and that the harness projection reports each successful call.
// test/touched.pg.test.ts stores and reads them.

const C1 = 'a'.repeat(40)
const C2 = 'b'.repeat(40)
const O5 = '5'.repeat(32)

function result(data: unknown, tool = 'x') {
  // As the projection sees it: re-encoded as untrusted data (registry.ts runToolWithOutcome).
  return markUntrusted(json(data), tool)
}

function touches(name: string, input: Record<string, unknown>, data: unknown, risk: Risk = 'write') {
  return touchesOf({ name, risk }, input, result(data, name))
}

describe('NATIVE_ID_BASE', () => {
  it('is the backend print library\'s', () => {
    const ids = readFileSync(new URL('../../backend/scadbuddy/print_library/ids.py', import.meta.url), 'utf8')
    const found = /^NATIVE_ID_BASE = ([\d_]+)$/m.exec(ids)
    expect(found).not.toBeNull()
    expect(NATIVE_ID_BASE).toBe(Number((found?.[1] ?? '').replaceAll('_', '')))
  })
})

describe('the extractor registry', () => {
  it('names only registered tools', () => {
    const names = new Set(ALL_TOOLS.map((t) => t.name))
    expect(Object.keys(EXTRACTORS).filter((name) => !names.has(name))).toEqual([])
    expect([...TOUCHES_NOTHING].filter((name) => !names.has(name))).toEqual([])
    expect([...RECORDED_WHEN_FAILED].filter((name) => !names.has(name))).toEqual([])
  })

  it('reads a result out of its untrusted-data envelope', () => {
    expect(resultJson(result({ slug: 'box' }))).toEqual({ slug: 'box' })
    expect(resultJson({ content: [{ type: 'text', text: 'not json' }] })).toBeUndefined()
    expect(resultJson({ content: [] })).toBeUndefined()
  })
})

describe('extractors', () => {
  it('records a store migration as a modified setting of its pair', () => {
    expect(touches('store_migrate', { source: 'bambuddy', target: 's3' }, { workflow_id: 'w' }, 'outward')).toEqual([
      { type: 'setting', id: 'store_migration:bambuddy:s3', action: 'modified' },
    ])
  })

  it('records a revision with its parent and new commit', () => {
    expect(touches('update_source', { slug: 'box', base: C1, source: '' }, { slug: 'box', version: C2 })).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: C1, after: C2 },
    ])
    expect(touches('apply_patch', { slug: 'box', base: C1 }, { slug: 'box', version: C2 })[0]).toMatchObject({
      before: C1,
      after: C2,
    })
    expect(touches('write_source_file', { slug: 'box', name: 'lib.scad' }, { slug: 'box', version: C2 })).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: null, after: C2 },
    ])
  })

  it("records a file tool's revision from its own answer, and nothing for an unchanged write", () => {
    const written = { status: 'written', slug: 'box', file_path: 'model.scad', revision: C2, previous: C1, diff: '' }
    expect(touches('edit_file', { slug: 'box', file_path: 'model.scad' }, written)).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: C1, after: C2 },
    ])
    expect(touches('write_file', { slug: 'box' }, { status: 'unchanged', slug: 'box', file_path: 'model.scad', revision: C1 })).toEqual([])
    // Still running past the follow window: no revision to name yet.
    expect(touches('multi_edit', { slug: 'box' }, { status: 'running', operation_id: 'op', next: '' })).toEqual([
      { type: 'model', id: 'box', action: 'modified', model: 'box' },
    ])
  })

  it('never takes the restored revision as the parent of the restore', () => {
    // `commit` is what was restored FROM; the new commit's parent is not in the call.
    expect(touches('restore_version', { slug: 'box', commit: C1 }, { slug: 'box', version: C2 })).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: null, after: C2 },
    ])
  })

  it('leaves the parent null where the call names none', () => {
    for (const name of ['write_source_file', 'delete_source_file', 'set_readme', 'set_model_thumbnail']) {
      expect(touches(name, { slug: 'box' }, { slug: 'box', version: C2 })[0]).toMatchObject({ type: 'revision', before: null })
    }
  })

  // #1071: the backend's ModelRecord names the revision before it, whichever tool made it.
  it("takes every revision's parent from the record's previous_version", () => {
    const record = { slug: 'box', version: C2, previous_version: C1 }
    const revision = { type: 'revision', id: C2, action: 'created', model: 'box', before: C1, after: C2 }
    for (const name of ['write_source_file', 'delete_source_file', 'set_readme', 'delete_readme', 'set_model_thumbnail', 'delete_model_thumbnail', 'restore_version']) {
      expect(touches(name, { slug: 'box', commit: 'c'.repeat(40) }, record)).toEqual([revision])
    }
    expect(touches('apply_patch', { slug: 'box', base: C1 }, record)).toEqual([revision])
    expect(touches('update_from_upstream', { slug: 'box', action: 'merge' }, { model: record, taken: [] })).toEqual([revision])
    expect(touches('pin_library', { slug: 'box', name: 'BOSL2' }, record)[0]).toEqual(revision)
  })

  // #2158: a call with a `base` was refused unless the model was at it, so its commit is base's child.
  it("takes the call's own base over a previous_version that disagrees with it", () => {
    const other = 'd'.repeat(40)
    const record = { slug: 'box', version: C2, previous_version: other }
    for (const name of ['apply_patch', 'update_source']) {
      expect(touches(name, { slug: 'box', base: C1 }, record)[0]).toMatchObject({ before: C1, after: C2 })
    }
  })

  it('keeps the full previous_version when a short base agrees with it', () => {
    const record = { slug: 'box', version: C2, previous_version: C1 }
    expect(touches('apply_patch', { slug: 'box', base: C1.slice(0, 7) }, record)[0]).toMatchObject({ before: C1 })
  })

  it('records a revision tool with no new commit in its answer as a model change, never its slug as a revision', () => {
    expect(touches('update_source', { slug: 'box', base: C1 }, { slug: 'box' })).toEqual([
      { type: 'model', id: 'box', action: 'modified', model: 'box' },
    ])
    expect(touchesOf({ name: 'set_readme', risk: 'write' }, { slug: 'box' }, { content: [{ type: 'text', text: 'not json' }] })).toEqual([
      { type: 'model', id: 'box', action: 'modified', model: 'box' },
    ])
  })

  it("records an upstream merge as a revision, and dismiss or detach as a model change", () => {
    expect(
      touches('update_from_upstream', { slug: 'mine', action: 'merge' }, { model: { slug: 'mine', version: C2 }, taken: [] }),
    ).toEqual([{ type: 'revision', id: C2, action: 'created', model: 'mine', before: null, after: C2 }])
    expect(touches('update_from_upstream', { slug: 'mine', action: 'detach' }, { slug: 'mine', version: C1 })).toEqual([
      { type: 'model', id: 'mine', action: 'modified', model: 'mine', after: C1 },
    ])
  })

  it('records models created, duplicated, changed and deleted', () => {
    expect(touches('create_model', { name: 'Box' }, { slug: 'box', version: C1 })).toEqual([
      { type: 'model', id: 'box', action: 'created', model: 'box', before: null, after: C1 },
    ])
    expect(touches('duplicate_model', { slug: 'builtin:box', name: 'Mine' }, { slug: 'mine', version: C1 })[0]).toMatchObject({
      id: 'mine',
      before: 'builtin:box',
    })
    expect(touches('create_from_template', { from: 'blank', name: 'B' }, { slug: 'b' })[0]).toMatchObject({ before: null })
    expect(touches('update_model_details', { slug: 'box', name: 'Big box' }, { slug: 'box', version: C2 })).toEqual([
      { type: 'model', id: 'box', action: 'modified', model: 'box', after: C2 },
    ])
    expect(touches('delete_model', { slug: 'box' }, { deleted: 'box' }, 'outward')).toEqual([
      { type: 'model', id: 'box', action: 'deleted', model: 'box' },
    ])
  })

  // #1071: a deleted output names its model, so a lookup by model finds it.
  it('records a deleted output with the model its answer names', () => {
    expect(touches('delete_output', { output_id: 'o1' }, { deleted: 'o1', slug: 'box' }, 'outward')).toEqual([
      { type: 'output', id: 'o1', action: 'deleted', model: 'box' },
    ])
    expect(touches('delete_output', { output_id: 'o1' }, { deleted: 'o1' }, 'outward')).toEqual([
      { type: 'output', id: 'o1', action: 'deleted', model: null },
    ])
  })

  it('records a renamed output as modified, under the model its answer names (#2288)', () => {
    expect(touches('rename_output', { output_id: 'o1', name: 'x' }, { id: 'o1', slug: 'box' }, 'write')).toEqual([
      { type: 'output', id: 'o1', action: 'modified', model: 'box' },
    ])
  })

  it('records presets and assets', () => {
    expect(touches('save_preset', { slug: 'box', name: 'Tall' }, { id: 'p1', name: 'Tall' })).toEqual([
      { type: 'preset', id: 'p1', action: 'created', model: 'box' },
    ])
    expect(touches('duplicate_preset', { slug: 'box', preset_id: 'p1', name: 'Copy' }, { id: 'p2' })).toEqual([
      { type: 'preset', id: 'p2', action: 'created', model: 'box', before: 'p1' },
    ])
    expect(touches('update_preset', { slug: 'box', preset_id: 'p1' }, { id: 'p1' })[0]).toMatchObject({ action: 'modified' })
    expect(touches('delete_preset', { slug: 'box', preset_id: 'p1' }, { deleted: 'p1' }, 'outward')[0]).toMatchObject({
      action: 'deleted',
    })
    expect(touches('upload_asset', { slug: 'box', filename: 'a.svg' }, { id: 'sha', name: 'a.svg' })).toEqual([
      { type: 'asset', id: 'sha', action: 'created', model: 'box' },
    ])
  })

  it('records a withdrawn render as its job modified (#4968), and a running one still answered', () => {
    expect(touches('withdraw_render', { job_id: 'j1' }, { job_id: 'j1', status: 'cancelled' })).toEqual([
      { type: 'render_job', id: 'j1', action: 'modified', model: null },
    ])
    // Still running for another claimant: the call took this caller's claim all the same.
    expect(touches('withdraw_render', { job_id: 'j1' }, { job_id: 'j1', status: 'running' })).toEqual([
      { type: 'render_job', id: 'j1', action: 'modified', model: null },
    ])
  })

  it('records a render, and the output it saved', () => {
    const job = { job_id: 'j1', status: 'done', model_version: C1 }
    expect(touches('render_model', { slug: 'box', params: {} }, job)).toEqual([
      { type: 'render_job', id: 'j1', action: 'created', model: 'box', after: C1 },
    ])
    expect(touches('render_model', { slug: 'box' }, { ...job, output: { id: 'o1', slug: 'box' } })).toEqual([
      { type: 'render_job', id: 'j1', action: 'created', model: 'box', after: C1 },
      { type: 'output', id: 'o1', action: 'created', model: 'box' },
    ])
    expect(touches('save_output', { slug: 'box', job_id: 'j1' }, { id: 'o2', slug: 'box' })).toEqual([
      { type: 'output', id: 'o2', action: 'created', model: 'box' },
    ])
    // #1864: an arrange saves its output under the template it was filed under.
    expect(touches('arrange', { objects: [] }, { job_id: 'j2', slug: 'lid', output: { id: 'o3', slug: 'lid' } })).toEqual([
      { type: 'output', id: 'o3', action: 'created', model: 'lid' },
    ])
    expect(touches('arrange', { objects: [] }, { job_id: 'j2', slug: 'lid', status: 'running' })).toEqual([])
  })

  it('records prints, with what they printed', () => {
    // `print` is Bambuddy's queue item id from either tool, so the two are one id space.
    expect(
      touches('print_output', { output_id: 'o1' }, { id: 'r1', status: 'done', result: { queue_item_ids: [12, 13] } }, 'outward'),
    ).toEqual([
      { type: 'print_run', id: 'r1', action: 'created', before: 'o1' },
      { type: 'print', id: '12', action: 'created', before: 'o1' },
      { type: 'print', id: '13', action: 'created', before: 'o1' },
    ])
    // Still slicing: the run, and no queue item yet.
    expect(touches('print_output', { output_id: 'o1' }, { id: 'r1', status: 'running', result: null }, 'outward')).toEqual([
      { type: 'print_run', id: 'r1', action: 'created', before: 'o1' },
    ])
    // #9480: Print again is a print run; `before` is the archive printed again.
    expect(touches('print_again', { archive_id: 7 }, { id: 'r2', status: 'done', result: { queue_item_ids: [12] } }, 'outward')).toEqual([
      { type: 'print_run', id: 'r2', action: 'created', before: '7' },
      { type: 'print', id: '12', action: 'created', before: '7' },
    ])
  })

  it('records a library file printed, filed or remembered by its subject (#1756)', () => {
    expect(
      touches('print_output', { library_file_id: 42 }, { id: 'r1', status: 'done', result: { queue_item_ids: [12] } }, 'outward'),
    ).toEqual([
      { type: 'print_run', id: 'r1', action: 'created', before: 'library:42' },
      { type: 'print', id: '12', action: 'created', before: 'library:42' },
    ])
    expect(touches('file_output_under_project', { library_file_id: 42 }, { project_id: 9 }, 'outward')).toEqual([
      { type: 'project', id: '9', action: 'modified', before: 'library:42' },
    ])
    expect(touches('remember_model_print_choices', { library_file_id: 42, tier: 'fine' }, {})).toEqual([
      { type: 'setting', id: 'print_choices:library:42', action: 'modified', model: null },
    ])
  })

  it('records a fetched asset as an upload does', () => {
    expect(touches('fetch_asset', { slug: 'box', url: 'https://x.test/a.png' }, { id: 'f'.repeat(64), kind: 'image' }, 'outward')).toEqual([
      { type: 'asset', id: 'f'.repeat(64), action: 'created', model: 'box' },
    ])
  })

  it("records a library pin as the model's revision and the library, by name", () => {
    const record = { slug: 'box', version: C2 }
    // A pin answers whether the model pinned that name before it (#1307): a re-pin is `modified`.
    const fresh = { ...record, pinned_before: false }
    expect(touches('pin_library', { slug: 'box', name: 'BOSL2' }, fresh)).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: null, after: C2 },
      { type: 'library', id: 'BOSL2', action: 'created', model: 'box' },
    ])
    expect(touches('pin_library_from_url', { slug: 'box', name: 'lib', url: 'https://g.test/x.git', ref: 'v1' }, fresh, 'outward')[1]).toEqual(
      { type: 'library', id: 'lib', action: 'created', model: 'box' },
    )
    for (const name of ['pin_library', 'pin_library_from_url']) {
      expect(touches(name, { slug: 'box', name: 'BOSL2' }, { ...record, pinned_before: true })[1], name).toEqual(
        { type: 'library', id: 'BOSL2', action: 'modified', model: 'box' },
      )
      // An answer that cannot say is recorded as a change, as a Bambuddy file is.
      expect(touches(name, { slug: 'box', name: 'BOSL2' }, record)[1], name).toEqual({ type: 'library', id: 'BOSL2', action: 'modified', model: 'box' })
    }
    for (const name of ['repin_library', 'repin_library_from_pinned_url']) {
      expect(touches(name, { slug: 'box', name: 'BOSL2' }, record)[1], name).toEqual({ type: 'library', id: 'BOSL2', action: 'modified', model: 'box' })
    }
    expect(touches('unpin_library', { slug: 'box', name: 'BOSL2' }, record)[1]).toEqual({ type: 'library', id: 'BOSL2', action: 'deleted', model: 'box' })
    // The shared checkout, which no model owns.
    expect(touches('remove_library_checkout', { name: 'BOSL2', commit: C1 }, null, 'outward')).toEqual([
      { type: 'library', id: 'BOSL2', action: 'deleted', model: null, before: C1 },
    ])
  })

  it('records a font installed', () => {
    expect(touches('install_font', { family: 'Lobster Two' }, { family: 'Lobster Two', files: [] })).toEqual([
      { type: 'font', id: 'Lobster Two', action: 'created' },
    ])
  })

  it('records settings and remembered choices by what they are for', () => {
    expect(touches('set_print_options', { scope: 'global', options: {} }, {}, 'outward')).toEqual([
      { type: 'setting', id: 'print_options:global', action: 'modified', model: null },
    ])
    expect(touches('set_print_options', { scope: 'printer', key: '3', options: {} }, {}, 'outward')).toEqual([
      { type: 'setting', id: 'print_options:printer:3', action: 'modified', model: null },
    ])
    expect(touches('set_print_options', { scope: 'model', key: 'box', options: {} }, {}, 'outward')).toEqual([
      { type: 'setting', id: 'print_options:model:box', action: 'modified', model: 'box' },
    ])
    // #1754: a library file's own scope is not a model.
    expect(touches('set_print_options', { scope: 'model', key: 'library:89', options: {} }, {}, 'outward')).toEqual([
      { type: 'setting', id: 'print_options:model:library:89', action: 'modified', model: null },
    ])
    // A printer or model scope names its key; without one there is no setting to name.
    expect(touches('set_print_options', { scope: 'printer', options: {} }, {}, 'outward')).toEqual([])
    expect(touches('remember_model_print_choices', { slug: 'box', tier: 'fast' }, {})).toEqual([
      { type: 'setting', id: 'print_choices:box', action: 'modified', model: 'box' },
    ])
    expect(touches('remember_printer_bed_type', { printer_id: 2, bed_type: 'pei' }, {})).toEqual([
      { type: 'setting', id: 'bed_type:2', action: 'modified' },
    ])
    expect(touches('remember_printer_rack_algorithm', { printer_id: 2, algorithm: 'newest_first' }, {})).toEqual([
      { type: 'setting', id: 'rack_algorithm:2', action: 'modified' },
    ])
  })

  it('records the printer registry as settings, by row (#3823)', () => {
    const P = '00000000-0000-4000-8000-0000000000aa'
    expect(touches('create_printer', { serial: '01P00A0000000AA', name: 'Garage' }, { id: P, name: 'Garage' })).toEqual([
      { type: 'setting', id: `printer:${P}`, action: 'created' },
    ])
    for (const name of ['update_printer', 'link_printer_bambuddy', 'unlink_printer_bambuddy']) {
      expect(touches(name, { printer: P }, { id: P })).toEqual([{ type: 'setting', id: `printer:${P}`, action: 'modified' }])
    }
    expect(touches('unlink_printer_lan', { printer: P }, { id: P }, 'outward')).toEqual([
      { type: 'setting', id: `printer:${P}`, action: 'modified' },
    ])
    expect(touches('delete_printer', { printer: P }, { deleted: P }, 'outward')).toEqual([
      { type: 'setting', id: `printer:${P}`, action: 'deleted' },
    ])
    // The serial is never a recorded id.
    expect(JSON.stringify(touches('create_printer', { serial: '01P00A0000000AA', name: 'G' }, {}))).not.toContain('01P00A')
  })

  it('records the rows a Bambuddy sync made or changed, and nothing for a dry run (#4439)', () => {
    const P = '00000000-0000-4000-8000-0000000000aa'
    const Q = '00000000-0000-4000-8000-0000000000bb'
    const R = '00000000-0000-4000-8000-0000000000cc'
    const S = '00000000-0000-4000-8000-0000000000dd'
    const entries = [
      { printer_id: P, action: 'created', lan: 'linked', changed: true },
      { printer_id: Q, action: 'already_linked', lan: 'kept', changed: false },
      { printer_id: null, action: 'skipped', changed: false },
      // #4798: a LAN link moved to Bambuddy's new address, and a row whose name, view or
      // virtual-printer target the sync changed.
      { printer_id: R, action: 'already_linked', lan: 'relinked', changed: true },
      { printer_id: S, action: 'already_linked', lan: 'kept', changed: true },
    ]
    expect(touches('sync_printers_from_bambuddy', {}, { dry_run: false, entries }, 'outward')).toEqual([
      { type: 'setting', id: `printer:${P}`, action: 'created' },
      { type: 'setting', id: `printer:${R}`, action: 'modified' },
      { type: 'setting', id: `printer:${S}`, action: 'modified' },
    ])
    // #4850 review: a VP whose target is missing keeps its own action, and its row is recorded.
    expect(
      touches(
        'sync_printers_from_bambuddy',
        {},
        { dry_run: false, entries: [{ printer_id: S, action: 'created', target_missing: true, changed: true }] },
        'outward',
      ),
    ).toEqual([{ type: 'setting', id: `printer:${S}`, action: 'created' }])
    // A relink is recorded even from a backend that does not say `changed`.
    expect(
      touches('sync_printers_from_bambuddy', {}, { dry_run: false, entries: [{ printer_id: R, action: 'already_linked', lan: 'relinked' }] }, 'outward'),
    ).toEqual([{ type: 'setting', id: `printer:${R}`, action: 'modified' }])
    expect(touches('sync_printers_from_bambuddy', { dry_run: true }, { dry_run: true, entries }, 'outward')).toEqual([])
  })

  it("records a Bambuddy virtual printer's writes by its Bambuddy id (#4747)", () => {
    expect(touches('create_virtual_printer', { name: 'Q' }, { id: 3 }, 'outward')).toEqual([
      { type: 'setting', id: 'bambuddy_virtual_printer:3', action: 'created' },
    ])
    expect(touches('update_virtual_printer', { vp_id: 3 }, { id: 3 }, 'outward')).toEqual([
      { type: 'setting', id: 'bambuddy_virtual_printer:3', action: 'modified' },
    ])
    expect(touches('delete_virtual_printer', { vp_id: 3 }, { deleted: 3 }, 'outward')).toEqual([
      { type: 'setting', id: 'bambuddy_virtual_printer:3', action: 'deleted' },
    ])
  })

  it("records Bambuddy projects, files and a print's timelapse", () => {
    expect(touches('create_print_project', { name: 'Bins' }, { id: 9, name: 'Bins' }, 'outward')).toEqual([
      { type: 'project', id: '9', action: 'created' },
    ])
    // Linking an existing project changes it; it makes none.
    expect(touches('create_print_project', { project_id: 9 }, { id: 9 }, 'outward')).toEqual([
      { type: 'project', id: '9', action: 'modified' },
    ])
    expect(touches('send_to_bambuddy', { output_id: 'o1' }, { library_file_id: 31, filename: 'a.3mf', created: true }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '31', action: 'created', before: 'o1' },
    ])
    // A copy already in the inbox was reused; an answer that cannot say is not taken as new either.
    for (const created of [false, undefined]) {
      expect(touches('send_to_bambuddy', { output_id: 'o1' }, { library_file_id: 31, created }, 'outward')[0]).toMatchObject({ action: 'modified' })
    }
    expect(
      touches('file_output_in_project_folder', { output_id: 'o1', project_id: 9 }, { library_file_id: 31, project_id: 9, created: false }, 'outward'),
    ).toEqual([
      { type: 'bambuddy_file', id: '31', action: 'modified', before: 'o1' },
      { type: 'project', id: '9', action: 'modified' },
    ])
    expect(
      touches('file_output_in_project_folder', { output_id: 'o1', project_id: 9 }, { library_file_id: 32, project_id: 9, created: true }, 'outward')[0],
    ).toEqual({ type: 'bambuddy_file', id: '32', action: 'created', before: 'o1' })
    // #4507: a native folder's file is ScadBuddy's own library's, not Bambuddy's.
    expect(
      touches(
        'file_output_in_project_folder',
        { output_id: 'o1', folder_id: 1_000_000_001 },
        { project_id: null, folder_id: 1_000_000_001, library_file_id: 1_000_000_002, created: true, bambuddy_url: null },
        'outward',
      ),
    ).toEqual([{ type: 'library_file', id: '1000000002', action: 'created', before: 'o1' }])
    expect(
      touches('file_output_under_project', { output_id: 'o1' }, { project_id: 9, queue_item_ids: [12, 13], archive_ids: [7] }, 'outward'),
    ).toEqual([
      { type: 'project', id: '9', action: 'modified', before: 'o1' },
      { type: 'print', id: '12', action: 'modified', before: 'o1' },
      { type: 'print', id: '13', action: 'modified', before: 'o1' },
      { type: 'print_archive', id: '7', action: 'modified', before: 'o1' },
    ])
    expect(touches('pull_print_timelapse', { archive_id: 7, filename: 't.mp4' }, null, 'outward')).toEqual([
      { type: 'print_archive', id: '7', action: 'modified' },
    ])
  })

  it("records the output the user's tab generated, and nothing for what changes only the open page", () => {
    expect(touches('browser_generate', {}, { output: { id: 'o9', name: null, slug: 'box' }, filed: null })).toEqual([
      { type: 'output', id: 'o9', action: 'created', model: 'box' },
    ])
    // With a project remembered, Generate also files the 3MF in its Bambuddy folder.
    expect(
      touches('browser_generate', {}, {
        output: { id: 'o9', name: null, slug: 'box' },
        filed: { project_id: 4, library_file_id: 31, created: true },
      }),
    ).toEqual([
      { type: 'output', id: 'o9', action: 'created', model: 'box' },
      { type: 'bambuddy_file', id: '31', action: 'created', before: 'o9' },
      { type: 'project', id: '4', action: 'modified' },
    ])
    expect(
      touches('browser_generate', {}, {
        output: { id: 'o9', name: null, slug: 'box' },
        filed: { project_id: null, folder_id: 1_000_000_001, library_file_id: 1_000_000_002, created: false },
      }),
    ).toEqual([
      { type: 'output', id: 'o9', action: 'created', model: 'box' },
      { type: 'library_file', id: '1000000002', action: 'modified', before: 'o9' },
    ])
    expect(touches('browser_generate', {}, null)).toEqual([])
    for (const name of [
      'browser_navigate',
      'browser_open_model',
      'browser_set_param',
      'browser_set_params',
      'browser_reset_param',
      'browser_select_plate',
      'browser_open_print_dialog',
      'browser_replace_range',
      'browser_set_field',
    ]) {
      expect(touches(name, {}, {}), name).toEqual([])
    }
    // A click or a fill can press anything, Save included: what it changed is not known.
    expect(touches('browser_fill', {}, {})).toEqual([{ type: 'unclassified', id: null, action: 'modified' }])
  })

  it('records the library files deleted and restored, never a skipped one (#2167)', () => {
    const deleted = {
      deleted: [{ id: 1, filename: 'a.3mf', trashed: true }],
      skipped: [{ id: 2, filename: 'b.3mf', reason: 'not owned' }],
    }
    expect(touches('delete_library_files', { file_ids: [1, 2] }, deleted, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '1', action: 'deleted' },
    ])
    expect(touches('restore_library_files', { file_ids: [1] }, { restored: [1], skipped: [] }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '1', action: 'created' },
    ])
  })

  it('records the library file an upload made or an update changed (#2686)', () => {
    expect(touches('upload_library_file', { filename: 'a.3mf' }, { id: 11, filename: 'a.3mf', folder_id: null }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '11', action: 'created' },
    ])
    expect(touches('update_library_file', { file_id: 7 }, { id: 7, filename: 'b.3mf', folder_id: null }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '7', action: 'modified' },
    ])
    const folder = { deleted: [{ id: 5, filename: 'x', trashed: true }], skipped: [{ id: 6, reason: 'busy' }], folders: [2] }
    expect(touches('delete_library_folder', { folder_id: 2 }, folder, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '5', action: 'deleted' },
    ])
  })

  it("records a native id as ScadBuddy's own library_file at every library file touch (#4507)", () => {
    const n = 1_000_000_002
    const file = { id: n, filename: 'a.3mf', folder_id: null }
    const cases: [string, Record<string, unknown>, unknown, 'created' | 'modified' | 'deleted'][] = [
      ['send_to_bambuddy', { output_id: 'o1' }, { library_file_id: n, created: true }, 'created'],
      ['file_output_in_project_folder', { output_id: 'o1', folder_id: 1_000_000_001 }, { library_file_id: n, created: true }, 'created'],
      ['delete_library_files', { file_ids: [n] }, { deleted: [{ id: n, trashed: true }], skipped: [] }, 'deleted'],
      ['restore_library_files', { file_ids: [n] }, { restored: [n], skipped: [] }, 'created'],
      ['upload_library_file', { filename: 'a.3mf' }, file, 'created'],
      ['update_library_file', { file_id: n }, file, 'modified'],
      ['update_library_file', { file_id: n }, null, 'modified'],
      ['delete_library_folder', { folder_id: 1_000_000_001 }, { deleted: [{ id: n, trashed: true }], skipped: [] }, 'deleted'],
      ['move_library_file', { file_ids: [n] }, { moved: [{ id: n }], skipped: [] }, 'modified'],
      ['copy_library_file', { file_ids: [1] }, { copied: [{ id: n }], skipped: [] }, 'created'],
      ['rename_library_file', { file_id: n }, file, 'modified'],
    ]
    for (const [tool, input, result, action] of cases) {
      expect(touches(tool, input, result, 'outward')[0], tool).toMatchObject({ type: 'library_file', id: String(n), action })
    }
    // Just below the base is still Bambuddy's.
    expect(touches('upload_library_file', {}, { id: 999_999_999 }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '999999999', action: 'created' },
    ])
  })

  it('records the files a MakerWorld import made, and nothing for a repeat or a running one (#6119)', () => {
    const imported = {
      library: 'native',
      library_file_id: 1_000_000_007,
      bambuddy_library_file_id: 9,
      was_existing: false,
      bambuddy_was_existing: false,
      copied: true,
    }
    expect(touches('import_makerworld_model', { model_id: 1 }, imported, 'outward')).toEqual([
      { type: 'library_file', id: '1000000007', action: 'created' },
      { type: 'bambuddy_file', id: '9', action: 'created' },
    ])
    const onBambuddy = { library: 'bambuddy', library_file_id: 9, bambuddy_library_file_id: 9, was_existing: false, bambuddy_was_existing: false, copied: false }
    expect(touches('import_makerworld_model', { model_id: 1 }, onBambuddy, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '9', action: 'created' },
    ])
    const repeat = { ...imported, was_existing: true, bambuddy_was_existing: true, copied: false }
    expect(touches('import_makerworld_model', { model_id: 1 }, repeat, 'outward')).toEqual([])
    expect(touches('import_makerworld_model', { model_id: 1 }, { ...onBambuddy, was_existing: true, bambuddy_was_existing: true }, 'outward')).toEqual([])
    expect(touches('import_makerworld_model', { model_id: 1 }, { status: 'running', operation_id: 'a' }, 'outward')).toEqual([])
  })

  it('records only the side of a MakerWorld import that made a new file (#6119)', () => {
    const base = { library: 'native', library_file_id: 1_000_000_007, bambuddy_library_file_id: 9, was_existing: false }
    // Bambuddy downloads again, but ScadBuddy's library already held the same bytes.
    expect(touches('import_makerworld_model', { model_id: 1 }, { ...base, bambuddy_was_existing: false, copied: false }, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '9', action: 'created' },
    ])
    // Bambuddy reuses its file, but the copy into ScadBuddy's library stores new bytes.
    expect(touches('import_makerworld_model', { model_id: 1 }, { ...base, bambuddy_was_existing: true, copied: true }, 'outward')).toEqual([
      { type: 'library_file', id: '1000000007', action: 'created' },
    ])
  })

  it('records the library files moved, copied and renamed, never a skipped one (#2670)', () => {
    const moved = { folder_id: 4, moved: [{ id: 1, filename: 'a.3mf' }], skipped: [{ id: 2, reason: 'not owned' }] }
    expect(touches('move_library_file', { file_ids: [1, 2] }, moved, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '1', action: 'modified' },
    ])
    const copied = { folder_id: 4, copied: [{ source_id: 1, id: 9, filename: 'a.3mf' }], skipped: [] }
    expect(touches('copy_library_file', { file_ids: [1] }, copied, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '9', action: 'created' },
    ])
    const renamed = { id: 1, filename: 'b.3mf', previous: 'a.3mf' }
    expect(touches('rename_library_file', { file_id: 1, filename: 'b.3mf' }, renamed, 'outward')).toEqual([
      { type: 'bambuddy_file', id: '1', action: 'modified' },
    ])
  })

  it('records no resource for an analyzer decision (#4966)', () => {
    const decision = { id: 'd'.repeat(32), kind: 'accept', scope: { kind: 'print', key: 'o' } }
    expect(touches('apply_analyzer_fix', { output_id: 'o' }, decision)).toEqual([])
    expect(touches('record_analyzer_decision', { diagnostic_id: 'SB2001' }, decision)).toEqual([])
    expect(touches('remove_analyzer_decision', { decision_id: 'd'.repeat(32) }, { removed: 'd'.repeat(32) })).toEqual([])
  })

  it("records no resource for a type's 3DFP preset fetch (#6625): the inventory is no recorded kind", () => {
    expect(TOUCHES_NOTHING.has('filament_type_fetch_profiles')).toBe(true)
    const started = { run: { id: 'r1', type_id: 't1', status: 'running' }, joined: false }
    expect(touches('filament_type_fetch_profiles', { type_id: 't1' }, started)).toEqual([])
    // R-PR2: the status read can end a stale run, so it is a write tool, classified too.
    expect(TOUCHES_NOTHING.has('filament_type_profile_fetch')).toBe(true)
    expect(touches('filament_type_profile_fetch', { type_id: 't1' }, { run: null, gaps: [] })).toEqual([])
  })

  it('leaves only the browser click and fill unclassified', () => {
    const open = ALL_TOOLS.filter((t) => t.risk !== 'read' && !EXTRACTORS[t.name] && !TOUCHES_NOTHING.has(t.name))
    expect(open.map((t) => t.name).sort()).toEqual(['browser_click', 'browser_fill'])
  })

  it('records a failed render_model (its job was made), and no other failed call', () => {
    const failed = (name: string, input: Record<string, unknown>, data: unknown) =>
      touchesOf({ name, risk: 'write' }, input, { ...result(data, name), isError: true }, false)
    expect(failed('render_model', { slug: 'box' }, { job_id: 'j1', status: 'failed', model_version: C1 })).toEqual([
      { type: 'render_job', id: 'j1', action: 'created', model: 'box', after: C1 },
    ])
    // apply_patch's conflict answer is JSON too, but nothing was written.
    expect(failed('apply_patch', { slug: 'box', base: C1 }, { status: 'conflict', base: C1, current: C2 })).toEqual([])
    expect(failed('edit_file', { slug: 'box', base: C1 }, { status: 'conflict', base: C1, current: C2 })).toEqual([])
    expect(failed('set_print_options', { scope: 'global' }, {})).toEqual([])
  })

  it('records a failed print_output that may have queued as its run (#1017)', () => {
    const failed = (answer: CallToolResult) =>
      touchesOf({ name: 'print_output', risk: 'outward' }, { output_id: 'o1' }, { ...answer, isError: true }, false)
    const run = { id: 'r1', status: 'failed', may_have_queued: true, error: { status: 504 }, result: null }
    expect(failed(result(run, 'print_output'))).toEqual([{ type: 'print_run', id: 'r1', action: 'created', before: 'o1' }])
    // A run that failed before it tried to queue answers plain text: nothing went out.
    expect(failed({ content: [{ type: 'text', text: 'print o1 failed (HTTP 422): no spool' }] })).toEqual([])
  })

  it('records nothing it cannot name, rather than a row with no id', () => {
    expect(touches('save_preset', { slug: 'box' }, 'not an object')).toEqual([])
    expect(touches('update_source', {}, {})).toEqual([])
  })

  it('records a write with no extractor as unclassified, and a read with none as nothing', () => {
    expect(touches('browser_click', { ref: 'e1' }, {})).toEqual([{ type: 'unclassified', id: null, action: 'modified' }])
    expect(touches('get_model', { slug: 'box' }, { slug: 'box' }, 'read')).toEqual([])
    // Session control changes no recorded resource: no unclassified noise.
    expect(touches('sessions_send', { session_id: 's', text: 'hi' }, { turn_id: 't' })).toEqual([])
    expect(touches('sessions_approve', { approval_id: 'a' }, {}, 'outward')).toEqual([])
  })
})

describe('the harness projection', () => {
  const backend = setupServer()
  beforeAll(() => backend.listen({ onUnhandledFrame: 'error' }))
  afterEach(() => backend.resetHandlers())
  afterAll(() => backend.close())

  async function connect(session: string | undefined, seen: TouchedCall[]) {
    const wired = harnessTools(services({ touched: { record: async (call) => void seen.push(call) } }))
    const servers = wired.mcpServers({
      ...(session ? { id: session } : {}),
      owner: { kind: 'browser', id: 'browser', label: 'You' },
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await servers[SERVER_NAME]!.instance.connect(serverSide)
    const mcp = new Client({ name: 'touched-test', version: '0' })
    await mcp.connect(clientSide)
    return mcp
  }

  it("reports a session's successful calls with the parsed input and the result", async () => {
    backend.use(http.put(`${BACKEND}/api/v1/models/box/source`, () => HttpResponse.json({ slug: 'box', version: C2 })))
    const seen: TouchedCall[] = []
    const mcp = await connect('sess-1', seen)
    await mcp.callTool({ name: 'update_source', arguments: { slug: 'box', source: 'cube(1);', base: C1 } })
    await mcp.close()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ sessionId: 'sess-1', tool: { name: 'update_source', risk: 'write' } })
    // Defaults applied, as the handler saw them.
    expect(seen[0]!.input).toMatchObject({ slug: 'box', base: C1, force: false })
    expect(touchesOf(seen[0]!.tool, seen[0]!.input, seen[0]!.result)).toEqual([
      { type: 'revision', id: C2, action: 'created', model: 'box', before: C1, after: C2 },
    ])
  })

  it('reports a failed call as failed, and nothing outside a session', async () => {
    backend.use(
      http.put(`${BACKEND}/api/v1/models/box/source`, () => HttpResponse.json({ detail: 'nope' }, { status: 422 })),
      http.put(`${BACKEND}/api/v1/models/ok/source`, () => HttpResponse.json({ slug: 'ok', version: C2 })),
    )
    const seen: TouchedCall[] = []
    const inSession = await connect('sess-1', seen)
    const failed = await inSession.callTool({ name: 'update_source', arguments: { slug: 'box', source: '' } })
    expect(failed.isError).toBe(true)
    await inSession.close()
    const outside = await connect(undefined, seen)
    await outside.callTool({ name: 'update_source', arguments: { slug: 'ok', source: '' } })
    await outside.close()
    // The failed call reaches the sink as failed, which records nothing for it.
    expect(seen.map((c) => [c.sessionId, c.tool.name, c.ok])).toEqual([['sess-1', 'update_source', false]])
    expect(touchesOf(seen[0]!.tool, seen[0]!.input, seen[0]!.result, seen[0]!.ok)).toEqual([])
  })

  it('records from runToolWithOutcome itself, so a path that bypasses the projection still records', async () => {
    backend.use(http.put(`${BACKEND}/api/v1/models/box/source`, () => HttpResponse.json({ slug: 'box', version: C2 })))
    const seen: TouchedCall[] = []
    const tool = ALL_TOOLS.find((t) => t.name === 'update_source')!
    const ctx = {
      ...services({ touched: { record: async (call: TouchedCall) => void seen.push(call) } }),
      principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
      progress: async () => {},
      signal: new AbortController().signal,
    }
    await runToolWithOutcome(tool, { slug: 'box', source: '' }, { ...ctx, session: 'sess-2' })
    // Over /mcp there is no session: nothing to record against.
    await runToolWithOutcome(tool, { slug: 'box', source: '' }, ctx)
    expect(seen.map((c) => [c.sessionId, c.tool.name])).toEqual([['sess-2', 'update_source']])
  })

  it('records the tool confirm_action ran, by name, even without a lookup', async () => {
    const seen: TouchedCall[] = []
    // Stands in for confirm_action: reports the approved call it ran.
    const confirm = defineTool({
      name: 'confirm_action',
      label: 'confirm_action',
      description: 'test',
      input: z.object({}),
      risk: 'outward',
      approval: 'none',
      routes: [],
      handler: async (_args, ctx) => {
        ctx.report?.({ ran: { tool: 'delete_model', input: { slug: 'box' } } })
        return json({ deleted: 'box' })
      },
    })
    await runToolWithOutcome(confirm, {}, {
      ...services({ touched: { record: async (call: TouchedCall) => void seen.push(call) } }),
      principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
      progress: async () => {},
      signal: new AbortController().signal,
      session: 'sess-3',
    })
    expect(seen.map((c) => c.tool.name)).toEqual(['delete_model'])
    expect(touchesOf(seen[0]!.tool, seen[0]!.input, seen[0]!.result)).toEqual([
      { type: 'model', id: 'box', action: 'deleted', model: 'box' },
    ])
  })

  it('records a render whose save_output failed: the job, with the reason in the result', async () => {
    backend.use(
      http.get(`${BACKEND}/api/v1/models/box/schema`, () => HttpResponse.json({ groups: [], parameters: [] })),
      http.post(`${BACKEND}/api/v1/models/box/render`, () =>
        HttpResponse.json({ job_id: 'j9', status_url: '/api/v1/jobs/j9' }, { status: 202 }),
      ),
      http.get(`${BACKEND}/api/v1/jobs/j9`, () => HttpResponse.json({ id: 'j9', slug: 'box', status: 'done', params: {} })),
      http.post(`${BACKEND}/api/v1/models/box/outputs`, () => HttpResponse.json({ detail: 'disk full' }, { status: 507 })),
    )
    const seen: TouchedCall[] = []
    const mcp = await connect('sess-4', seen)
    const answer = await mcp.callTool({ name: 'render_model', arguments: { slug: 'box', save_output: true } })
    await mcp.close()
    expect(answer.isError).toBe(true)
    const answered = resultJson(answer as never) as { output_error: string }
    expect(answered).toMatchObject({ job_id: 'j9', output: null, output_error: expect.stringContaining('HTTP 507') })
    // The model still sees why, the backend's detail wrapped as untrusted under the error-detail source.
    expect(answered.output_error).toContain('disk full')
    expect(answered.output_error).toContain(ERROR_DETAIL_SOURCE)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.ok).toBe(false)
    expect(touchesOf(seen[0]!.tool, seen[0]!.input, seen[0]!.result, seen[0]!.ok)).toEqual([
      { type: 'render_job', id: 'j9', action: 'created', model: 'box', after: null },
    ])
  })

  // #1072: once submitted, the job exists however the wait for it ends.
  const submittedRender = (id: string) => [
    http.get(`${BACKEND}/api/v1/models/box/schema`, () => HttpResponse.json({ groups: [], parameters: [] })),
    http.post(`${BACKEND}/api/v1/models/box/render`, () => HttpResponse.json({ job_id: id, status_url: `/api/v1/jobs/${id}` }, { status: 202 })),
  ]
  const renderCtx = (rows: unknown[], signal: AbortSignal, progress: (message?: string) => void = () => {}) => ({
    ...services({
      touched: { record: async (c: TouchedCall) => void rows.push(...touchesOf(c.tool, c.input, c.result, c.ok ?? true)) },
    }),
    principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
    progress: async (_step: number, _total?: number, message?: string) => progress(message),
    signal,
    session: 'sess-7',
    // Its own: a job handed back unsettled holds its slot past the call.
    renderLimiter: new RenderLimiter(),
  })

  it('records a submitted render whose poll failed, and answers its job id', async () => {
    backend.use(...submittedRender('j7'), http.get(`${BACKEND}/api/v1/jobs/j7`, () => HttpResponse.json({ detail: 'down' }, { status: 502 })))
    const rows: unknown[] = []
    const run = await runToolWithOutcome(ALL_TOOLS.find((t) => t.name === 'render_model')!, { slug: 'box' }, renderCtx(rows, new AbortController().signal))
    expect(run.outcome).toBe('error')
    expect(resultJson(run.result)).toMatchObject({ job_id: 'j7', status: null, error: expect.stringContaining('HTTP 502') })
    expect(run.detail).toContain('down')
    expect(rows).toEqual([{ type: 'render_job', id: 'j7', action: 'created', model: 'box', after: null }])
  })

  it('records a submitted render whose wait was interrupted, and answers its job id', async () => {
    backend.use(...submittedRender('j6'), http.get(`${BACKEND}/api/v1/jobs/j6`, () => HttpResponse.json({ id: 'j6', slug: 'box', status: 'running', params: {} })))
    const rows: unknown[] = []
    const abort = new AbortController()
    const ctx = renderCtx(rows, abort.signal, (message) => {
      if (message?.startsWith('render queued')) abort.abort()
    })
    const run = await runToolWithOutcome(ALL_TOOLS.find((t) => t.name === 'render_model')!, { slug: 'box' }, ctx)
    expect(run.outcome).toBe('error')
    expect(resultJson(run.result)).toMatchObject({ job_id: 'j6', status: null, error: expect.stringMatching(/interrupted/) })
    expect(rows).toEqual([{ type: 'render_job', id: 'j6', action: 'created', model: 'box', after: null }])
  })

  it("delete_output reads the output's model before deleting it, and answers it", async () => {
    backend.use(
      http.get(`${BACKEND}/api/v1/outputs/${O5}`, () => HttpResponse.json({ id: O5, slug: 'box' })),
      http.delete(`${BACKEND}/api/v1/outputs/${O5}`, () => new HttpResponse(null, { status: 204 })),
    )
    const rows: unknown[] = []
    // Approved at the harness's seam, as a session's outward call is.
    const ctx = { ...renderCtx(rows, new AbortController().signal), gate: 'harness' as const }
    const run = await runToolWithOutcome(ALL_TOOLS.find((t) => t.name === 'delete_output')!, { output_id: O5 }, ctx)
    expect(resultJson(run.result)).toEqual({ deleted: O5, slug: 'box' })
    expect(rows).toEqual([{ type: 'output', id: O5, action: 'deleted', model: 'box' }])
  })

  it('answers the call unchanged when the sink throws', async () => {
    backend.use(http.put(`${BACKEND}/api/v1/models/box/source`, () => HttpResponse.json({ slug: 'box', version: C2 })))
    const tool = ALL_TOOLS.find((t) => t.name === 'update_source')!
    const run = await runToolWithOutcome(tool, { slug: 'box', source: '' }, {
      ...services({ touched: { record: () => Promise.reject(new Error('sink broke')) } }),
      principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
      progress: async () => {},
      signal: new AbortController().signal,
      session: 'sess-5',
    })
    expect(run.outcome).toBe('ok')
    expect(resultJson(run.result)).toEqual({ slug: 'box', version: C2 })
  })

  it('records nothing for a failed call outside RECORDED_WHEN_FAILED, or a render that never started', async () => {
    backend.use(
      http.put(`${BACKEND}/api/v1/models/box/source`, () => HttpResponse.json({ detail: 'nope' }, { status: 422 })),
      http.get(`${BACKEND}/api/v1/models/box/schema`, () => HttpResponse.json({ groups: [], parameters: [] })),
      http.post(`${BACKEND}/api/v1/models/box/render`, () => HttpResponse.json({ detail: 'queue full' }, { status: 503 })),
    )
    const rows: unknown[] = []
    const ctx = {
      ...services({
        // As SessionResources does: what touchesOf yields is what is stored.
        touched: { record: async (c: TouchedCall) => void rows.push(...touchesOf(c.tool, c.input, c.result, c.ok ?? true)) },
      }),
      principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
      progress: async () => {},
      signal: new AbortController().signal,
      session: 'sess-6',
    }
    const find = (name: string) => ALL_TOOLS.find((t) => t.name === name)!
    expect((await runToolWithOutcome(find('update_source'), { slug: 'box', source: '' }, ctx)).outcome).toBe('error')
    expect((await runToolWithOutcome(find('render_model'), { slug: 'box' }, ctx)).outcome).toBe('error')
    expect(rows).toEqual([])
  })

  it("keeps a failed save's reason in render_model's audit detail", async () => {
    backend.use(
      http.get(`${BACKEND}/api/v1/models/box/schema`, () => HttpResponse.json({ groups: [], parameters: [] })),
      http.post(`${BACKEND}/api/v1/models/box/render`, () =>
        HttpResponse.json({ job_id: 'j8', status_url: '/api/v1/jobs/j8' }, { status: 202 }),
      ),
      http.get(`${BACKEND}/api/v1/jobs/j8`, () => HttpResponse.json({ id: 'j8', slug: 'box', status: 'done', params: {} })),
      http.post(`${BACKEND}/api/v1/models/box/outputs`, () => HttpResponse.json({ detail: 'disk full' }, { status: 507 })),
    )
    const run = await runToolWithOutcome(ALL_TOOLS.find((t) => t.name === 'render_model')!, { slug: 'box', save_output: true }, {
      ...services(),
      principal: harnessPrincipal({ kind: 'browser', id: 'browser', label: 'You' }),
      progress: async () => {},
      signal: new AbortController().signal,
    })
    expect(run.outcome).toBe('error')
    expect(run.detail).toContain('HTTP 507')
    expect(run.detail).toContain('disk full')
  })
})
