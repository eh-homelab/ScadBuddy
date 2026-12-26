import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, ClipboardPasteIcon } from 'lucide-react'
import { useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import type { DesktopInput } from '../../../api/fleetDesktops'
import { MARK, keyOf, stroke, typedSince, type Modifier } from './input'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Toggle } from '@/components/ui/toggle'

const HELD: { name: Modifier; label: string }[] = [
  { name: 'Control', label: 'Ctrl' },
  { name: 'Alt', label: 'Alt' },
  { name: 'Shift', label: 'Shift' },
  { name: 'Meta', label: 'Win' },
]
const KEYS = [
  { key: 'Escape', label: 'Esc' },
  { key: 'Tab', label: 'Tab' },
  { key: 'Enter', label: 'Enter' },
  { key: 'Backspace', label: '⌫', name: 'Backspace' },
  { key: 'Delete', label: 'Del' },
]
const ARROWS = [
  { key: 'ArrowLeft', name: 'Left', icon: ArrowLeftIcon },
  { key: 'ArrowUp', name: 'Up', icon: ArrowUpIcon },
  { key: 'ArrowDown', name: 'Down', icon: ArrowDownIcon },
  { key: 'ArrowRight', name: 'Right', icon: ArrowRightIcon },
]

/**
 * #11899 — typing with no keyboard at hand: a box that an on-screen keyboard types into, whose text goes
 * to the desktop as it comes ({@link typedSince}), and the keys such a keyboard lacks. Ctrl, Alt, Shift
 * and Win wait for the next key.
 */
export function DesktopKeys({
  held,
  onHeld,
  send,
  onPaste,
  disabled,
  typing,
}: {
  held: readonly Modifier[]
  onHeld: (held: Modifier[]) => void
  send: (...events: DesktopInput[]) => boolean
  onPaste: () => void
  disabled: boolean
  typing: RefObject<HTMLInputElement | null>
}) {
  const [text, setText] = useState('')
  const seen = useRef('')
  const press = (key: string) => {
    send(...stroke(key, held))
    if (held.length > 0) onHeld([])
  }
  const reset = () => {
    seen.current = MARK
    setText(MARK)
  }
  const look = (value: string) => {
    const { back, text: typed } = typedSince(seen.current, value)
    for (let i = 0; i < back; i++) send(...stroke('Backspace'))
    if (held.length > 0 && [...typed].length === 1) press(typed)
    else if (typed) send({ type: 'text', text: typed })
    seen.current = value
  }

  return (
    <div role="group" aria-label="Keys" className="flex flex-wrap items-center gap-1.5">
      <Input
        ref={typing}
        aria-label="Type on the desktop"
        placeholder="Tap here to type"
        value={text}
        disabled={disabled}
        className="h-8 w-40"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="enter"
        onFocus={reset}
        onBlur={() => {
          seen.current = ''
          setText('')
        }}
        onInput={(event: FormEvent<HTMLInputElement>) => {
          look(event.currentTarget.value)
          // A word that is being composed stays, so that its next change can be compared.
          if ((event.nativeEvent as InputEvent).isComposing) setText(event.currentTarget.value)
          else reset()
        }}
        onCompositionEnd={(event) => {
          look(event.currentTarget.value)
          reset()
        }}
        onChange={() => undefined}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.nativeEvent.isComposing) return
          const key = keyOf(event.key)
          // A character without Ctrl or Alt arrives as the box's text, once.
          if (!key || ([...key].length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey)) return
          if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'v') return
          if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(key)) return
          event.preventDefault()
          const down: Modifier[] = [...(event.ctrlKey ? (['Control'] as const) : []), ...(event.altKey ? (['Alt'] as const) : []), ...(event.shiftKey ? (['Shift'] as const) : [])]
          send(...stroke(key, [...new Set([...held, ...down])]))
          if (held.length > 0) onHeld([])
        }}
      />
      {HELD.map(({ name, label }) => (
        <Toggle
          key={name}
          variant="outline"
          size="sm"
          disabled={disabled}
          pressed={held.includes(name)}
          onPressedChange={(on) => onHeld(on ? [...held, name] : held.filter((each) => each !== name))}
        >
          {label}
        </Toggle>
      ))}
      {KEYS.map(({ key, label, name }) => (
        <Button key={key} type="button" variant="outline" size="sm" aria-label={name} disabled={disabled} onPointerDown={(event) => event.preventDefault()} onClick={() => press(key)}>
          {label}
        </Button>
      ))}
      <span className="flex gap-1">
        {ARROWS.map(({ key, name, icon: Icon }) => (
          <Button key={key} type="button" variant="outline" size="icon-sm" aria-label={name} disabled={disabled} onPointerDown={(event) => event.preventDefault()} onClick={() => press(key)}>
            <Icon aria-hidden="true" />
          </Button>
        ))}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => send(...stroke('Delete', ['Control', 'Alt']))}>
        Ctrl+Alt+Del
      </Button>
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onPaste}>
        <ClipboardPasteIcon aria-hidden="true" />
        Paste
      </Button>
    </div>
  )
}
