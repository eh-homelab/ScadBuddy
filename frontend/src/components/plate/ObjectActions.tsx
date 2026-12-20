import { useState, type ReactNode, type SyntheticEvent } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ShownObject } from './plateModel'
import { MAX_COPIES, type PlateAction, type SlotChoice } from './usePlateActions'

export function DuplicateDialog({
  target,
  onClose,
  onConfirm,
}: {
  target: ShownObject | null
  onClose: () => void
  onConfirm: (count: number) => void
}) {
  const [text, setText] = useState('1')
  const count = Number(text)
  const valid = Number.isInteger(count) && count >= 1 && count <= MAX_COPIES
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (open) return
        setText('1')
        onClose()
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="break-all leading-snug">{target ? `Duplicate ${target.object.name}` : 'Duplicate'}</DialogTitle>
          <DialogDescription>Each copy goes on this plate, with the object's parts and settings.</DialogDescription>
        </DialogHeader>
        <form
          id="plate-duplicate-form"
          className="space-y-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            if (!valid) return
            setText('1')
            onConfirm(count)
          }}
        >
          <Label htmlFor="plate-duplicate-count">Copies</Label>
          <Input
            id="plate-duplicate-count"
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_COPIES}
            step={1}
            value={text}
            aria-invalid={!valid}
            aria-describedby={valid ? undefined : 'plate-duplicate-limit'}
            onChange={(event) => setText(event.target.value)}
            autoFocus
          />
          {!valid && (
            <p id="plate-duplicate-limit" className="text-xs text-destructive">
              Enter a whole number from 1 to {MAX_COPIES}.
            </p>
          )}
        </form>
        <DialogFooter>
          <Button type="submit" form="plate-duplicate-form" disabled={!valid}>
            Duplicate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** A menu's events stay in it: a portal's events otherwise reach the row that rendered it. */
const contain = (event: SyntheticEvent) => event.stopPropagation()

/** A slot's swatch and name, for the filament menus. */
export function SlotLabel({ choice }: { choice: SlotChoice }) {
  return (
    <>
      <span aria-hidden data-swatch className="size-3 shrink-0 rounded-full ring-1 ring-border" style={{ background: choice.colour }} />
      Slot {choice.slot}
    </>
  )
}

/** #6279 — the granted actions as the editor toolbar's buttons, each off while the selection does not fit it. */
export function ObjectActions({ actions }: { actions: PlateAction[] }) {
  if (actions.length === 0) return null
  return (
    <span className="flex gap-1" role="group" aria-label="Object actions">
      {actions.map((action) => {
        const Icon = action.icon
        const title = action.disabled ? action.reason : action.label
        if (action.key !== 'filament')
          return (
            <Button
              key={action.key}
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={action.label}
              title={title}
              disabled={action.disabled}
              onClick={action.run}
            >
              <Icon />
            </Button>
          )
        return (
          <DropdownMenu key={action.key}>
            <DropdownMenuTrigger asChild disabled={action.disabled}>
              <Button type="button" size="icon-xs" variant="ghost" aria-label={action.label} title={title}>
                <Icon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-40" onClick={contain} onKeyDown={contain}>
              <DropdownMenuLabel>Print this part with</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={String(action.current ?? '')} onValueChange={(value) => action.pick?.(Number(value))}>
                {action.slots?.map((choice) => (
                  <DropdownMenuRadioItem key={choice.slot} value={String(choice.slot)}>
                    <SlotLabel choice={choice} />
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )
      })}
    </span>
  )
}

/**
 * #6279 — a row's right-click menu (or long press) with the granted actions. Opening it on a row
 * outside the selection selects that row first (`onOpen`), so the menu acts on what it names.
 */
export function ActionsContextMenu({
  label,
  actions,
  onOpen,
  children,
}: {
  label: string
  actions: PlateAction[]
  onOpen: () => void
  children: ReactNode
}) {
  if (actions.length === 0) return <>{children}</>
  return (
    <ContextMenu onOpenChange={(open) => open && onOpen()}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent aria-label={label} className="w-52" onClick={contain} onKeyDown={contain}>
        <ContextMenuLabel className="truncate">{label}</ContextMenuLabel>
        {actions.map((action) => {
          const Icon = action.icon
          if (action.key !== 'filament')
            return (
              <ContextMenuItem
                key={action.key}
                variant={action.destructive ? 'destructive' : 'default'}
                disabled={action.disabled}
                onSelect={action.run}
              >
                <Icon />
                {action.label}
              </ContextMenuItem>
            )
          return (
            <ContextMenuSub key={action.key}>
              <ContextMenuSubTrigger disabled={action.disabled}>
                <Icon />
                {action.label}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-40">
                <ContextMenuRadioGroup value={String(action.current ?? '')} onValueChange={(value) => action.pick?.(Number(value))}>
                  {action.slots?.map((choice) => (
                    <ContextMenuRadioItem key={choice.slot} value={String(choice.slot)}>
                      <SlotLabel choice={choice} />
                    </ContextMenuRadioItem>
                  ))}
                </ContextMenuRadioGroup>
              </ContextMenuSubContent>
            </ContextMenuSub>
          )
        })}
      </ContextMenuContent>
    </ContextMenu>
  )
}
