import { render } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { MachineLogin } from '../../api/fleetMachineLogins'
import { MachineLoginStatus } from './MachineLoginControl'

const machine: MachineLogin = {
  machine_id: 'm',
  hostname: 'newoldboy',
  allowed: true,
  locked: false,
  lock_to: [],
  locked_at: null,
  choice: null,
  holds: [
    { config_dir: '/home/a/.claude', credential_id: 'gone-1', shared: false },
    { config_dir: '/home/a/.claude-2', credential_id: 'gone-2', shared: false },
  ],
}

it('lists two logins that were removed from the pool, each with a key of its own (#11594)', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => error.mockRestore())
  const { container } = render(<MachineLoginStatus machine={machine} logins={{ machines: [machine], logins: [] }} />)
  expect(container).toHaveTextContent('Uses A removed login, A removed login')
  // React warns of two children with one key.
  expect(error).not.toHaveBeenCalled()
})
