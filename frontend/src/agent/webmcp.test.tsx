import { screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SettingsPage } from '../pages/SettingsPage'
import { renderPage } from '../test/utils'
import { AgentBridge, bridge as appBridge } from './bridge'
import { useGlobalAgentTools } from './global'
import { connectWebMcp } from './webmcp'
import { isWebMcpEnabled, setWebMcpEnabled, WEBMCP_STORAGE_KEY } from './webmcpPreference'

interface Registered {
  name: string
  signal?: AbortSignal
  annotations?: { readOnlyHint?: boolean; consequentialHint?: boolean }
}

let registered: Registered[] = []

/** A stand-in for `document.modelContext` (the WebMCP draft's `registerTool(tool, { signal })`). */
beforeEach(() => {
  registered = []
  Object.defineProperty(document, 'modelContext', {
    configurable: true,
    value: {
      registerTool: async (
        tool: { name: string; annotations?: Registered['annotations'] },
        options?: { signal?: AbortSignal },
      ) => {
        registered.push({ name: tool.name, signal: options?.signal, annotations: tool.annotations })
      },
    },
  })
})

afterEach(() => {
  delete (document as { modelContext?: unknown }).modelContext
  setWebMcpEnabled(false)
  window.localStorage.clear()
})

/** What the browser would list now: registered and not yet aborted. */
function active(): string[] {
  return registered.filter((entry) => !entry.signal?.aborted).map((entry) => entry.name)
}

describe('WebMCP', () => {
  it('registers nothing until the user opts in, and unregisters when they opt out', async () => {
    const bridge = new AgentBridge()
    // screenshot is the bridge's only: its image would be base64 in WebMCP's content (#2479).
    bridge.register({ search: () => [], open_print_dialog: () => null, screenshot: () => null }, { label: 'page' })
    const disconnect = connectWebMcp(bridge)

    // Off by default: give any sync a chance to (wrongly) run.
    expect(isWebMcpEnabled()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(registered).toEqual([])

    setWebMcpEnabled(true)
    await waitFor(() => expect(active().sort()).toEqual(['open_print_dialog', 'search']))
    expect(registered.find((entry) => entry.name === 'open_print_dialog')?.annotations).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
    })

    // A route change re-registers the live set, still only while on.
    const off = bridge.register({ get_params: () => null }, { label: 'customize' })
    await waitFor(() => expect(active()).toContain('get_params'))
    off()
    await waitFor(() => expect(active()).not.toContain('get_params'))

    setWebMcpEnabled(false)
    expect(active()).toEqual([])
    expect(registered.every((entry) => entry.signal?.aborted)).toBe(true)

    disconnect()
  })

  it('registers nothing on a stale tab, and says why once per distinct error (#4884)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let chunk = 'catalog-old.js'
    const load = vi.fn(() => Promise.reject(new TypeError(`Failed to fetch dynamically imported module: /assets/${chunk}`)))
    const bridge = new AgentBridge(load)
    bridge.register({ search: () => [] }, { label: 'page' })
    setWebMcpEnabled(true)
    const disconnect = connectWebMcp(bridge)
    try {
      await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not registered \(stale_tab\)/)))
      expect(registered).toEqual([])

      // Route changes retry; the same failure is not warned about again. Awaiting the very
      // promises sync() awaits: sync() subscribed to each first, so its continuation (the
      // warning, or not) has run by the time this await resumes.
      const listings = vi.spyOn(bridge, 'listTools')
      bridge.register({ get_params: () => null }, { label: 'customize' })()
      expect(listings).toHaveBeenCalledTimes(2)
      await Promise.all(listings.mock.results.map((result) => result.value))
      expect(warn).toHaveBeenCalledTimes(1)

      // A different failure is warned about.
      chunk = 'catalog-other.js'
      bridge.register({ get_params: () => null }, { label: 'customize' })
      await waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
      expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('catalog-other.js'))
      expect(registered).toEqual([])
    } finally {
      disconnect()
      warn.mockRestore()
    }
  })

  it('warns again about the same failure once the tools have registered in between', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let stale = true
    const load = vi.fn(() =>
      stale
        ? Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/catalog-old.js'))
        : import('./catalog'),
    )
    const bridge = new AgentBridge(load)
    bridge.register({ search: () => [] }, { label: 'page' })
    setWebMcpEnabled(true)
    const disconnect = connectWebMcp(bridge)
    try {
      await waitFor(() => expect(warn).toHaveBeenCalledTimes(1))

      stale = false
      const off = bridge.register({ get_params: () => null }, { label: 'customize' })
      await waitFor(() => expect(active()).toContain('get_params'))

      stale = true
      off()
      await waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
      expect(warn.mock.calls[1]).toEqual(warn.mock.calls[0])
    } finally {
      disconnect()
      warn.mockRestore()
    }
  })

  it('reads as off when storage is unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('blocked', 'SecurityError')
      },
    })
    try {
      expect(isWebMcpEnabled()).toBe(false)
      // A toggle still works for the page, just not across reloads.
      setWebMcpEnabled(true)
      expect(isWebMcpEnabled()).toBe(true)
      setWebMcpEnabled(false)
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original)
    }
  })
})

function Shell() {
  useGlobalAgentTools()
  return <SettingsPage />
}

describe('the Settings toggle', () => {
  const label = 'Let this browser’s built-in agent use ScadBuddy tools (WebMCP)'

  it('is off by default, stores the choice per browser, and an agent cannot flip it', async () => {
    const { user } = renderPage(<Shell />, { route: '/settings/tools/builtin' })
    const toggle = await screen.findByRole('switch', { name: label })
    expect(toggle).not.toBeChecked()

    const agent = await appBridge.call('click', { role: 'switch', name: label })
    expect(!agent.ok && agent.error.code).toBe('refused')
    expect(toggle).not.toBeChecked()

    await user.click(toggle)
    expect(toggle).toBeChecked()
    expect(window.localStorage.getItem(WEBMCP_STORAGE_KEY)).toBe('on')

    await user.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(window.localStorage.getItem(WEBMCP_STORAGE_KEY)).toBeNull()
  })
})
