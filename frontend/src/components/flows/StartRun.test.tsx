import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { flowRequests } from '../../mocks/features/flows'
import { renderPage } from '../../test/utils'
import { StartRun } from './StartRun'

// #2483 — Start run: a flow with an inputs schema asks for them in a form drawn from it
// (src/mocks/features/flows.ts's `coasters`); one without starts at once.

function render(flowId: string, schema?: Record<string, unknown> | null) {
  return renderPage(
    <Routes>
      <Route path="/" element={<StartRun flowId={flowId} schema={schema} />} />
      <Route path="/workflows/runs/:id" element={<p>Run page</p>} />
    </Routes>,
  )
}

const starts = () => flowRequests().filter((r) => r.path.endsWith('/runs'))

// #9833 — a scanned thing's offer (`FlowsForScan`) starts a flow with the thing's code in the
// input that takes it: src/mocks/features/flows.ts's `weigh-spool` and `count-shelf`.
describe('StartRun with a scanned code (#9833)', () => {
  function renderFilled(flowId: string, name: string, fill: { field: string; code: string }, schema?: Record<string, unknown>) {
    return renderPage(
      <Routes>
        <Route path="/" element={<StartRun flowId={flowId} name={name} label="Start" fill={fill} schema={schema} />} />
        <Route path="/workflows/runs/:id" element={<p>Run page</p>} />
      </Routes>,
    )
  }

  it('opens the form with the code in its field, and starts only when the person does', async () => {
    const { user } = renderFilled('def-weigh', 'weigh-spool', { field: 'spool', code: 'S-3' })
    await user.click(screen.getByRole('button', { name: 'Start weigh-spool' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start weigh-spool' })
    expect(within(dialog).getByRole('textbox', { name: /Spool/ })).toHaveValue('S-3')
    expect(await within(dialog).findByLabelText('Fits')).toBeInTheDocument()
    expect(starts()).toEqual([])
    await user.type(within(dialog).getByRole('spinbutton', { name: /Weight/ }), '640')
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(starts().map((r) => r.body)).toEqual([{ inputs: { spool: 'S-3', grams: 640 } }])
  })

  it('starts at once when the code is the flow’s only input', async () => {
    const { user } = renderFilled('def-count-shelf', 'count-shelf', { field: 'shelf', code: 'L-3' })
    await user.click(screen.getByRole('button', { name: 'Start count-shelf' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(starts().map((r) => r.body)).toEqual([{ inputs: { shelf: 'L-3' } }])
  })

  // #9846 — design call 4: an optional second input still opens the form.
  it('opens the form when the flow has an optional second input, and starts only when the person does', async () => {
    const schema = {
      type: 'object',
      properties: {
        shelf: { type: 'string', title: 'Shelf', 'x-sb-widget': 'scan', expects: { kinds: ['location'] } },
        note: { type: 'string', title: 'Note' },
      },
      required: ['shelf'],
    }
    const { user } = renderFilled('def-count-shelf', 'count-shelf', { field: 'shelf', code: 'L-3' }, schema)
    await user.click(screen.getByRole('button', { name: 'Start count-shelf' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start count-shelf' })
    expect(within(dialog).getByRole('textbox', { name: /Shelf/ })).toHaveValue('L-3')
    expect(within(dialog).getByRole('textbox', { name: /Note/ })).toHaveValue('')
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(starts()).toEqual([])
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(starts().map((r) => r.body)).toEqual([{ inputs: { shelf: 'L-3' } }])
  })
})

describe('StartRun (#2483)', () => {
  it('starts a flow with no inputs at once', async () => {
    const { user } = render('def-swap', null)
    await user.click(screen.getByRole('button', { name: 'Start run' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(starts().map((r) => r.body)).toEqual([{}])
  })

  it('asks for the inputs, at their defaults, and starts with them', async () => {
    const { user } = render('def-coasters')
    await user.click(screen.getByRole('button', { name: 'Start run' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start coasters' })
    expect(within(dialog).getByRole('spinbutton', { name: /Copies/ })).toHaveValue(2)
    expect(within(dialog).getByRole('radio', { name: 'red' })).toBeChecked()
    expect(within(dialog).getByText('The template to render')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    expect(within(dialog).getByText('Required')).toBeInTheDocument()
    expect(starts()).toEqual([])

    await user.type(within(dialog).getByRole('textbox', { name: /Template/ }), 'coaster')
    await user.click(within(dialog).getByRole('radio', { name: 'blue' }))
    await user.click(within(dialog).getByRole('switch', { name: /Dry run/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    expect(await screen.findByText('Run page')).toBeInTheDocument()
    expect(starts().map((r) => r.body)).toEqual([
      { inputs: { slug: 'coaster', copies: 2, colour: 'blue', dry_run: true, plates: [1] } },
    ])
  })

  it('makes a required choice with no default be chosen, never shown chosen when it is not', async () => {
    const schema = {
      type: 'object',
      properties: { colour: { type: 'string', title: 'Colour', enum: ['red', 'blue'] } },
      required: ['colour'],
    }
    const { user } = renderPage(
      <Routes>
        <Route path="/" element={<StartRun flowId="def-swap" name="swap" schema={schema} />} />
        <Route path="/workflows/runs/:id" element={<p>Run page</p>} />
      </Routes>,
    )
    await user.click(screen.getByRole('button', { name: 'Start run' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start swap' })
    // Nothing is chosen until the person chooses.
    expect(within(dialog).getAllByRole('radio').map((radio) => radio.getAttribute('aria-checked'))).toEqual(['false', 'false'])
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    expect(within(dialog).getByText('Required')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('radio', { name: 'red' }))
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    await waitFor(() => expect(starts().map((r) => r.body)).toEqual([{ inputs: { colour: 'red' } }]))
  })

  it("shows the server's refusal beside the form", async () => {
    const { user } = render('def-coasters')
    await user.click(screen.getByRole('button', { name: 'Start run' }))
    const dialog = await screen.findByRole('dialog', { name: 'Start coasters' })
    await user.type(within(dialog).getByRole('textbox', { name: /Template/ }), 'coaster')
    const copies = within(dialog).getByRole('spinbutton', { name: /Copies/ })
    await user.clear(copies)
    await user.type(copies, '99')
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }))
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('copies: 99 is greater than'))
    expect(screen.queryByText('Run page')).toBeNull()
  })
})
