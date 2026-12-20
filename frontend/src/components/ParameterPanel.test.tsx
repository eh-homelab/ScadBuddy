import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import type { CustomizerSchema, ParamValue } from '../api/types'
import { fonts, keychainSchema } from '../mocks/fixtures'
import { defaultValues, type ParamValues } from '../lib/params'
import { ParameterPanel } from './ParameterPanel'

function Harness({ schema = keychainSchema, foldable = false }: { schema?: CustomizerSchema; foldable?: boolean }) {
  const [values, setValues] = useState<ParamValues>(() => defaultValues(schema))
  const [collapsed, setCollapsed] = useState(false)
  return (
    <ParameterPanel
      collapsed={collapsed}
      onCollapsedChange={foldable ? setCollapsed : undefined}
      presetName={foldable ? 'Gift' : undefined}
      schema={schema}
      slug="name-keychain"
      values={values}
      fonts={fonts}
      onChange={(name: string, value: ParamValue) =>
        setValues((current) => ({ ...current, [name]: value }))
      }
      onReset={() => setValues(defaultValues(schema))}
    />
  )
}

describe('ParameterPanel', () => {
  it('shows one tab per group with the first one selected', () => {
    render(<Harness />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Text', 'Plate', 'Colours'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
  })

  it('switches groups', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    expect(screen.queryByRole('switch', { name: 'Keyring hole' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Plate' }))
    expect(screen.getByRole('switch', { name: 'Keyring hole' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Plate' })).toHaveAttribute('aria-selected', 'true')
  })

  describe('tabs keyboard pattern (#968, WAI-ARIA APG Tabs)', () => {
    it('is one Tab stop: only the selected tab is in the tab order', async () => {
      const user = userEvent.setup()
      render(
        <>
          <button>Before</button>
          <Harness />
        </>,
      )
      const tabs = screen.getAllByRole('tab')

      await user.click(screen.getByRole('button', { name: 'Before' }))
      await user.tab()
      expect(tabs[0]).toHaveFocus()
      await user.tab()
      // Past the tablist, into the panel's first control; not the next tab.
      expect(screen.getByRole('tabpanel')).toContainElement(document.activeElement as HTMLElement)
    })

    it('moves and selects with the arrow keys, wrapping, and Home and End', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      const [text, plate, colours] = screen.getAllByRole('tab') as [HTMLElement, HTMLElement, HTMLElement]
      text.focus()

      const at = (tab: HTMLElement) => {
        expect(tab).toHaveFocus()
        expect(tab).toHaveAttribute('aria-selected', 'true')
        expect(tab).toHaveAttribute('tabindex', '0')
      }
      await user.keyboard('{ArrowRight}')
      at(plate)
      expect(screen.getByRole('switch', { name: 'Keyring hole' })).toBeInTheDocument()
      await user.keyboard('{ArrowRight}')
      at(colours)
      await user.keyboard('{ArrowRight}')
      at(text)
      await user.keyboard('{ArrowLeft}')
      at(colours)
      await user.keyboard('{Home}')
      at(text)
      await user.keyboard('{End}')
      at(colours)
    })

    it('ties each tab to the panel, and the panel back to its tab', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      const plate = screen.getByRole('tab', { name: 'Plate' })
      await user.click(plate)

      const panel = screen.getByRole('tabpanel', { name: 'Plate' })
      expect(panel).toHaveAttribute('aria-labelledby', plate.id)
      expect(plate).toHaveAttribute('aria-controls', panel.id)
      // Each other tab names its own panel, hidden until it is selected.
      for (const tab of screen.getAllByRole('tab').filter((tab) => tab !== plate)) {
        expect(document.getElementById(tab.getAttribute('aria-controls') ?? '')).toHaveAttribute('hidden')
      }
    })

    it('keeps the panel’s parameters a list, item per parameter (#2455)', async () => {
      const user = userEvent.setup()
      render(<Harness />)
      await user.click(screen.getByRole('tab', { name: 'Plate' }))

      const panel = screen.getByRole('tabpanel', { name: 'Plate' })
      // The panel's own list, the first: a widget may render a list of its own (#3394).
      const items = within(within(panel).getAllByRole('list')[0]!).getAllByRole('listitem')
      expect(items.length).toBeGreaterThan(0)
      expect(items.map((item) => item.dataset.param)).toEqual(
        [...panel.querySelectorAll('[data-param]')].map((item) => (item as HTMLElement).dataset.param),
      )
    })
  })

  it('pins a Global group above every tab', async () => {
    const user = userEvent.setup()
    const schema: CustomizerSchema = {
      title: 'With globals',
      source_sha256: keychainSchema.source_sha256,
      groups: ['Global', ...(keychainSchema.groups ?? [])],
      parameters: [
        { group: 'Global', name: 'scale', type: 'number', initial: 1, caption: 'Scale' },
        ...(keychainSchema.parameters ?? []),
      ],
    }
    render(<Harness schema={schema} />)

    expect(screen.queryByRole('tab', { name: 'Global' })).not.toBeInTheDocument()
    expect(screen.getByRole('spinbutton', { name: 'Scale' })).toBeInTheDocument()
    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    expect(screen.getByRole('spinbutton', { name: 'Scale' })).toBeInTheDocument()
  })

  it('counts changes and resets back to the defaults', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const reset = screen.getByRole('button', { name: 'Reset to defaults' })
    expect(reset).toBeDisabled()
    expect(screen.getByText('Defaults')).toBeInTheDocument()

    const name = screen.getByRole('textbox', { name: 'Name on the tag' })
    await user.clear(name)
    await user.type(name, 'Nova')
    expect(screen.getByText('1 changed from defaults')).toBeInTheDocument()
    expect(reset).toBeEnabled()

    await user.click(reset)
    expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Reagan')
    expect(screen.getByText('Defaults')).toBeInTheDocument()
  })

  // #1025 — the panel folds away for the preview and keeps everything it held.
  describe('folding away (#1025)', () => {
    it('folds to a summary and back, keeping the values and the group tab', async () => {
      const user = userEvent.setup()
      render(<Harness foldable />)
      const name = screen.getByRole('textbox', { name: 'Name on the tag' })
      await user.clear(name)
      await user.type(name, 'Nova')
      await user.click(screen.getByRole('tab', { name: 'Plate' }))

      const hide = screen.getByRole('button', { name: 'Hide parameters' })
      expect(hide).toHaveAttribute('aria-expanded', 'true')
      await user.click(hide)
      expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
      const show = screen.getByRole('button', { name: 'Show parameters (1 changed, preset Gift)' })
      expect(show).toHaveAttribute('aria-expanded', 'false')
      expect(show).toHaveFocus()
      expect(screen.getByTestId('parameters-summary')).toHaveTextContent('1 changed, preset Gift')

      await user.click(show)
      expect(screen.getByRole('button', { name: 'Hide parameters' })).toHaveFocus()
      expect(screen.getByRole('tab', { name: 'Plate' })).toHaveAttribute('aria-selected', 'true')
      await user.click(screen.getByRole('tab', { name: 'Text' }))
      expect(screen.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Nova')
    })

    // #11076: only a click on the fold button moves the focus.
    it('leaves the focus where it is when the fold changes without a click', () => {
      const props = {
        schema: keychainSchema,
        slug: 'name-keychain',
        values: defaultValues(keychainSchema),
        fonts,
        onChange: () => undefined,
        onReset: () => undefined,
        onCollapsedChange: () => undefined,
      }
      const { rerender } = render(<ParameterPanel {...props} collapsed />)
      const name = () => screen.queryByRole('textbox', { name: 'Name on the tag' })
      expect(name()).not.toBeInTheDocument()
      rerender(<ParameterPanel {...props} collapsed={false} />)
      name()?.focus()
      expect(name()).toHaveFocus()
      rerender(<ParameterPanel {...props} collapsed />)
      expect(screen.getByRole('button', { name: /^Show parameters/ })).not.toHaveFocus()
      rerender(<ParameterPanel {...props} collapsed={false} />)
      expect(screen.getByRole('button', { name: 'Hide parameters' })).not.toHaveFocus()
    })

    it('has no fold button where the caller gives no way to fold', () => {
      render(<Harness />)
      expect(screen.queryByRole('button', { name: 'Hide parameters' })).not.toBeInTheDocument()
    })
  })

  it('numbers colour parameters in extruder order', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('tab', { name: 'Colours' }))
    const panel = screen.getByRole('tabpanel', { name: 'Colours' })
    expect(within(panel).getByText('extruder 1')).toBeInTheDocument()
    expect(within(panel).getByText('extruder 2')).toBeInTheDocument()
  })
})
