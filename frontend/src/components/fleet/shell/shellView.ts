import type { FleetShell } from '../../../api/fleetShells'

/** What the shell runs, in one line. */
export const shellName = (shell: FleetShell) => shell.command?.split('\n', 1)[0] ?? 'Login shell'

/** Whether the shell may still run, so its page shows a terminal and not only the recording. */
export const isRunning = (shell: FleetShell) => shell.state === 'opened' || shell.state === 'running' || shell.state === 'unreachable'

/** How the shell stands, as a short sentence, and the tone it shows in. */
export function shellStatus(shell: FleetShell): { text: string; tone: 'quiet' | 'ok' | 'warn' } {
  switch (shell.state) {
    case 'opened':
      return { text: 'Not started yet', tone: 'quiet' }
    case 'expired':
      return { text: 'Never started', tone: 'quiet' }
    case 'running':
      return shell.stop_asked_at ? { text: 'Stopping', tone: 'quiet' } : { text: 'Running', tone: 'ok' }
    case 'unreachable':
      return { text: 'Not heard from: the machine may be asleep or offline', tone: 'warn' }
    default:
      switch (shell.end_reason) {
        case 'stopped':
          return { text: 'Stopped', tone: 'quiet' }
        case 'closed':
          return { text: 'Closed on the machine', tone: 'quiet' }
        case 'lost':
          return { text: 'Cut off: the machine was not heard from again', tone: 'warn' }
        default:
          return shell.exit_code === 0 ? { text: 'Ended', tone: 'quiet' } : { text: `Ended with exit status ${shell.exit_code ?? 'unknown'}`, tone: 'warn' }
      }
  }
}
