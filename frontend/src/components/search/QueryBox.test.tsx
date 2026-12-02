import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { QueryBox, type QueryField, type Suggestion } from './QueryBox'

function fixed(list: Suggestion[]): QueryField['values'] {
  return () => Promise.resolve(list)
}

const fields: QueryField[] = [
  { key: 'kind', label: 'Kind', values: fixed([{ value: 'print', label: 'Print' }]) },
  {
    key: 'status',
    label: 'Status',
    values: fixed([
      { value: 'succeeded', label: 'Succeeded' },
      { value: 'failed', label: 'Failed', detail: '4' },
    ]),
  },
  { key: 'subject', label: 'Subject', values: fixed([{ value: 'project-name:big lid', label: 'Project “big lid”' }]) },
]

function setup(initial = '', list = fields) {
  const onChange = vi.fn()
  let setFields: (next: QueryField[]) => void = () => {}
  function Host() {
    const [value, setValue] = useState(initial)
    const [current, setCurrent] = useState(list)
    setFields = setCurrent
    return (
      <QueryBox
        value={value}
        fields={current}
        label="Search activity"
        onChange={(text, opts) => {
          onChange(text, opts)
          setValue(text)
        }}
      />
    )
  }
  const user = userEvent.setup()
  render(<Host />)
  const box = screen.getByRole('combobox', { name: 'Search activity' })
  return { user, onChange, box: box as HTMLInputElement, setFields: (next: QueryField[]) => act(() => setFields(next)) }
}

function options() {
  return within(screen.getByRole('listbox')).getAllByRole('option')
}

