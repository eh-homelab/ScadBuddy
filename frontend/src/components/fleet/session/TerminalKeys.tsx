import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, ClipboardPasteIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/toggle'

/** A key of the bar; the caller turns it into bytes. */
export type BarKey = 'Esc' | 'Ctrl+C' | 'Tab' | 'Up' | 'Down' | 'Right' | 'Left'

const ARROWS = [
  { name: 'Left', icon: ArrowLeftIcon },
  { name: 'Up', icon: ArrowUpIcon },
  { name: 'Down', icon: ArrowDownIcon },
  { name: 'Right', icon: ArrowRightIcon },
] as const

/**
 * #11247 — the keys a touch screen's keyboard lacks: Esc, Ctrl (held for the next key), Ctrl+C, Tab,
 * the arrows and paste. `onKey` gets the key; Ctrl is the caller's state, which the next typed
 * character clears.
 */
export function TerminalKeys({
  ctrl,
  onCtrl,
  onKey,
  onPaste,
  disabled,
}: {
  ctrl: boolean
  onCtrl: (held: boolean) => void
  onKey: (key: BarKey) => void
  onPaste: () => void
  disabled: boolean
}) {
  return (
    <div role="group" aria-label="Keys" className="flex flex-wrap items-center gap-1.5">
      <Button type="button" variant="outline" size="sm" className="font-mono" disabled={disabled} onClick={() => onKey('Esc')}>
        Esc
      </Button>
      <Toggle variant="outline" size="sm" className="font-mono" disabled={disabled} pressed={ctrl} onPressedChange={onCtrl}>
        Ctrl
      </Toggle>
      <Button type="button" variant="outline" size="sm" className="font-mono" disabled={disabled} onClick={() => onKey('Ctrl+C')}>
        Ctrl+C
      </Button>
      <Button type="button" variant="outline" size="sm" className="font-mono" disabled={disabled} onClick={() => onKey('Tab')}>
        Tab
      </Button>
      <span className="flex gap-1">
        {ARROWS.map(({ name, icon: Icon }) => (
          <Button key={name} type="button" variant="outline" size="icon-sm" aria-label={name} disabled={disabled} onClick={() => onKey(name)}>
            <Icon aria-hidden="true" />
          </Button>
        ))}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onPaste}>
        <ClipboardPasteIcon aria-hidden="true" />
        Paste
      </Button>
    </div>
  )
}
