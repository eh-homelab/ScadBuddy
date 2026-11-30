import { useState, type FormEvent } from 'react'
import { cmpDecimals, parseDecimal } from '../../../lib/decimal'
import { inventoryApi, type ItemKind } from '../../../pages/inventory/api'
import { RecordDrawer } from '../../records/RecordDrawer'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { LineItem } from './invoiceLines'
import { ItemPicker } from './ItemPicker'
import { message } from './priceFormat'
import { webUrlError } from './webUrl'

interface Option {
  id: string
  label: string
}

/**
 * #6266, #9006 K3 — the drawer that adds an offer: one supplier's pack of one item of any kind.
 * The page knows one of them (`fixed`) and the person picks the other: an item from every kind
 * (`pick.items`) on a supplier's page, a supplier (`pick.options`) on an item's.
 */
export function AddProductSheet({
  title,
  fixed,
  pick,
  onClose,
  onAdded,
}: {
  title: string
  fixed: { supplierId: string } | { itemId: string }
  pick: { label: 'Item'; items: readonly LineItem[]; kinds: readonly Pick<ItemKind, 'id' | 'name'>[] } | { label: 'Supplier'; options: Option[] }
  onClose: () => void
  onAdded: () => void
}) {
  const [chosen, setChosen] = useState('')
  const [sku, setSku] = useState('')
  const [pack, setPack] = useState('1')
  const [uom, setUom] = useState('')
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const form = `add-product-${pick.label.toLowerCase()}`
  const item = pick.label === 'Item' ? pick.items.find((one) => one.id === chosen) : undefined

  async function submit(event: FormEvent) {
    event.preventDefault()
    const size = parseDecimal(pack)
    const refused = !chosen
      ? pick.label === 'Item'
        ? 'Pick the item this product is.'
        : 'Pick the supplier that sells it.'
      : !sku.trim()
        ? 'Enter the supplier’s SKU.'
        : size === null || cmpDecimals(size, '0') <= 0
          ? 'Enter the units in a pack, such as 1 or 50.'
          : webUrlError(url, 'The product page')
    if (refused) {
      setError(refused)
      return
    }
    setBusy(true)
    setError(null)
    const [supplierId, itemId] = 'supplierId' in fixed ? [fixed.supplierId, chosen] : [chosen, fixed.itemId]
    try {
      await inventoryApi.createOffer({ supplier_id: supplierId, item_id: itemId, sku: sku.trim(), pack_size: size!, ...(uom.trim() ? { pack_uom: uom.trim() } : {}), ...(url.trim() ? { url: url.trim() } : {}) })
      onAdded()
    } catch (cause) {
      setError(message(cause, 'The product could not be added. Try again.'))
      setBusy(false)
    }
  }

  return (
    <RecordDrawer
      title={title}
      onClose={onClose}
      footer={
        <Button type="submit" form={form} disabled={busy}>
          Add product
        </Button>
      }
    >
      <form id={form} className="flex flex-col gap-3" onSubmit={(event) => void submit(event)} noValidate>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${form}-pick`} className="text-[13px]">
            {pick.label}
          </Label>
          {pick.label === 'Item' ? (
            <ItemPicker label="Item" items={pick.items} kinds={pick.kinds} value={chosen} onPick={(next) => setChosen(next.id)} />
          ) : (
            <Select value={chosen} onValueChange={setChosen}>
              <SelectTrigger id={`${form}-pick`} aria-label="Supplier" className="w-full text-[13px]">
                <SelectValue placeholder="Pick a supplier" />
              </SelectTrigger>
              <SelectContent>
                {pick.options.map((option) => (
                  <SelectItem key={option.id} value={option.id}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <div className="grid grid-cols-3 gap-3">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${form}-sku`} className="text-[13px]">
              SKU
            </Label>
            <Input id={`${form}-sku`} value={sku} onChange={(event) => setSku(event.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${form}-pack`} className="text-[13px]">
              Pack size
            </Label>
            <Input id={`${form}-pack`} inputMode="decimal" value={pack} onChange={(event) => setPack(event.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${form}-uom`} className="text-[13px]">
              Unit
            </Label>
            <Input id={`${form}-uom`} placeholder={item?.tracking === 'filament' ? 'each' : (item?.uom ?? 'each')} value={uom} onChange={(event) => setUom(event.target.value)} />
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${form}-url`} className="text-[13px]">
            Product page
          </Label>
          <Input id={`${form}-url`} inputMode="url" placeholder="https://" value={url} onChange={(event) => setUrl(event.target.value)} />
        </div>
        {error && (
          <p role="alert" className="text-[13px] text-warn">
            {error}
          </p>
        )}
      </form>
    </RecordDrawer>
  )
}
