import { pushState, type ArchivePush } from '../../api/fleetArchive'
import { cn } from '@/lib/utils'

/**
 * #11410 — whether the files of a session that was archived or refreshed are all in ScadBuddy, or
 * some are, or may be, only on its machine. It draws nothing when no push was asked for. A `live`
 * session goes on writing after its machine answered, so the note of a sent one says that too.
 */
export function PushNote({ push, hostname, live = false, className }: { push: ArchivePush | null | undefined; hostname: string; live?: boolean; className?: string }) {
  if (!push) return null
  const state = pushState(push)
  const warn = state === 'left' || state === 'silent'
  return <p className={cn('text-xs', warn ? 'text-warn' : 'text-muted-foreground', className)}>{textOf(state, push, hostname) + (live && state === 'sent' ? '; new ones follow' : '')}</p>
}

function textOf(state: ReturnType<typeof pushState>, push: ArchivePush, hostname: string): string {
  switch (state) {
    case 'sent':
      return push.files === 1 ? 'Its file is in ScadBuddy' : `All ${push.files} files are in ScadBuddy`
    case 'none':
      return `${hostname} has no file of it`
    case 'sending':
      return push.unsent === null ? `Sending the files still on ${hostname}` : `Sending its files: ${push.unsent} of ${push.files} left on ${hostname}`
    case 'left':
      return `${push.unsent} of ${push.files} files are not confirmed in ScadBuddy yet, so they may be only on ${hostname}`
    case 'silent':
      return `${hostname} has not confirmed that its files were sent, so they may be only there`
  }
}
