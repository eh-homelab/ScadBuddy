import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { listTypes, type SpoolType } from '../../../api/filament'
import { addShopping, clearShopping, listShopping, patchShopping, removeShopping, type ShoppingItem, type ShoppingItemCreate } from '../../../api/purchasing'
import { AppLink } from '../../../components/AppLink'
import { TD, TH } from '../../../components/filament/formClasses'
import { ColourSortHeader } from '../../../components/filament/ColourSortHeader'
import { RgbaSwatch } from '../../../components/filament/RgbaSwatch'
import { sortByColour } from '../../../lib/colourOrder'
import { ariaSortOf, type ColourSort } from '../../../lib/colourSort'
import { EntityLink } from '../../../components/filament/EntityLink'
import { filamentLinks } from '../../../lib/filamentLinks'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { ItemPicker } from '../../../components/inventory/purchasing/ItemPicker'
import type { LineItem } from '../../../components/inventory/purchasing/invoiceLines'
import { inventoryApi, type ItemKind } from '../api'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { message } from '../../../components/inventory/purchasing/priceFormat'

/** Remembered per browser: the last quantity of packs added. */
export const QUANTITY_KEY = 'scadbuddy.filament.shopping.quantity'

const LINK = 'underline underline-offset-2 hover:text-foreground'
const QUANTITY = /^\d+$/


function rememberedQuantity(): string {
  try {
    const value = window.localStorage.getItem(QUANTITY_KEY)
    return value && QUANTITY.test(value) ? value : '1'
  } catch {
    return '1'
  }
}

function remember(quantity: string) {
  try {
    window.localStorage.setItem(QUANTITY_KEY, quantity)
  } catch {
    // The choice is a convenience: the page works without it.
  }
}

/** Pending items first, each group in the order the server sent (newest first). */
const pendingFirst = (items: ShoppingItem[]) => [...items.filter((item) => item.status !== 'purchased'), ...items.filter((item) => item.status === 'purchased')]

/** What a row is called on a button: its item's name, else its colour and text. */
const nameOf = (item: ShoppingItem) => item.item_name ?? [item.colour_name, item.text].filter(Boolean).join(' ')

type Bulk = 'purchased' | 'all'

/**
 * #6266, #9006 K3 — the shopping list: what to buy next, of any kind. A row names an item
 * (any kind, a spool type's included) or is typed by hand, marked purchased (it moves below the pending ones), or removed. "Clear purchased"
 * and "Clear all" ask first. The last quantity used is remembered. #6868: a spool that runs
 * out or is archived adds its type (Settings › Filament, `filament_shopping_auto_add_empty`);
 * such an item carries an "Auto" mark, and its note links to that spool.
 */
