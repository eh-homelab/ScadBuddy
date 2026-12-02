import { ArchiveIcon, ArchiveRestoreIcon, ChevronLeftIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import { AttachmentsPanel } from '../../../components/entities/AttachmentsPanel'
import { LinksPanel } from '../../../components/entities/LinksPanel'
import { ApiError } from '../../../api/client'
import { listTypes, type SpoolType } from '../../../api/filament'
import { getPriceSheet, getSupplier, patchSupplier, type PriceSheetRow, type Supplier } from '../../../api/purchasing'
import { AddProductSheet } from '../../../components/inventory/purchasing/AddProductSheet'
import { PriceSheet } from '../../../components/inventory/purchasing/PriceSheet'
import { ProductsTable } from '../../../components/inventory/purchasing/ProductsTable'
import { BLANK_SUPPLIER, draftOfSupplier, supplierBody, supplierError } from '../../../components/inventory/purchasing/supplierDraft'
import { SupplierFields } from '../../../components/inventory/purchasing/SupplierFields'
import { useMoney } from '../../../components/inventory/purchasing/useMoney'
import { inventoryAnchors, inventoryPaths } from '../../../lib/inventoryLinks'
import type { LineItem } from '../../../components/inventory/purchasing/invoiceLines'
import { inventoryApi, type ItemKind, type Offer } from '../api'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useAdvanced } from '../../../lib/advanced'
import { useLeaveGuard } from '../../../lib/useLeaveGuard'
import { message } from '../../../components/inventory/purchasing/priceFormat'

/** Remembered per browser: whether archived products are listed. */
export const SHOW_ARCHIVED_PRODUCTS_KEY = 'scadbuddy.filament.supplier.showArchivedProducts'


interface Loaded {
  supplier: Supplier
  offers: Offer[]
  sheet: PriceSheetRow[]
}

/** A draft's text with its edge whitespace off, as a string to compare: a space typed is no change. */
const trimmed = (draft: object) => JSON.stringify(Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value])))

/** The offer id an address's hash names (`inventoryAnchors.supplierOffer`), or null. */
function namedProduct(hash: string): string | null {
  const prefix = `#${inventoryAnchors.supplierOffer('')}`
  if (!hash.startsWith(prefix) || hash.length === prefix.length) return null
  try {
    return decodeURIComponent(hash.slice(prefix.length))
  } catch {
    return null
  }
}

/**
 * #6266, #9006 K3 — one supplier at `/inventory/suppliers/:id`: its details (unsaved edits hold
 * navigation), every offer of any kind with its newest price and an inline "Add price", and
 * the price sheet of every offer. "Add product" offers any item.
 */
