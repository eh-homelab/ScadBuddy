import { useEffect, useState } from 'react'
import { ApiError, api } from '../../api/client'
import type { Payment, PaymentDetails, ProviderPayload } from '../../api/types'
import { formatMoney } from '../../lib/money'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

/**
 * #8685 — what a provider says about one payment, under its line on the order page: its ids,
 * the payer, the status, gross, fee and net, the times, and a link to its receipt. The labels are the provider's
 * own words for its ids; a field it never told is left out.
 */

/** Each provider's name for the two ids every payment has. */
const ID_LABELS: Record<string, { transaction: string; order: string }> = {
  paypal: { transaction: 'Capture (transaction) id', order: 'PayPal order' },
  stripe: { transaction: 'Charge', order: 'Checkout Session' },
}

function when(iso: string | null | undefined): string | null {
  return iso ? new Date(iso).toLocaleString() : null
}

/** The provider's receipt page as a link, only when it is an https URL. */
function receiptLink(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

/** The rows of a payment's details, in reading order: who paid, what moved, then the ids. */
function detailRows(provider: string, details: PaymentDetails, exponent: number): [string, string][] {
  const ids = ID_LABELS[provider] ?? { transaction: 'Transaction', order: 'Order' }
  const money = (minor: number | null | undefined) => (minor == null || !details.currency ? null : formatMoney(minor, details.currency, exponent))
  const payer = [details.payer_name, details.payer_email].filter(Boolean).join(', ')
  const rows: [string, string | null | undefined][] = [
    ['Payer', payer || null],
    ['Payer id', details.payer_id],
    ['Status', details.status],
    ['Gross', money(details.gross_minor)],
    ['Fee', money(details.fee_minor)],
    ['Net', money(details.net_minor)],
    [ids.transaction, details.transaction_id],
    [ids.order, details.order_id],
    ['PaymentIntent', details.payment_intent_id],
    ['Balance transaction', details.balance_transaction_id],
    ['Refund', details.refund_id],
    ['Invoice id', details.invoice_id],
    ['Custom id', details.custom_id],
    ['Created', when(details.created_at)],
    ['Updated', when(details.updated_at)],
  ]
  return rows.filter((row): row is [string, string] => typeof row[1] === 'string' && row[1] !== '')
}

export function ProviderPaymentDetails({ payment, exponent, advanced }: { payment: Payment; exponent: number; advanced: boolean }) {
  const [open, setOpen] = useState(false)
  const [raw, setRaw] = useState(false)
  const details = payment.provider_details
  if (!payment.provider || (!details && !advanced)) return null
  const rows = details ? detailRows(payment.provider, details, exponent) : []
  const receipt = receiptLink(details?.receipt_url)
  const label = `payment ${payment.reference ?? payment.id}`
  return (
    <div className="flex flex-col gap-1 pl-3">
      <div className="flex flex-wrap gap-x-3">
        {(rows.length > 0 || receipt) && (
          <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the provider's details of ${label}`} onClick={() => setOpen(!open)}>
            {open ? 'Hide details' : 'Details'}
          </button>
        )}
        {advanced && (
          <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" aria-label={`Raw payload of ${label}`} onClick={() => setRaw(true)}>
            Raw payload
          </button>
        )}
      </div>
      {open && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs" aria-label={`The provider's details of ${label}`}>
          {rows.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="min-w-0 break-all font-mono">{value}</dd>
            </div>
          ))}
          {receipt && (
            <div className="contents">
              <dt className="text-muted-foreground">Receipt</dt>
              <dd className="min-w-0">
                <a href={receipt} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
                  Open the provider's receipt
                </a>
              </dd>
            </div>
          )}
        </dl>
      )}
      {raw && <RawPayloads payment={payment} onClose={() => setRaw(false)} />}
    </div>
  )
}

const SOURCE: Record<ProviderPayload['source'], string> = { capture: 'Capture answer', webhook: 'Webhook delivery' }
const UNAVAILABLE: Record<string, string> = {
  no_store: 'Not kept: this shop keeps no blob store.',
  no_kek: 'Not kept: no encryption key was set.',
  store_failed: 'Not kept: the blob store failed.',
  no_answer: 'The provider did not answer.',
  too_large: 'Not kept: the body was too large.',
  limited: 'Not kept: too many unverified deliveries that hour.',
  not_connected: 'Not kept: the provider was not connected.',
  too_deep: 'Cannot be shown: the body nests too deeply to mask.',
  pending: 'Not kept: the service stopped while it stored it.',
}

/** The payloads behind one payment, read when the dialog opens: a person's read, opened from the sealed store. */
function RawPayloads({ payment, onClose }: { payment: Payment; onClose: () => void }) {
  const [payloads, setPayloads] = useState<ProviderPayload[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    api
      .paymentPayloads(payment.id)
      .then((found) => live && setPayloads(found))
      .catch((failed: unknown) => live && setError(failed instanceof ApiError ? failed.detail : 'The payloads could not be read.'))
    return () => {
      live = false
    }
  }, [payment.id])
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Raw payload</DialogTitle>
          <DialogDescription>What the provider sent for this payment, as it came. Signatures and secrets are masked.</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto">
          {error && (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          )}
          {!error && payloads === null && <p className="text-[13px] text-muted-foreground">Reading the payloads…</p>}
          {payloads?.length === 0 && <p className="text-[13px] text-muted-foreground">Nothing is kept for this payment. Payloads are kept for the days set in Settings › Shop › Payments.</p>}
          {payloads?.map((p) => (
            <section key={`${p.source}:${p.id}`} aria-label={`${SOURCE[p.source]} ${p.id}`} className="flex flex-col gap-1.5">
              <h3 className="text-[13px] font-medium">
                {SOURCE[p.source]} <span className="font-normal text-muted-foreground">{new Date(p.at).toLocaleString()} · {p.status ?? 'no answer'} · {p.answer}{p.signature ? ` · signature ${p.signature}` : ''}</span>
              </h3>
              {p.unavailable ? (
                <p className="text-xs text-muted-foreground">{UNAVAILABLE[p.unavailable] ?? `Cannot be shown: ${p.unavailable}.`}</p>
              ) : (
                <>
                  {(p.headers ?? []).length > 0 && (
                    <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs">{(p.headers ?? []).map(([name, value]) => `${name}: ${value}`).join('\n')}</pre>
                  )}
                  <pre className="overflow-x-auto rounded-md bg-muted p-2 text-xs" data-testid="payload-body">
                    {p.body !== null && p.body !== undefined ? JSON.stringify(p.body, null, 2) : (p.body_text ?? '')}
                  </pre>
                </>
              )}
            </section>
          ))}
        </div>
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
