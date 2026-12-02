import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderPage } from '../../../test/utils'
import { AssetThumb, Lineage } from './Lineage'

describe('Lineage', () => {
  it('links each step, in order, with the current one marked', () => {
    renderPage(
      <Lineage
        steps={[
          { label: 'Model', caption: 'box', thumb: '/m.png', to: '/m/box' },
          { label: 'Render', thumb: '/r.png', to: '/api/v1/jobs/1/views/iso.png', current: true },
          { label: 'Output', caption: 'Box 1', thumb: null, to: '/edit/1' },
        ]}
      />,
    )
    const list = screen.getByRole('list', { name: 'How it was made' })
    const links = within(list).getAllByRole('link')
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/m/box', '/api/v1/jobs/1/views/iso.png', '/edit/1'])
    expect(links[0]).toHaveAccessibleName('Model box')
    expect(links[1]).toHaveAttribute('aria-current', 'step')
    expect(links[0]).not.toHaveAttribute('aria-current')
  })

  it('shows the step’s icon where it has no picture, or its picture fails to load', () => {
    const { container } = renderPage(
      <Lineage
        steps={[
          { label: 'Model', thumb: '/m.png' },
          { label: 'Slice', thumb: null },
        ]}
      />,
    )
    const [first, second] = Array.from(container.querySelectorAll('li'))
    expect(first!.querySelector('[data-testid="step-icon"]')).toBeNull()
    expect(second!.querySelector('[data-testid="step-icon"]')).not.toBeNull()
    fireEvent.error(first!.querySelector('img')!)
    expect(first!.querySelector('[data-testid="step-icon"]')).not.toBeNull()
  })
})

describe('AssetThumb', () => {
  it('is a lazy image in a link, replaced by a line with the kind’s icon when it fails to load', () => {
    renderPage(<AssetThumb src="/x.png" alt="The box" to="/m/box" size="lg" kind="render" />)
    const img = screen.getByRole('img', { name: 'The box' })
    expect(img).toHaveAttribute('loading', 'lazy')
    expect(screen.getByRole('link')).toHaveAttribute('href', '/m/box')
    fireEvent.error(img)
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByTestId('kind-icon')).toBeInTheDocument()
    expect(screen.getByText('The box: the picture did not load.')).toBeInTheDocument()
  })

  it('is a plain image without a link', () => {
    renderPage(<AssetThumb src="/x.png" alt="" size="sm" kind="render" />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(document.querySelector('img')).toHaveAttribute('src', '/x.png')
  })
})