export function SupplierPage() {
  const { id = '' } = useParams()
  const money = useMoney()
  const [showArchived, toggleArchived] = useAdvanced(SHOW_ARCHIVED_PRODUCTS_KEY)
  /** #6869: the product a link names by anchor is listed even when archived ones are hidden. */
  const { hash } = useLocation()
  const named = namedProduct(hash)
  const [data, setData] = useState<Loaded | null>(null)
  const [types, setTypes] = useState<SpoolType[]>([])
  const [items, setItems] = useState<LineItem[]>([])
  const [kinds, setKinds] = useState<ItemKind[]>([])
  const [draft, setDraft] = useState(BLANK_SUPPLIER)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const latest = useRef(0)

  const read = useCallback(
    async (resetDraft: boolean) => {
      const mine = ++latest.current
      try {
        const [supplier, offers, sheet] = await Promise.all([getSupplier(id), inventoryApi.supplierOffers(id, showArchived || named !== null), getPriceSheet(id)])
        if (mine !== latest.current) return
        setData({ supplier, offers, sheet })
        if (resetDraft) setDraft(draftOfSupplier(supplier))
        setLoadError(null)
      } catch (cause) {
        if (mine !== latest.current) return
        setLoadError(cause instanceof ApiError && cause.status === 404 ? 'That supplier is gone. Pick another from the Suppliers tab.' : message(cause, 'The supplier could not be loaded. Try again.'))
      }
    },
    [id, showArchived, named],
  )

  // The first read fills the form; a read after a price or a product keeps the person's edits.
  const filled = useRef<string | null>(null)
  useEffect(() => {
    const first = filled.current !== id
    filled.current = id
    if (first) setData(null)
    void read(first)
  }, [id, read])

  useEffect(() => {
    let live = true
    listTypes({ includeArchived: true }).then(
      (rows) => live && setTypes(rows),
      () => undefined,
    )
    inventoryApi.items({ archived: true, limit: 5000 }).then(
      (rows) => live && setItems(rows),
      () => undefined,
    )
    inventoryApi.kinds(true).then(
      (rows) => live && setKinds(rows),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [])

  const typeMap = useMemo(() => new Map(types.map((type) => [type.id, type])), [types])
  const typeIds = useMemo(() => new Set(types.map((type) => type.id)), [types])
  const base = useMemo(() => (data ? draftOfSupplier(data.supplier) : BLANK_SUPPLIER), [data])
  const dirty = trimmed(draft) !== trimmed(base)
  const guard = useLeaveGuard(dirty)

  async function save() {
    const refused = supplierError(draft)
    if (refused) {
      setError(refused)
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const body = supplierBody(draft)
      // Only what changed; an emptied field is cleared with null.
      const patch: Record<string, string | null> = {}
      if (body.name !== base.name) patch.name = body.name
      for (const key of ['website', 'customer_number', 'note'] as const) {
        if (draft[key].trim() !== base[key]) patch[key] = body[key] ?? null
      }
      const saved = await patchSupplier(id, patch)
      setData((was) => (was ? { ...was, supplier: saved } : was))
      setDraft(draftOfSupplier(saved))
      setNotice('Saved')
    } catch (cause) {
      setError(message(cause, 'The supplier could not be saved. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  async function archive(next: boolean) {
    setBusy(true)
    setError(null)
    try {
      const saved = await patchSupplier(id, { archived: next })
      setData((was) => (was ? { ...was, supplier: saved } : was))
      setNotice(next ? 'Archived' : 'Restored')
    } catch (cause) {
      setError(message(cause, 'The supplier could not be changed. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  if (loadError) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">Supplier</h1>
        <p role="alert" className="mt-2 text-[13px] text-warn">
          {loadError}
        </p>
      </Shell>
    )
  }
  if (!data) {
    return (
      <Shell>
        <h1 className="text-lg font-semibold tracking-tight">Supplier</h1>
        <p className="mt-2 text-[13px] text-muted-foreground">Loading the supplier…</p>
      </Shell>
    )
  }

  const { supplier } = data
  return (
    <Shell>
      <header className="mb-5 flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-lg font-semibold tracking-tight">{supplier.name}</h1>
          <p className="text-[13px] text-muted-foreground">
            {supplier.archived_at ? 'Archived. Restore it to buy from it again.' : `${supplier.product_count} ${supplier.product_count === 1 ? 'product' : 'products'}.`}
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void archive(!supplier.archived_at)}>
          {supplier.archived_at ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
          {supplier.archived_at ? 'Restore' : 'Archive'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy || !dirty}
          onClick={() => {
            setDraft(base)
            setError(null)
          }}
        >
          Discard changes
        </Button>
        <Button type="button" size="sm" disabled={busy || !dirty} onClick={() => void save()}>
          Save supplier
        </Button>
      </header>
      <p role="status" className="mb-2 min-h-5 text-[13px] text-muted-foreground">
        {notice}
      </p>
      {error && (
        <p role="alert" className="mb-4 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-[13px] text-warn">
          {error}
        </p>
      )}

      <section aria-label="Supplier details" className="mb-8">
        <SupplierFields
          draft={draft}
          onChange={(next) => {
            setNotice(null)
            setDraft(next)
          }}
        />
      </section>

      <section aria-label="Products" className="mb-8 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold tracking-tight">Products</h2>
          <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Checkbox checked={showArchived} aria-label="Show archived products" onCheckedChange={toggleArchived} />
            Show archived
          </label>
          <Button type="button" size="sm" className="ml-auto" onClick={() => setAdding(true)}>
            Add product
          </Button>
        </div>
        <ProductsTable offers={showArchived ? data.offers : data.offers.filter((one) => !one.archived_at || one.id === named)} filamentItems={typeIds} money={money} onChanged={() => void read(false)} />
      </section>

      <section aria-label="Price sheet" className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold tracking-tight">Price sheet</h2>
        <p className="text-[12px] text-muted-foreground">The newest and the previous price of each product. Prices are per pack with tax in and shipping out; the change is in the price per kg for filament and per unit for the rest.</p>
        <PriceSheet rows={data.sheet} types={typeMap} money={money} />
      </section>

      <section aria-label="Files and links" className="mt-8 flex flex-col gap-2">
        <h2 className="text-sm font-semibold tracking-tight">Files and links</h2>
        <div className="grid gap-6 lg:grid-cols-2">
          <AttachmentsPanel entity={`supplier:${supplier.id}`} />
          <LinksPanel entity={`supplier:${supplier.id}`} />
        </div>
      </section>

      {adding && (
        <AddProductSheet
          title="Add product"
          fixed={{ supplierId: id }}
          pick={{ label: 'Item', items, kinds }}
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false)
            void read(false)
          }}
        />
      )}

      <AlertDialog open={guard.pending !== null} onOpenChange={(next) => !next && guard.stay()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>Your changes to this supplier have not been saved, and will be lost. Save first to keep them.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={guard.leave}>
              Leave without saving
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Shell>
  )
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-page px-4 py-6">
        <Link to={inventoryPaths.suppliers} className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground">
          <ChevronLeftIcon className="size-3.5" /> Suppliers
        </Link>
        {children}
      </div>
    </div>
  )
}
