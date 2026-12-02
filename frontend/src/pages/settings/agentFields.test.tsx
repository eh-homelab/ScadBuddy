import { screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridge } from '../../agent/bridge'
import { committed, touchAfterRender } from '../../agent/highlight'
import type * as Highlight from '../../agent/highlight'
import { AgentToolError } from '../../agent/types'
import type { ConnectionTest } from '../../api/types'
import { mockSettings } from '../../mocks/handlers'
import { renderPage } from '../../test/utils'
import { SettingsAgentProvider, useSettingsAgentField, useSettingsConnectionAgent } from './agentFields'
import { SettingsCacheProvider, SettingsLoaded, useLoadedSettings } from './cache'
import { SettingsCollapseProvider } from './collapse'
import { Section } from './controls'
import { SettingsDirtyProvider, useReportDirty } from './dirty'
import type { SettingsSection } from './registry'
import { baseline } from './values'

// The real wait, watched: a test can make one move to another page outlast its timeout.
vi.mock('../../agent/highlight', async (importOriginal) => {
  const real = await importOriginal<typeof Highlight>()
  return { ...real, committed: vi.fn(real.committed), touchAfterRender: vi.fn(real.touchAfterRender) }
})

const testStored = vi.fn(async (): Promise<ConnectionTest> => ({ ok: true, detail: 'Connected' }) as ConnectionTest)

/** The Connection section's stand-in: binds the Bambuddy URL and the connection test. */
function Here() {
  const settings = useLoadedSettings()
  const [url, setUrl] = useState(() => baseline(settings, 'bambuddy_url'))
  const dirty = url !== baseline(settings, 'bambuddy_url')
  useReportDirty('connection', dirty)
  useSettingsAgentField('bambuddy_url', { value: () => url, set: setUrl })
  useSettingsConnectionAgent({ testStored, lastTest: () => null, error: () => null, apiKeyTyped: () => false })
  return (
    <Section id="connection" title="Connection" dirty={dirty}>
      <label htmlFor="bambuddy-url">Bambuddy URL</label>
      <input id="bambuddy-url" value={url} onChange={(event) => setUrl(event.target.value)} />
    </Section>
  )
}

/** The Preview section's stand-in, in another page: binds the display unit. */
function There() {
  const settings = useLoadedSettings()
  const [unit, setUnit] = useState(() => baseline(settings, 'display_unit'))
  useReportDirty('preview', unit !== baseline(settings, 'display_unit'))
  useSettingsAgentField('display_unit', {
    value: () => unit,
    set: setUnit,
    allowed: () => ['mm', 'in'],
    listed: () => ['mm', 'in'],
  })
  return (
    <Section id="preview" title="Preview">
      <label htmlFor="display-unit">Show dimensions in</label>
      <input id="display-unit" value={unit} onChange={(event) => setUnit(event.target.value)} />
    </Section>
  )
}

const fakes: readonly SettingsSection[] = [
  { id: 'connection', group: 'bambuddy', page: 'connection', title: 'Connection', order: 0, Component: Here },
  { id: 'preview', group: 'library', page: 'rendering', title: 'Preview', order: 0, Component: There },
]

function Where() {
  const { pathname } = useLocation()
  return <p data-testid="where">{pathname}</p>
}

function renderShell() {
  const view = renderPage(
    <SettingsCollapseProvider>
      <SettingsDirtyProvider>
        <SettingsCacheProvider>
          <SettingsAgentProvider sections={fakes}>
            <Where />
            <SettingsLoaded>
              <Here />
              <There />
            </SettingsLoaded>
          </SettingsAgentProvider>
        </SettingsCacheProvider>
      </SettingsDirtyProvider>
    </SettingsCollapseProvider>,
    { route: '/settings/bambuddy/connection' },
  )
  return view
}

afterEach(() => {
  localStorage.clear()
  testStored.mockClear()
  vi.mocked(committed).mockClear()
  vi.mocked(touchAfterRender).mockClear()
})

