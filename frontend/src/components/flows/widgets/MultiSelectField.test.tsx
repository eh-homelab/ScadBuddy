import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { MultiSelectField } from './MultiSelectField'

const OPTIONS = ['Filament spool', 'Rocks', 'Desiccant']

function Harness({ initial }: { initial: string[] }) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <MultiSelectField label="Kinds" options={OPTIONS} value={value} onChange={setValue} />
      <output data-testid="value">{JSON.stringify(value)}</output>
    </>
  )
}

const valueNow = () => JSON.parse(screen.getByTestId('value').textContent ?? '[]') as string[]

describe('MultiSelectField (#9484)', () => {
  it('ticks and unticks', async () => {
    const user = userEvent.setup()
    render(<Harness initial={[]} />)
    await user.click(screen.getByRole('checkbox', { name: 'Rocks' }))
    expect(valueNow()).toEqual(['Rocks'])
    await user.click(screen.getByRole('checkbox', { name: 'Rocks' }))
    expect(valueNow()).toEqual([])
  })

  it('Select all ticks every option', async () => {
    const user = userEvent.setup()
    render(<Harness initial={['Rocks']} />)
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(valueNow()).toEqual(OPTIONS)
    await user.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(valueNow()).toEqual([])
  })

  it('keeps the ticked options in the order of the options', async () => {
    const user = userEvent.setup()
    render(<Harness initial={[]} />)
    await user.click(screen.getByRole('checkbox', { name: 'Desiccant' }))
    await user.click(screen.getByRole('checkbox', { name: 'Filament spool' }))
    expect(valueNow()).toEqual(['Filament spool', 'Desiccant'])
  })
})
