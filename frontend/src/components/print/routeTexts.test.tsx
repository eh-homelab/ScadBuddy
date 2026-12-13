import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ColourMatchSwitch } from './ColourMatchSwitch'
import { SlicedSettings } from './SlicedSettings'
import { unansweredAdvice } from '../../lib/printRoute'

describe('the print route in the dialog’s help (#10288)', () => {
  it('names no route in the colour wait’s help until the route is known', () => {
    render(<ColourMatchSwitch value onChange={vi.fn()} route={null} />)
    const help = document.getElementById('print-colour-match-help')!
    expect(help).toHaveTextContent('The print waits until each colour is loaded.')
    expect(help).not.toHaveTextContent(/Bambuddy|printer/)
  })

  it.each([
    ['native', 'The print waits on the printer until each chosen spool is loaded.'],
    ['bambuddy', "Bambuddy's queue holds the print until each colour is loaded."],
  ] as const)('says how the %s route waits for the colour', (route, text) => {
    render(<ColourMatchSwitch value onChange={vi.fn()} route={route} />)
    expect(document.getElementById('print-colour-match-help')).toHaveTextContent(text)
  })

  it('names Bambuddy on a sliced file only on its route', () => {
    const profile = { printer_model: 'Bambu Lab H2C', nozzle_diameters: ['0.4'], prime_tower_changed: false }
    const { rerender } = render(<SlicedSettings profile={profile} route={null} />)
    expect(screen.getByTestId('sliced-settings')).toHaveTextContent('Sliced already: it prints as it is, with these settings.')
    expect(screen.getByTestId('sliced-settings')).not.toHaveTextContent('Bambuddy')
    rerender(<SlicedSettings profile={profile} route="native" />)
    expect(screen.getByTestId('sliced-settings')).not.toHaveTextContent('Bambuddy')
    rerender(<SlicedSettings profile={profile} route="bambuddy" />)
    expect(screen.getByTestId('sliced-settings')).toHaveTextContent('Sliced already: Bambuddy queues it as it is, with these settings.')
  })

  it('names Bambuddy after a Print with no answer only where the print went to Bambuddy (#10295)', () => {
    expect(unansweredAdvice(null, false)).not.toMatch(/Bambuddy|printer|queue/)
    expect(unansweredAdvice('native', false)).toMatch(/Check the printer and ScadBuddy's queue/)
    expect(unansweredAdvice('native', false)).not.toMatch(/Bambuddy/)
    expect(unansweredAdvice('bambuddy', false)).toMatch(/Check Bambuddy's queue/)
    // A virtual printer's run is planned natively, and its file goes to Bambuddy.
    expect(unansweredAdvice('native', true)).toMatch(/may still have reached Bambuddy/)
  })
})
