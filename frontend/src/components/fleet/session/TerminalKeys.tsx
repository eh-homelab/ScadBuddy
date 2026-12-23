import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, ClipboardPasteIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/toggle'

/** What each key of the bar sends, as a terminal sends it in normal cursor mode. */
const KEY_BYTES = {
  Esc: '\x1b',
  Tab: '\t',
  Up: '\x1b[A',
  Down: '\x1b[B',
  Right: '\x1b[C',
  Left: '\x1b[D',
} as const

const ARROWS = [
  { name: 'Left', icon: ArrowLeftIcon },
  { name: 'Up', icon: ArrowUpIcon },
  { name: 'Down', icon: ArrowDownIcon },
  { name: 'Right', icon: ArrowRightIcon },
] as const

/**
 * #11247 — the keys a touch screen's keyboard lacks: Esc, Ctrl (held for the next key), Tab, the
 * arrows and paste. `onKey` gets a key's bytes; Ctrl is the caller's state, which the next typed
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
  onKey: (bytes: string) => void
  onPaste: () => void
  disabled: boolean
}) {
  return (
    <div role="toolbar" aria-label="Keys" className="flex flex-wrap items-center gap-1.5">
      <Button type="button" variant="outline" size="sm" className="font-mono" disabled={disabled} onClick={() => onKey(KEY_BYTES.Esc)}>
        Esc
      </Button>
      <Toggle variant="outline" size="sm" className="font-mono" disabled={disabled} pressed={ctrl} onPressedChange={onCtrl}>
        Ctrl
      </Toggle>
      <Button type="button" variant="outline" size="sm" className="font-mono" disabled={disabled} onClick={() => onKey(KEY_BYTES.Tab)}>
        Tab
      </Button>
      <span className="flex gap-1">
        {ARROWS.map(({ name, icon: Icon }) => (
          <Button key={name} type="button" variant="outline" size="icon-sm" aria-label={name} disabled={disabled} onClick={() => onKey(KEY_BYTES[name])}>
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
