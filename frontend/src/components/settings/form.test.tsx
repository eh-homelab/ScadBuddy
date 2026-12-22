import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { describe, expect, it } from 'vitest'
import { ChoiceSelect, SuggestInput } from './form'

function Suggest() {
  const [value, setValue] = useState('')
  return (
    <SuggestInput
      aria-label="Model"
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onPick={setValue}
      suggestionsLabel="Suggested models"
      suggestions={[{ value: 'claude-opus' }, { value: 'claude-sonnet' }, { value: 'claude-haiku' }]}
    />
  )
}

const options = () => screen.getAllByRole('option').map((option) => option.textContent)

/** Shows `Suggest` once a timer fires, outside act, as a page does when its read lands. */
function SuggestLater() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), 10)
    return () => clearTimeout(timer)
  }, [])
  return shown ? <Suggest /> : null
}

describe('SuggestInput (#3671)', () => {
  it('narrows the suggestions to what is typed, as a datalist did', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    await user.click(screen.getByRole('button', { name: 'Suggested models' }))
    expect(options()).toEqual(['claude-opus', 'claude-sonnet', 'claude-haiku'])
    await user.keyboard('{Escape}')

    await user.type(screen.getByRole('combobox', { name: 'Model' }), 'SON')
    await user.click(screen.getByRole('button', { name: 'Suggested models' }))
    expect(options()).toEqual(['claude-sonnet'])

    // A picked value lists them all again, so another can be picked.
    await user.click(screen.getByRole('option', { name: 'claude-sonnet' }))
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('claude-sonnet')
    await user.click(screen.getByRole('button', { name: 'Suggested models' }))
    expect(options()).toHaveLength(3)
  })

  it('keeps its suggestions button from the first render, so a click at once opens the list (#11257)', async () => {
    const user = userEvent.setup()
    render(<SuggestLater />)
    const button = await screen.findByRole('button', { name: 'Suggested models' })
    await user.click(button)
    expect(button.isConnected).toBe(true)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(options()).toEqual(['claude-opus', 'claude-sonnet', 'claude-haiku'])

    await user.click(button)
    expect(screen.queryByRole('option')).toBeNull()
    expect(button).toHaveFocus()
  })

  it('leaves the focus on what was clicked when a click outside closes the list', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    await user.click(screen.getByRole('button', { name: 'Suggested models' }))
    expect(options()).toHaveLength(3)
    const field = screen.getByRole('combobox', { name: 'Model' })
    await user.click(field)
    expect(screen.queryByRole('option')).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(field).toHaveFocus()
  })

  it('names the dialog it opens, which holds the listbox (#11266)', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    const button = screen.getByRole('button', { name: 'Suggested models' })
    expect(button).toHaveAttribute('aria-haspopup', 'dialog')
    await user.click(button)
    const controlled = document.getElementById(button.getAttribute('aria-controls') ?? '')
    expect(controlled).toHaveAttribute('role', 'dialog')
    expect(within(controlled!).getByRole('listbox')).toBeInTheDocument()
  })

  it('gives the focus back to the suggestions button on Escape (#11266)', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    const button = screen.getByRole('button', { name: 'Suggested models' })
    await user.click(button)
    expect(options()).toHaveLength(3)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('option')).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(button).toHaveFocus()
  })

  it('gives the focus back to the suggestions button after a pick (#11266)', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    const button = screen.getByRole('button', { name: 'Suggested models' })
    await user.click(button)
    await user.click(screen.getByRole('option', { name: /claude-sonnet/ }))
    expect(screen.queryByRole('option')).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveValue('claude-sonnet')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(button).toHaveFocus()
  })

  it('says when nothing matches', async () => {
    const user = userEvent.setup()
    render(<Suggest />)
    await user.type(screen.getByRole('combobox', { name: 'Model' }), 'gpt')
    await user.click(screen.getByRole('button', { name: 'Suggested models' }))
    expect(screen.getByText('No suggestion matches.')).toBeInTheDocument()
  })
})

describe('ChoiceSelect (#3671)', () => {
  it('shows a value its choices do not name yet, rather than an empty trigger', () => {
    render(
      <ChoiceSelect
        aria-label="Printer"
        value="7"
        onValueChange={() => undefined}
        choices={[
          { value: '', label: 'None' },
          { value: '1', label: 'X1C' },
        ]}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Printer' })).toHaveTextContent('7')
  })
})
