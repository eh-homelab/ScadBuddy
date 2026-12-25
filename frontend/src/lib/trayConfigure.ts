import type { TrayAssigned } from '../api/types'
import { toast } from './toast'

/**
 * #11021, #11774 — what the slot's configure over the LAN came to, after a person said which
 * spool is in it (`printers/tray_configure.py` `TrayConfigure`). A skip or an unacknowledged
 * send goes in a toast, because the question closes once the spool is recorded. A sent or
 * running one says nothing.
 */
export function sayConfigure(configure: TrayAssigned['configure'] | null | undefined): void {
  if (configure?.outcome === 'skipped') {
    toast({
      title: 'The spool is recorded, but its tray was not set up.',
      detail: configure.detail ?? 'ScadBuddy did not send the spool\'s settings to the printer.',
    })
  } else if (configure?.outcome === 'unconfirmed') {
    toast({
      title: 'The spool is recorded. The printer did not confirm its tray settings.',
      detail: 'Check the tray on the printer.',
    })
  }
}
