import { useId } from 'react'
import type { Quote, RequotePrice } from '../../api/types'
import { formatDuration } from '../../lib/format'
import { formatMoney } from '../../lib/money'
import { AppLink } from '../AppLink'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { cn } from '@/lib/utils'
import { setupStats } from './printSetups'
import { CUSTOMER_CONTACT_ANCHOR, REQUOTE_PRICE_SETTING_PATH, requoteMargin } from './requote'

function PolicyChoice({ value, title, detail, chosen, stored, disabled }: { value: RequotePrice; title: string; detail: string; chosen: boolean; stored: boolean; disabled: boolean }) {
  const id = useId()
  return (
    <label
      htmlFor={`${id}-radio`}
      className={cn(
        'flex min-w-0 cursor-pointer flex-col gap-1 rounded-md border p-2 text-[13px] transition-colors',
        chosen ? 'border-primary bg-primary/5' : 'hover:bg-muted/40',
        disabled && 'cursor-not-allowed opacity-70',
      )}
      data-testid={`requote-policy-${value}`}
    >
      <span className="flex items-center gap-2">
        <RadioGroupItem value={value} id={`${id}-radio`} disabled={disabled} aria-labelledby={`${id}-title`} aria-describedby={`${id}-detail`} />
        <span id={`${id}-title`} className="font-medium">
          {title}
        </span>
        {stored && <span className="text-xs text-muted-foreground">(your setting)</span>}
      </span>
      <span id={`${id}-detail`} className="pl-6 text-muted-foreground">
        {detail}
      </span>
    </label>
  )
}

/**
 * #9090 — the one-step print's confirmation: the accepted quote beside the new one (grams,
 * print time, price), how the new quote prices the item (the stored `order_requote_price`,
 * or the other one for this print), a thin-margin warning that never blocks, and, when the
 * charge changes, that the customer has not been told.
 */
export function RequoteConfirm({
  agreed,
  quote,
  currency,
  exponent,
  thinMarginPercent,
  policy,
  storedPolicy,
  onPolicy,
  disabled,
}: {
  /** The item's accepted quote, which the new one replaces. */
  agreed: Quote | null
  /** The new slice quote of the dialog's settings. */
  quote: Quote
  currency: string
  exponent: number
  thinMarginPercent: string | null
  /** Null while the stored policy is unread and none is picked. */
  policy: RequotePrice | null
  /** The stored `order_requote_price`, null while unread. */
  storedPolicy: RequotePrice | null
  onPolicy: (policy: RequotePrice) => void
  disabled: boolean
}) {
  const money = (minor: number) => formatMoney(minor, currency, exponent)
  const was = agreed ? setupStats(agreed) : null
  const now = setupStats(quote)
  const grams = (value: number) => `${Math.round(value * 10) / 10} g`
  const difference = agreed ? quote.total_minor - agreed.total_minor : 0
  const margin = policy === null ? null : requoteMargin(agreed, quote, policy, thinMarginPercent)
  const rows: { name: string; was: string; now: string }[] = [
    { name: 'Filament', was: was ? grams(was.grams) : '—', now: grams(now.grams) },
    { name: 'Print time', was: was ? formatDuration(was.seconds) : '—', now: formatDuration(now.seconds) },
    { name: 'Price', was: agreed ? money(agreed.total_minor) : '—', now: money(quote.total_minor) },
  ]
  return (
    <section aria-label="Update the quote" className="flex flex-col gap-2 rounded-md border p-2 text-[13px]" data-testid="requote-confirm">
      <h3 className="font-medium">Print and update the quote</h3>
      <table className="w-full text-left">
        <thead className="text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="font-normal" />
            <th scope="col" className="font-normal">
              Accepted quote
            </th>
            <th scope="col" className="font-normal">
              New quote
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name} data-testid={`requote-row-${row.name}`}>
              <th scope="row" className="font-normal text-muted-foreground">
                {row.name}
              </th>
              <td className="sb-num">{row.was}</td>
              <td className="sb-num">{row.now}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <RadioGroup value={policy ?? ''} onValueChange={(next) => onPolicy(next as RequotePrice)} aria-label="The item's price" disabled={disabled} className="grid gap-2 sm:grid-cols-2">
        <PolicyChoice
          value="absorb"
          title="Keep the agreed price"
          detail={
            agreed
              ? `The customer pays ${money(agreed.total_minor)}. ${difference > 0 ? `The shop absorbs ${money(difference)}.` : difference < 0 ? `The shop keeps ${money(-difference)} more margin.` : 'The prices are the same.'}`
              : 'The customer pays the agreed price.'
          }
          chosen={policy === 'absorb'}
          stored={storedPolicy === 'absorb'}
          disabled={disabled}
        />
        <PolicyChoice
          value="update_charge"
          title="Charge the new price"
          detail={`The item's charge becomes ${money(quote.total_minor)}.`}
          chosen={policy === 'update_charge'}
          stored={storedPolicy === 'update_charge'}
          disabled={disabled}
        />
      </RadioGroup>
      <p className="text-xs text-muted-foreground">
        Change the default in{' '}
        <AppLink href={REQUOTE_PRICE_SETTING_PATH} className="underline underline-offset-2">
          Settings › Shop › Orders
        </AppLink>
        .
      </p>
      {policy === null && <p className="text-muted-foreground">Your stored setting applies unless you pick one.</p>}
      {margin && (margin.belowCost || margin.thin) && (
        <p role="alert" className="rounded-md border border-warn/40 p-2 text-warn" data-testid="requote-margin-warning">
          {margin.belowCost
            ? `${money(margin.charged)} is below the new quote's cost, ${money(margin.cost)}.`
            : `${money(margin.charged)} leaves a thin margin, below ${thinMarginPercent} %, over the new quote's cost, ${money(margin.cost)}.`}
        </p>
      )}
      {policy === 'update_charge' && (
        <p className="text-muted-foreground" data-testid="requote-customer-untold">
          The customer is not told of the new price.{' '}
          <a href={`#${CUSTOMER_CONTACT_ANCHOR}`} className="underline underline-offset-2">
            Tell the customer
          </a>{' '}
          from the order page.
        </p>
      )}
    </section>
  )
}
