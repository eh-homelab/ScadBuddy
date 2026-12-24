import { useId, useState } from 'react'
import { USER_ONLY } from '../../agent/dom'
import { CONTINUE_TEXT, CONTINUE_TEXT_MAX } from './ContinueDialog'
import { SEND_TEXT_MAX, sendTextLength, sendTextProblem } from './TmuxControls'
import { byReason, type BulkPlan } from './bulk'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

const count = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`

/**
 * #11536 — asks for the one text that "Continue" or "Type" sends to each ticked session it reaches,
 * and names those sessions and the ones it skips. Nothing goes out before "Send". A continue's text
 * starts as the default (`CONTINUE_TEXT`), which goes as no text at all, as from `ContinueDialog`.
 */
export function BulkTextDialog({
  action,
  plan,
  onSend,
  onClose,
}: {
  action: 'continue' | 'type'
  plan: BulkPlan
  onSend: (text: string | undefined) => void
  onClose: () => void
}) {
  const types = action === 'type'
  const [text, setText] = useState(types ? '' : CONTINUE_TEXT)
  const id = useId()
  const problem = types ? sendTextProblem(text) : undefined
  const message = text.trim()

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl" {...(types && USER_ONLY)}>
        <DialogHeader>
          <DialogTitle>{types ? `Type into ${count(plan.sessions)}` : `Continue ${count(plan.sessions)}?`}</DialogTitle>
          <DialogDescription>
            {types
              ? "fleetd types this into each session's tmux pane and presses Enter. Each session reads it as if you typed it."
              : 'Each session gets this message from the fleet. A session takes one continue a minute.'}
          </DialogDescription>
        </DialogHeader>
        <form
          id={`${id}-form`}
          onSubmit={(event) => {
            event.preventDefault()
            if (types) onSend(text)
            else onSend(message === CONTINUE_TEXT ? undefined : message)
          }}
          className="flex flex-col gap-2"
        >
          <Label htmlFor={`${id}-text`}>{types ? 'Text' : 'Message'}</Label>
          <Textarea
            id={`${id}-text`}
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={types ? 6 : 3}
            maxLength={types ? undefined : CONTINUE_TEXT_MAX}
            className={types ? 'font-mono text-[0.8125rem]' : 'text-sm'}
            aria-invalid={problem !== undefined}
            aria-describedby={types ? `${id}-hint` : undefined}
          />
          {types && (
            <p id={`${id}-hint`} className={cn('text-xs', problem ? 'text-warn' : 'text-muted-foreground')}>
              {problem ?? `${sendTextLength(text)} of ${SEND_TEXT_MAX} characters. A slash command such as /remote-control works too.`}
            </p>
          )}
        </form>
        <div className="flex max-h-40 flex-col gap-1 overflow-y-auto text-xs break-words text-muted-foreground">
          <p>
            <span className="font-medium text-foreground">Goes to</span> {plan.targets.map((target) => target.name).join(', ')}
          </p>
          {types && plan.waiting.length > 0 && (
            <p className="text-warn">
              {plan.waiting.length === 1 ? 'One waits' : `${plan.waiting.length} wait`} for your answer, and this text answers {plan.waiting.length === 1 ? 'it' : 'them'}: {plan.waiting.join(', ')}
            </p>
          )}
          {byReason(plan.skipped).map(({ why, names }) => (
            <p key={why}>
              <span className="font-medium text-foreground">Skips</span> {names.join(', ')} ({why.charAt(0).toLowerCase() + why.slice(1)})
            </p>
          ))}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={`${id}-form`} disabled={message === '' || problem !== undefined}>
            Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
