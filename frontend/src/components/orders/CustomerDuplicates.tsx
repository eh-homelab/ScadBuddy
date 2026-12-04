import { useState } from 'react'
import { Link } from 'react-router'
import { api } from '../../api/client'
import { customerDuplicates, mergeCustomer, type CustomerDuplicate } from '../../api/customerMerge'
import type { Customer } from '../../api/types'
import { Button } from '@/components/ui/button'
import { useAsync } from '../../lib/useAsync'
import { refusalText } from './refusal'

const ordersText = (n: number) => (n === 1 ? '1 order' : `${n} orders`)

/**
 * #8701 — the customers that share an email with this one, each with "Merge into this
 * customer". A storefront order sent without an account makes a new customer whatever its
 * email, so the shop merges them here, by hand. Nothing shows when there are none, or when
 * the server does not serve the merge (`served` false).
 */
export function CustomerDuplicates({ customer, onMerged }: { customer: Customer; onMerged: () => void }) {
  const list = useAsync(() => customerDuplicates(customer.id), [customer.id])
  const [asking, setAsking] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  if (customer.archived_at) return null
  const duplicates = list.data?.duplicates ?? []
  if (duplicates.length === 0 && !done) return null

  const merge = (d: CustomerDuplicate) => {
    setBusy(true)
    setError(null)
    mergeCustomer(customer.id, d.id)
      .then((merged) => {
        setAsking(null)
        setDone(
          merged.already_merged
            ? `${d.display_name} was already merged into this customer.`
            : `Merged ${d.display_name}: ${ordersText(merged.orders_moved)} moved here.`,
        )
        list.reload()
        onMerged()
      })
      .catch((err: unknown) => setError(refusalText(err)))
      .finally(() => setBusy(false))
  }

  return (
    <section className="flex flex-col gap-2 rounded-md border border-dashed px-3 py-3" aria-label="Possible duplicates">
      <h2 className="text-sm font-medium">Possible duplicates</h2>
      {duplicates.length > 0 && (
        <p className="max-w-prose text-[13px] text-muted-foreground">
          These customers have an email this customer has too. An order from the storefront without an account makes a new
          customer, so the same person can be here twice. A merge moves their orders, contacts, addresses and storefront
          sign-ins to this customer and archives them.
        </p>
      )}
      <ul className="flex flex-col divide-y">
        {duplicates.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
            <div className="flex min-w-0 flex-1 flex-col">
              <Link to={`/customers/${d.id}`} className="font-medium text-foreground underline-offset-4 hover:underline">
                {d.display_name}
              </Link>
              <span className="text-[13px] text-muted-foreground">
                {d.shared_emails.join(', ')}, {ordersText(d.orders)}
              </span>
            </div>
            {asking === d.id ? (
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label={`Merge ${d.display_name}`}>
                <span className="text-[13px]">
                  Move {ordersText(d.orders)} here and archive {d.display_name}?
                </span>
                <Button size="sm" disabled={busy} onClick={() => merge(d)}>
                  Merge
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAsking(null)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setAsking(d.id)
                  setError(null)
                  setDone(null)
                }}
              >
                Merge into this customer
              </Button>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="text-[13px] text-muted-foreground">
          {done}
        </p>
      )}
    </section>
  )
}

/** "Merged into <name>" for a customer the shop merged into another (#8701). */
export function MergedInto({ id }: { id: string }) {
  const kept = useAsync(() => api.customer(id), [id])
  return (
    <span className="text-sm text-muted-foreground">
      Merged into{' '}
      <Link to={`/customers/${id}`} className="text-foreground underline-offset-4 hover:underline">
        {kept.data?.display_name ?? 'another customer'}
      </Link>
    </span>
  )
}