export function ShoppingListTab() {
  const [items, setItems] = useState<ShoppingItem[] | null>(null)
  const [types, setTypes] = useState<SpoolType[]>([])
  const [error, setError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<Bulk | null>(null)
  const [itemId, setItemId] = useState('')
  const [catalog, setCatalog] = useState<LineItem[]>([])
  const [kinds, setKinds] = useState<ItemKind[]>([])
  const [quantity, setQuantity] = useState(rememberedQuantity)
  const [text, setText] = useState({ text: '', subtype: '', brand: '', colour_name: '' })
  const [note, setNote] = useState('')
  const latest = useRef(0)

  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      // The list loads on its own: a failed read of the types, items or kinds only leaves
      // their names out.
      const [rows, all, every, kindRows] = await Promise.all([
        listShopping(),
        listTypes({ includeArchived: true }).catch(() => null),
        inventoryApi.items({ archived: true, limit: 5000 }).catch(() => null),
        inventoryApi.kinds(true).catch(() => null),
      ])
      if (mine !== latest.current) return
      setItems(rows)
      if (all) setTypes(all)
      if (every) setCatalog(every)
      if (kindRows) setKinds(kindRows)
      setError(null)
    } catch (cause) {
      if (mine === latest.current) setError(message(cause, 'The shopping list could not be loaded. Try again.'))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const typeById = useMemo(() => new Map(types.map((type) => [type.id, type])), [types])
  /** #11628: the Colour header's sort; what is bought stays below what is not. */
  const [sort, setSort] = useState<ColourSort>(null)
  const shown = useMemo(() => {
    const lookOf = (item: ShoppingItem) => {
      const type = item.type_id ? typeById.get(item.type_id) : undefined
      return { rgba: type?.rgba, extra: type?.extra_colours }
    }
    return pendingFirst(sort ? sortByColour(items ?? [], lookOf, sort === '-colour') : (items ?? []))
  }, [items, sort, typeById])
  const hasPurchased = shown.some((item) => item.status === 'purchased')

  async function run(action: () => Promise<unknown>, fallback: string) {
    setError(null)
    setBusy(true)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(message(cause, fallback))
    } finally {
      setBusy(false)
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault()
    const count = quantity.trim()
    if (!QUANTITY.test(count) || Number(count) < 1 || Number(count) > 1000) {
      setFormError('Enter a whole number of packs, from 1 to 1000.')
      return
    }
    const body: ShoppingItemCreate = { quantity_packs: Number(count) }
    if (itemId) body.item_id = itemId
    else {
      if (!text.text.trim()) {
        setFormError('Choose an item, or say what to buy.')
        return
      }
      body.text = text.text.trim()
      if (text.subtype.trim()) body.subtype = text.subtype.trim()
      if (text.brand.trim()) body.brand = text.brand.trim()
      if (text.colour_name.trim()) body.colour_name = text.colour_name.trim()
    }
    if (note.trim()) body.note = note.trim()
    setFormError(null)
    setBusy(true)
    try {
      await addShopping(body)
      remember(String(Number(count)))
      setText({ text: '', subtype: '', brand: '', colour_name: '' })
      setNote('')
      setItemId('')
      await load()
    } catch (cause) {
      setFormError(message(cause, 'The item could not be added. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  const bulk = {
    purchased: { title: 'Clear purchased items?', body: 'The purchased items leave the list. Pending items stay.', action: 'Clear purchased', run: () => clearShopping({ purchasedOnly: true }) },
    all: { title: 'Clear the whole list?', body: 'Every item leaves the list, pending ones too. This cannot be undone.', action: 'Clear all', run: () => clearShopping() },
  } as const

  return (
    <div className="flex flex-col gap-4">
      <form className="flex flex-col gap-3 rounded-md border p-3" onSubmit={(event) => void add(event)} noValidate aria-label="Add to the shopping list">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_6rem_minmax(0,2fr)]">
          <div className="flex min-w-0 flex-col gap-1">
            <Label className="text-[13px]">Item</Label>
            <div className="flex gap-1">
              <ItemPicker
                label="Item"
                items={catalog}
                kinds={kinds}
                value={itemId}
                onPick={(item) => {
                  setItemId(item.id)
                  setFormError(null)
                }}
                className="min-w-0 flex-1"
              />
              {itemId && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setItemId('')}>
                  Type it instead
                </Button>
              )}
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="shopping-quantity" className="text-[13px]">
              Packs
            </Label>
            <Input
              id="shopping-quantity"
              inputMode="numeric"
              value={quantity}
              onChange={(event) => {
                setQuantity(event.target.value)
                setFormError(null)
              }}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor="shopping-note" className="text-[13px]">
              Note
            </Label>
            <Input id="shopping-note" value={note} onChange={(event) => setNote(event.target.value)} />
          </div>
        </div>
        {!itemId && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(
              [
                ['text', 'What to buy'],
                ['subtype', 'Subtype'],
                ['brand', 'Brand'],
                ['colour_name', 'Colour name'],
              ] as const
            ).map(([key, label]) => (
              <div key={key} className="flex min-w-0 flex-col gap-1">
                <Label htmlFor={`shopping-${key}`} className="text-[13px]">
                  {label}
                </Label>
                <Input
                  id={`shopping-${key}`}
                  value={text[key]}
                  onChange={(event) => {
                    setText({ ...text, [key]: event.target.value })
                    setFormError(null)
                  }}
                />
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={busy}>
            Add to list
          </Button>
          {formError && (
            <p role="alert" className="text-[13px] text-warn">
              {formError}
            </p>
          )}
        </div>
      </form>

      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold tracking-tight">To buy</h2>
        <div className="ml-auto flex gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy || !hasPurchased} onClick={() => setConfirm('purchased')}>
            Clear purchased
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={busy || shown.length === 0} onClick={() => setConfirm('all')}>
            Clear all
          </Button>
        </div>
      </div>
      <p className="-mt-2 text-[13px] text-muted-foreground">
        A spool that runs out adds its spool type here, unless the type is already on the list. Turn it off in{' '}
        <AppLink href="/settings/filament/filament#filament" className={LINK}>
          Settings
        </AppLink>
        .
      </p>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {!items && !error && <p className="text-[13px] text-muted-foreground">Loading the shopping list…</p>}
      {items && shown.length === 0 && <p className="text-[13px] text-muted-foreground">Nothing to buy. Add what you need next.</p>}
      {items && shown.length > 0 && (
        <div className="relative overflow-x-auto rounded-md border">
          <table aria-label="Shopping list" className="w-full text-left text-[13px]">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th scope="col" className="w-7 px-1 py-1.5">
                  <span className="sr-only">Colour chip</span>
                </th>
                <th scope="col" className={TH}>Item</th>
                <th scope="col" className={TH}>Subtype</th>
                <th scope="col" className={TH}>Brand</th>
                <th scope="col" aria-sort={ariaSortOf(sort)} className={TH}>
                  <ColourSortHeader sort={sort} onSort={setSort} />
                </th>
                <th scope="col" className={`${TH} text-right`}>Packs</th>
                <th scope="col" className={TH}>Note</th>
                <th scope="col" className={TH}>Status</th>
                <th scope="col" className={TH}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => {
                const bought = item.status === 'purchased'
                const type = item.type_id ? typeById.get(item.type_id) : undefined
                return (
                  <tr key={item.id} data-item={item.id} className={`border-t ${bought ? 'text-muted-foreground' : ''}`}>
                    <td className="px-1 py-1.5">{type && <RgbaSwatch rgba={type.rgba} size="md" />}</td>
                    <td className={TD}>
                      {item.type_id ? (
                        <EntityLink to={filamentLinks.type(item.type_id)}>{item.text}</EntityLink>
                      ) : item.item_id ? (
                        <EntityLink to={inventoryPaths.item(item.item_id)}>{item.item_name ?? item.text}</EntityLink>
                      ) : (
                        item.text
                      )}
                    </td>
                    <td className={TD}>{item.subtype}</td>
                    <td className={TD}>{item.brand}</td>
                    <td className={TD}>{item.colour_name}</td>
                    <td className={`${TD} text-right tabular-nums`}>{item.quantity_packs}</td>
                    <td className={TD}>
                      {item.empty_spool_id && (
                        <span title="Added when a spool ran out or was archived" className="mr-1.5 inline-block rounded-sm border px-1 text-[11px] leading-4 text-muted-foreground">
                          Auto
                        </span>
                      )}
                      {item.empty_spool_id && item.note ? (
                        <EntityLink to={filamentLinks.spool(item.empty_spool_id)}>{item.note}</EntityLink>
                      ) : (
                        item.note
                      )}
                    </td>
                    <td className={TD}>{bought ? 'Purchased' : 'Pending'}</td>
                    <td className={`${TD} whitespace-nowrap text-right`}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        aria-label={`Mark ${nameOf(item)} ${bought ? 'pending' : 'purchased'}`}
                        onClick={() => void run(() => patchShopping(item.id, { status: bought ? 'pending' : 'purchased' }), 'The item could not be changed. Try again.')}
                      >
                        {bought ? 'Mark pending' : 'Mark purchased'}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        aria-label={`Remove ${nameOf(item)}`}
                        onClick={() => void run(() => removeShopping(item.id), 'The item could not be removed. Try again.')}
                      >
                        Remove
                      </Button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent>
          {confirm && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{bulk[confirm].title}</AlertDialogTitle>
                <AlertDialogDescription>{bulk[confirm].body}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep them</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => void run(bulk[confirm].run, 'The list could not be cleared. Try again.')}>
                  {bulk[confirm].action}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
