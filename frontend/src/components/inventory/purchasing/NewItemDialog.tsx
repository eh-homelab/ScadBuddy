import { useId, useState, type FormEvent } from 'react'
import type { ProposedItem } from '../../../api/purchasing'
import { NEW_TAB } from '../../../lib/embed'
import { filamentLinks } from '../../../lib/filamentLinks'
import type { ItemKind } from '../../../pages/inventory/api'
import { AppLink } from '../../AppLink'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/**
 * #9006 K3 — "New item" on an invoice line: the item the line proposes, of any kind. Nothing is
 * made until a person confirms the invoice (ruling 9). A filament kind's item is its spool type,
 * so the dialog opens today's spool type form in a new tab instead.
 */
export function NewItemDialog({
  line,
  kinds,
  start,
  onPropose,
  onClose,
}: {
  line: number
  kinds: readonly Pick<ItemKind, 'id' | 'name' | 'tracking' | 'archived_at'>[]
  /** The description the line has, as the name to start from. */
  start: string
  onPropose: (proposed: ProposedItem) => void
  onClose: () => void
}) {
  const id = useId()
  const [kind, setKind] = useState('')
  const [name, setName] = useState(start)
  const [maker, setMaker] = useState('')
  const [error, setError] = useState<string | null>(null)
  const filament = kinds.find((one) => one.id === kind)?.tracking === 'filament'

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!kind) return setError('Pick the kind of item.')
    if (!name.trim()) return setError('Name the item.')
    onPropose({ kind, name: name.trim(), ...(maker.trim() ? { manufacturer: maker.trim() } : {}) })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New item, line {line}</DialogTitle>
          <DialogDescription>The item is made when you confirm the invoice, with its offer at this supplier.</DialogDescription>
        </DialogHeader>
        <form id={`${id}-form`} className="flex flex-col gap-3 text-[13px]" onSubmit={submit} noValidate>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-kind`}>Kind</Label>
            <Select
              value={kind}
              onValueChange={(next) => {
                setKind(next)
                setError(null)
              }}
            >
              <SelectTrigger id={`${id}-kind`} aria-label="Kind" className="w-full">
                <SelectValue placeholder="Pick a kind" />
              </SelectTrigger>
              <SelectContent position="popper">
                {kinds
                  .filter((one) => !one.archived_at)
                  .map((one) => (
                    <SelectItem key={one.id} value={one.id}>
                      {one.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          {filament ? (
            <p className="text-muted-foreground">
              A filament item is its spool type.{' '}
              <AppLink href={filamentLinks.newType} {...NEW_TAB} className="underline underline-offset-4">
                Add the spool type
              </AppLink>
              , then pick it on this line.
            </p>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-name`}>Name</Label>
                <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor={`${id}-maker`}>Manufacturer</Label>
                <Input id={`${id}-maker`} value={maker} onChange={(event) => setMaker(event.target.value)} />
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="text-warn">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {!filament && (
            <Button type="submit" form={`${id}-form`}>
              Propose item
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
