import { ChevronsUpDownIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import type { ItemKind } from '../../../pages/inventory/api'
import type { LineItem } from './invoiceLines'

/** How many matches the list draws; typing narrows the rest. */
const SHOWN = 60

/**
 * #9006 K3 — picks an item of any kind (a spool type's item included) by a search over its
 * name, maker and kind. Archived items are offered only when one is already chosen.
 */
export function ItemPicker({
  label,
  items,
  kinds,
  value,
  onPick,
  className,
}: {
  /** The trigger's accessible name, such as "Item, line 2". */
  label: string
  items: readonly LineItem[]
  kinds: readonly Pick<ItemKind, 'id' | 'name'>[]
  value: string
  onPick: (item: LineItem) => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const kindName = useMemo(() => new Map(kinds.map((kind) => [kind.id, kind.name])), [kinds])
  const chosen = items.find((item) => item.id === value)
  const shown = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean)
    const live = items.filter((item) => !item.archived_at || item.id === value)
    const found = live.filter((item) => {
      const haystack = `${item.name} ${item.manufacturer} ${kindName.get(item.kind_id) ?? item.kind_id}`.toLowerCase()
      return words.every((word) => haystack.includes(word))
    })
    return found.sort((a, b) => a.name.localeCompare(b.name)).slice(0, SHOWN)
  }, [items, kindName, text, value])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" role="combobox" aria-expanded={open} aria-label={label} className={cn('w-full justify-between font-normal', className)}>
          <span className={cn('truncate', !chosen && 'text-muted-foreground')}>{chosen ? chosen.name : 'Pick an item'}</span>
          <ChevronsUpDownIcon aria-hidden className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(24rem,calc(100vw-2rem))] p-0">
        <Command shouldFilter={false} label={label}>
          <CommandInput placeholder="Search items" value={text} onValueChange={setText} />
          <CommandList className="max-h-72">
            <CommandEmpty>No item matches. Use “New item” to propose one.</CommandEmpty>
            {shown.length > 0 && (
              <CommandGroup>
                {shown.map((item) => (
                  <CommandItem
                    key={item.id}
                    value={item.id}
                    onSelect={() => {
                      onPick(item)
                      setOpen(false)
                      setText('')
                    }}
                    className="flex items-baseline justify-between gap-3 text-[13px]"
                  >
                    <span className="truncate">{item.name}</span>
                    <span className="shrink-0 text-[12px] text-muted-foreground">{kindName.get(item.kind_id) ?? item.kind_id}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