describe('QueryBox', () => {
  it('lists the keys on Ctrl+Space in an empty box', async () => {
    const { user, box } = setup()
    await user.click(box)
    await user.keyboard('{Control>} {/Control}')
    expect(box).toHaveAttribute('aria-expanded', 'true')
    expect(options().map((o) => o.textContent)).toEqual(['kind:Kind', 'status:Status', 'subject:Subject'])
    expect(box).toHaveFocus()
  })

  it('lists the keys that start with the typed text', async () => {
    const { user, box } = setup()
    await user.type(box, 'sta')
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard('{Control>} {/Control}')
    expect(options().map((o) => o.textContent)).toEqual(['status:Status'])
  })

  it('matches a key by its label', async () => {
    const { user, box } = setup('', [...fields, { key: 'by', label: 'Started by', values: fixed([]) }])
    await user.type(box, 'start')
    await user.keyboard('{Control>} {/Control}')
    expect(options().map((o) => o.textContent)).toEqual(['by:Started by'])
  })

  it('accepting a key writes it and lists its values', async () => {
    const { user, box, onChange } = setup()
    await user.type(box, 'st')
    await user.keyboard('{Control>} {/Control}')
    await user.keyboard('{Enter}')
    expect(box).toHaveValue('status:')
    // A key filters nothing yet: it changes no URL, so it is typing, not a history entry.
    expect(onChange).toHaveBeenLastCalledWith('status:', { typing: true })
    expect(await screen.findByRole('option', { name: /Succeeded/ })).toBeInTheDocument()
  })

  it('lists the values after key:', async () => {
    const { user, box } = setup()
    await user.type(box, 'status:')
    expect(await screen.findByRole('option', { name: /Succeeded/ })).toBeInTheDocument()
    expect(options()).toHaveLength(2)
    expect(options()[1]).toHaveTextContent('Failed')
    expect(options()[1]).toHaveTextContent('4')
  })

  it('filters the values by value or label, ignoring case', async () => {
    const { user } = setup()
    await user.type(screen.getByRole('combobox'), 'status:FAI')
    await screen.findByRole('option', { name: /Failed/ })
    expect(options()).toHaveLength(1)
  })

  it('ArrowDown and Enter write the value and a space', async () => {
    const { user, box, onChange } = setup()
    await user.type(box, 'status:')
    await screen.findByRole('option', { name: /Succeeded/ })
    expect(box).toHaveAttribute('aria-activedescendant', options()[0]?.id)
    await user.keyboard('{ArrowDown}')
    expect(box).toHaveAttribute('aria-activedescendant', options()[1]?.id)
    await user.keyboard('{Enter}')
    expect(box).toHaveValue('status:failed ')
    expect(onChange).toHaveBeenLastCalledWith('status:failed ', { typing: false })
    expect(onChange).toHaveBeenCalledWith('status:', { typing: true })
    expect(box.selectionStart).toBe('status:failed '.length)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('Tab accepts too, and keeps the rest of the text', async () => {
    const { user, box } = setup(' hello kind:print')
    await user.click(box)
    box.setSelectionRange(0, 0)
    await user.keyboard('status:')
    await screen.findByRole('option', { name: /Succeeded/ })
    await user.keyboard('{Tab}')
    expect(box).toHaveValue('status:succeeded hello kind:print')
    expect(box).toHaveFocus()
  })

  it('quotes a value with a space', async () => {
    const { user, box } = setup()
    await user.type(box, 'subject:')
    await screen.findByRole('option', { name: /big lid/ })
    await user.keyboard('{Enter}')
    expect(box).toHaveValue('subject:"project-name:big lid" ')
  })

  it('closes on Escape', async () => {
    const { user, box } = setup()
    await user.type(box, 'status:')
    await screen.findByRole('option', { name: /Succeeded/ })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box).toHaveAttribute('aria-expanded', 'false')
    expect(box).toHaveValue('status:')
  })

  it('accepts a value on click', async () => {
    const { user, box } = setup()
    await user.type(box, 'status:')
    await user.click(await screen.findByRole('option', { name: /Failed/ }))
    expect(box).toHaveValue('status:failed ')
    expect(box).toHaveFocus()
  })

  it('drops an answer a newer prefix has replaced', async () => {
    const answers: Record<string, (list: Suggestion[]) => void> = {}
    const slow: QueryField = {
      key: 'tool',
      label: 'Tool',
      values: (prefix) => new Promise((resolve) => (answers[prefix] = resolve)),
    }
    const { user, box } = setup('', [slow])
    await user.type(box, 'tool:a')
    await act(async () => answers['a']?.([{ value: 'ab', label: 'Ab' }]))
    await act(async () => answers['']?.([{ value: 'old', label: 'Old' }]))
    expect(options().map((o) => o.textContent)).toEqual(['Ab'])
  })

  it('typing reports typing: true', async () => {
    const { user, box, onChange } = setup()
    await user.type(box, 'x')
    expect(onChange).toHaveBeenLastCalledWith('x', { typing: true })
  })

  it('takes in a value from outside', () => {
    const { rerender } = render(<QueryBox value="a" fields={fields} label="Q" onChange={() => {}} />)
    rerender(<QueryBox value="status:failed" fields={fields} label="Q" onChange={() => {}} />)
    expect(screen.getByRole('combobox', { name: 'Q' })).toHaveValue('status:failed')
  })

  it('"/" focuses the box when not typing elsewhere', async () => {
    const { user, box } = setup()
    await user.keyboard('/')
    expect(box).toHaveFocus()
    expect(box).toHaveValue('')
  })

  it('shows the Ctrl+Space hint while empty and not focused', async () => {
    const { user, box } = setup()
    expect(screen.getByText('Ctrl+Space')).toBeInTheDocument()
    await user.click(box)
    expect(screen.queryByText('Ctrl+Space')).toBeNull()
  })

  it('lists nothing, and Enter does nothing, until the values answer', async () => {
    const never: QueryField = { key: 'tool', label: 'Tool', values: () => new Promise(() => {}) }
    const { user, box, onChange } = setup('', [never, ...fields])
    await user.click(box)
    await user.keyboard('{Control>} {/Control}')
    expect(options()).toHaveLength(4)
    await user.keyboard('tool:')
    expect(screen.queryByRole('option')).toBeNull()
    onChange.mockClear()
    await user.keyboard('{Enter}')
    expect(box).toHaveValue('tool:')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('closes when a space ends the value', async () => {
    const { user, box } = setup()
    await user.type(box, 'status:fai')
    await screen.findByRole('option', { name: /Failed/ })
    await user.keyboard(' ')
    expect(screen.queryByRole('listbox')).toBeNull()
    await user.keyboard('{Control>} {/Control}')
    expect(options()).toHaveLength(3)
  })

  it('closes when the values cannot be read', async () => {
    const broken: QueryField = { key: 'tool', label: 'Tool', values: () => Promise.reject(new Error('down')) }
    const { user, box } = setup('', [broken])
    await user.type(box, 'tool:')
    await act(async () => {})
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box).toHaveAttribute('aria-expanded', 'false')
  })

  it('refreshes an open list when the fields change', async () => {
    const { user, box, setFields } = setup()
    await user.click(box)
    await user.keyboard('{Control>} {/Control}')
    expect(options()).toHaveLength(3)
    setFields([...fields, { key: 'printer', label: 'Printer', values: fixed([]) }])
    expect(options().map((o) => o.textContent)).toContain('printer:Printer')
  })

  it('ArrowUp from the first option wraps to the last', async () => {
    const { user, box } = setup()
    await user.type(box, 'status:')
    await screen.findByRole('option', { name: /Succeeded/ })
    await user.keyboard('{ArrowUp}')
    expect(box).toHaveAttribute('aria-activedescendant', options()[1]?.id)
    await user.keyboard('{Enter}')
    expect(box).toHaveValue('status:failed ')
  })

  it('Tab with no list open moves focus as ever', async () => {
    const onChange = vi.fn()
    render(
      <>
        <QueryBox value="status:failed" fields={fields} label="Q" onChange={onChange} />
        <button type="button">Next</button>
      </>,
    )
    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: 'Q' }))
    await user.keyboard('{Tab}')
    expect(screen.getByRole('button', { name: 'Next' })).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('"/" typed in another input stays there', async () => {
    const onChange = vi.fn()
    render(
      <>
        <QueryBox value="" fields={fields} label="Q" onChange={onChange} />
        <input aria-label="Other" />
      </>,
    )
    const user = userEvent.setup()
    const other = screen.getByRole('textbox', { name: 'Other' })
    await user.click(other)
    await user.keyboard('/')
    expect(other).toHaveFocus()
    expect(other).toHaveValue('/')
    expect(onChange).not.toHaveBeenCalled()
  })
})
