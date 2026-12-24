import { CircleCheckIcon, CloudAlertIcon, CloudOffIcon, CloudUploadIcon, type LucideIcon } from 'lucide-react'
import { isOld, uploadsState, type SessionUploads, type UploadsState } from '../../api/fleetUploads'
import { timeAgo } from '../../lib/format'
import { Badge } from '../ui/badge'
import { cn } from '@/lib/utils'

const LOOK: Record<UploadsState, { icon: LucideIcon; badge: string; note: string }> = {
  waiting: { icon: CloudUploadIcon, badge: 'border-primary/40 bg-primary/15 text-primary', note: 'text-primary' },
  held: { icon: CloudOffIcon, badge: 'border-line-strong text-muted-foreground', note: 'text-muted-foreground' },
  sent: { icon: CircleCheckIcon, badge: '', note: 'text-muted-foreground' },
  unknown: { icon: CloudAlertIcon, badge: 'border-dashed border-line-strong text-muted-foreground', note: 'text-muted-foreground' },
}

interface Props {
  /** Left out by an older core, or for another person's machine: nothing shows. */
  uploads: SessionUploads | null | undefined
  hostname: string
  /** When the session was last seen, once it ended (`uploadsState`). */
  endedAt?: string
}

/**
 * #11588 — on a session's row, how many of its files are not in ScadBuddy yet, or that this is not
 * known. A session with every file there has no badge. The pointer shows the whole sentence.
 */
export function UploadsBadge({ uploads, hostname, endedAt, many = false }: Props & { /** The session has more machines, so the badge names its own. */ many?: boolean }) {
  if (!uploads) return null
  const state = uploadsState(uploads, endedAt)
  if (state === 'sent') return null
  const { icon: Icon, badge } = LOOK[state]
  return (
    <Badge variant="outline" className={cn('relative -top-0.5 h-auto min-h-5 max-w-full whitespace-normal tabular-nums', badge)} title={sentence(state, uploads, hostname)}>
      <Icon aria-hidden="true" data-icon="inline-start" />
      {short(state, uploads)}
      {many && ` on ${hostname}`}
    </Badge>
  )
}

/** The same on the session's own page, in a sentence; there it also says that every file is in ScadBuddy. */
export function UploadsNote({ uploads, hostname, endedAt, className }: Props & { className?: string }) {
  if (!uploads) return null
  const state = uploadsState(uploads, endedAt)
  const { icon: Icon, note } = LOOK[state]
  return (
    <p className={cn('flex items-start gap-1.5 text-sm', note, className)}>
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {sentence(state, uploads, hostname)}
    </p>
  )
}

const count = (n: number) => n.toLocaleString('en-US')

function short(state: UploadsState, uploads: SessionUploads): string {
  if (state === 'unknown') return 'Uploads not known'
  if (state === 'held') return `${count(uploads.held)} won’t upload`
  return `${count(uploads.unsent - uploads.held)} not uploaded${isOld(uploads) ? `, as of ${timeAgo(uploads.counted_at!)}` : ''}`
}

function sentence(state: UploadsState, uploads: SessionUploads, hostname: string): string {
  const { counted_at, files, unsent, held } = uploads
  const of = files === 1 ? 'Its one file' : `of its ${count(files ?? unsent)} files`
  const which = (n: number) => (files === 1 ? of : `${count(n)} ${of}`)
  const are = (n: number) => (n === 1 ? 'is' : 'are')
  const why = 'too large, refused, or deleted here by the retention'
  switch (state) {
    case 'sent':
      return 'Every file is in ScadBuddy.'
    case 'unknown':
      return counted_at === null
        ? `${hostname} has not said which files it uploaded. Its fleetd may be old or stopped, or uploads are off.`
        : `${hostname} last said what it uploaded ${timeAgo(counted_at)}, so newer files may be only there.`
    case 'held':
      return `${which(held)} ${are(held)} only on ${hostname} and will not be uploaded: ${why}.`
    case 'waiting': {
      const left = unsent - held
      const more = held > 0 ? ` ${count(held)} more will not be uploaded: ${why}.` : ''
      return isOld(uploads)
        ? `${which(left)} ${left === 1 ? 'was' : 'were'} not uploaded yet when ${hostname} last said, ${timeAgo(counted_at!)}.${more}`
        : `${which(left)} ${are(left)} not uploaded yet, only on ${hostname}.${more}`
    }
  }
}
