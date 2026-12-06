import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { IdJson } from './IdJson'

function show(value: unknown) {
  return render(
    <MemoryRouter>
      <IdJson label="Request" value={value} />
    </MemoryRouter>,
  )
}

describe('IdJson', () => {
  it('highlights keys and values', () => {
    const { container } = show({ a: 'x', n: 1 })
    expect(container.querySelector('[data-token="key"]')).toHaveTextContent('"a"')
    expect(screen.getByRole('button', { name: 'Copy request' })).toBeInTheDocument()
  })

  it('links the ids it knows by shape and by key', () => {
    show({
      file: 'library:42',
      output_id: 'o-1',
      thing: 'output:o-2',
      job_id: '0123456789abcdef0123456789abcdef',
      slice_job_id: 12,
      archive_id: 7,
      other: 'plain',
    })
    expect(screen.getByRole('link', { name: '"library:42"' })).toHaveAttribute('href', '/library?details=42')
    expect(screen.getByRole('link', { name: '"o-1"' })).toHaveAttribute('href', '/edit/o-1')
    expect(screen.getByRole('link', { name: '"output:o-2"' })).toHaveAttribute('href', '/edit/o-2')
    expect(screen.getByRole('link', { name: '"0123456789abcdef0123456789abcdef"' })).toHaveAttribute(
      'href',
      '/api/v1/jobs/0123456789abcdef0123456789abcdef',
    )
    // Bambuddy's slice job is its own integer id: no ScadBuddy job.
    expect(screen.queryByRole('link', { name: '12' })).toBeNull()
    expect(screen.getByRole('link', { name: '7' })).toHaveAttribute('href', '/history/7')
    expect(screen.queryByRole('link', { name: '"plain"' })).toBeNull()
  })

  it('links a job_id only when it is a ScadBuddy job id', () => {
    show({ job_id: 'j1' })
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('links nothing in plain text that is not JSON', () => {
    show('could not fetch')
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('could not fetch')).toBeInTheDocument()
  })
})