describe('the settings agent scope', () => {
  it('set_field in another page navigates there, unfolds it and keeps other drafts', async () => {
    localStorage.setItem('scadbuddy.settings.collapsed', JSON.stringify(['preview']))
    const { user } = renderShell()
    await user.type(await screen.findByLabelText('Bambuddy URL'), '/x')
    expect(screen.getByLabelText('Show dimensions in')).not.toBeVisible()

    expect(await bridge.call('set_field', { field: 'display_unit', value: 'in' })).toMatchObject({
      ok: true,
      result: { field: 'display_unit', value: 'in', saved: false, note: 'The user saves each section with its own Save button.' },
    })
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/library/rendering')
    await waitFor(() => expect(screen.getByLabelText('Show dimensions in')).toBeVisible())
    expect(screen.getByLabelText('Bambuddy URL')).toHaveValue('https://bambuddy.internal.nullreference.io/x')
    expect(await bridge.call('get_form', {})).toMatchObject({
      ok: true,
      result: { unsaved: true, values: { display_unit: 'in' } },
    })
  })

  it('sets the field before the slow move to its page, and gives that move 10 s (#2171)', async () => {
    const real = vi.mocked(committed).getMockImplementation()!
    vi.mocked(committed).mockImplementation((check, what, timeout) =>
      what?.endsWith(' to open')
        ? Promise.reject(new AgentToolError('timeout', `Gave up after ${timeout} ms waiting for ${what}.`))
        : real(check, what, timeout),
    )
    try {
      renderShell()
      await screen.findByLabelText('Show dimensions in')
      const slow = await bridge.call('set_field', { field: 'display_unit', value: 'in' })
      expect(!slow.ok && slow.error.code).toBe('timeout')
      // It says the edit stands, so the agent does not set the field again blindly.
      expect(!slow.ok && slow.error.message).toContain('display_unit was made in its section')
      expect(committed).toHaveBeenCalledWith(expect.any(Function), '/settings/library/rendering to open', 10_000)
      // The edit was made in the hidden page before the move, so it stands, and is outlined.
      await waitFor(() => expect(screen.getByLabelText('Show dimensions in')).toHaveValue('in'))
      expect(touchAfterRender).toHaveBeenCalled()
    } finally {
      vi.mocked(committed).mockImplementation(real)
    }
  })

  it('outlines the field once its page shows, not while it is still hidden (#2171)', async () => {
    const real = vi.mocked(touchAfterRender).getMockImplementation()!
    const seenAt: string[] = []
    vi.mocked(touchAfterRender).mockImplementation((find) => {
      seenAt.push(screen.getByTestId('where').textContent ?? '')
      real(find)
    })
    try {
      renderShell()
      await screen.findByLabelText('Show dimensions in')
      expect(await bridge.call('set_field', { field: 'display_unit', value: 'in' })).toMatchObject({ ok: true })
      expect(seenAt).toEqual(['/settings/library/rendering'])
      expect(touchAfterRender).toHaveBeenLastCalledWith(expect.any(Function))
      expect(vi.mocked(touchAfterRender).mock.lastCall![0]()).toBe(document.getElementById('display-unit'))
    } finally {
      vi.mocked(touchAfterRender).mockImplementation(real)
    }
  })

  it('get_form right after set_field reports the edit unsaved, with no extra tick (#2171)', async () => {
    renderShell()
    await screen.findByLabelText('Bambuddy URL')
    expect(await bridge.call('set_field', { field: 'bambuddy_url', value: 'https://other.test' })).toMatchObject({ ok: true })
    expect(await bridge.call('get_form', {})).toMatchObject({
      ok: true,
      result: { unsaved: true, values: { bambuddy_url: 'https://other.test' } },
    })
  })

  it('refuses a value that is not a choice', async () => {
    renderShell()
    await screen.findByLabelText('Show dimensions in')
    const bad = await bridge.call('set_field', { field: 'display_unit', value: 'cubits' })
    expect(!bad.ok && bad.error).toMatchObject({
      code: 'invalid_args',
      message: '"cubits" is not a choice for display_unit: "mm", "in".',
    })
    expect(screen.getByLabelText('Show dimensions in')).toHaveValue('mm')
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/bambuddy/connection')
  })

  it('reads a field with no binding from the saved settings', async () => {
    renderShell()
    await screen.findByLabelText('Bambuddy URL')
    const form = await bridge.call('get_form', {})
    expect(form).toMatchObject({
      ok: true,
      result: {
        unsaved: false,
        has_api_key: mockSettings().has_api_key,
        api_key_typed: false,
        values: {
          public_url: mockSettings().public_url ?? '',
          bambuddy_url: 'https://bambuddy.internal.nullreference.io',
          display_unit: 'mm',
        },
        choices: { display_unit: ['mm', 'in'] },
        last_test: null,
        error: null,
      },
    })
    const unbound = await bridge.call('set_field', { field: 'public_url', value: 'https://x.example' })
    expect(!unbound.ok && unbound.error).toMatchObject({ code: 'unavailable', message: 'No settings section here holds public_url.' })
  })

  it('tests the stored connection when nothing is unsaved', async () => {
    renderShell()
    await screen.findByLabelText('Bambuddy URL')
    expect(await bridge.call('test_connection', {})).toMatchObject({ ok: true, result: { ok: true, detail: 'Connected' } })
    expect(testStored).toHaveBeenCalledOnce()
  })

  it('refuses test_connection while any section is unsaved', async () => {
    const { user } = renderShell()
    await user.type(await screen.findByLabelText('Bambuddy URL'), '/x')
    const dirty = await bridge.call('test_connection', {})
    expect(!dirty.ok && dirty.error).toMatchObject({
      code: 'refused',
      message: 'The form has unsaved changes, and the test saves the form first. Ask the user to save or test it.',
    })
    expect(testStored).not.toHaveBeenCalled()
  })

  it('refuses test_connection while a section in another page is unsaved', async () => {
    renderShell()
    await screen.findByLabelText('Bambuddy URL')
    await bridge.call('set_field', { field: 'display_unit', value: 'in' })
    const unsaved = await bridge.call('test_connection', {})
    expect(!unsaved.ok && unsaved.error.code).toBe('refused')
    expect(testStored).not.toHaveBeenCalled()
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/library/rendering')
  })

  it('answers a failed test as failed', async () => {
    testStored.mockRejectedValueOnce(new Error('boom'))
    renderShell()
    await screen.findByLabelText('Bambuddy URL')
    const failed = await bridge.call('test_connection', {})
    expect(!failed.ok && failed.error).toMatchObject({ code: 'failed', message: 'The connection test could not run.' })
  })
})
