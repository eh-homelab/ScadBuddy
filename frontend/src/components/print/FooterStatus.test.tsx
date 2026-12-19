import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { SlicePreview } from '../../api/types'
import { FooterStatus } from './FooterStatus'

const estimate = {
  job_id: 1,
  status: 'completed',
  slicer: 'bambuddy',
  print_time_seconds: 1800,
  filament_used_g: 6.6,
  slots: [],
} as unknown as SlicePreview

const cost = { total: '0.1650', currency: 'USD', exponent: 2, unpriced: 1 }

function show(stale: boolean, slicing: boolean, shown = cost) {
  render(<FooterStatus estimate={estimate} cost={shown} stale={stale} slicing={slicing} plateLabel={null} blocking={null} />)
}

describe('FooterStatus · the cost (#10757, #10765)', () => {
  it('shows the cost of an estimate of the choices on screen', () => {
    show(false, false)
    expect(screen.getByTestId('footer-cost')).toHaveTextContent('$0.17')
    expect(screen.getByTestId('footer-cost-unpriced')).toHaveTextContent('(1 slot has no price)')
  })

  it('counts more than one slot with no price in the plural (#10780)', () => {
    show(false, false, { ...cost, unpriced: 2 })
    expect(screen.getByTestId('footer-cost-unpriced')).toHaveTextContent('(2 slots have no price)')
  })

  it.each([
    ['stale', true, false],
    ['being sliced again', false, true],
  ])('hides the cost while the estimate is %s, as it prices earlier grams at the spools on screen', (_name, stale, slicing) => {
    show(stale, slicing)
    expect(screen.getByTestId('footer-grams')).toBeInTheDocument()
    expect(screen.queryByTestId('footer-cost')).toBeNull()
    expect(screen.queryByTestId('footer-cost-unpriced')).toBeNull()
  })
})
