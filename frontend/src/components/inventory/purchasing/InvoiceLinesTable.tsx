import { PlusIcon, SparklesIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Spool } from '../../../api/filament'
import { setInvoiceLineKind, type InvoiceLine, type LineCandidates, type LineKind } from '../../../api/purchasing'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cmpDecimals } from '../../../lib/decimal'
import { anchors, filamentLinks } from '../../../lib/filamentLinks'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { useHashTarget } from '../../../lib/useHashTarget'
import { cn } from '@/lib/utils'
import type { ItemKind, Offer } from '../../../pages/inventory/api'
import { EntityLink } from '../../filament/EntityLink'
import { SpoolLink } from '../../filament/SpoolLink'
import { TD, TH } from '../../filament/formClasses'
import { billedOf, blankLine, countText, fillable, owedOf, receivedGap, receivedOf, receivesNothing, type LineDraft, type LineErrors, type LineItem } from './invoiceLines'
import { ItemPicker } from './ItemPicker'
import { LineLinks } from './LineLinks'
import { MakeStockDialog, type SpoolsRead } from './MakeStockDialog'
import { NewItemDialog } from './NewItemDialog'
import { message } from './priceFormat'
import { SpoolMatchPicker } from './SpoolMatchPicker'
import { StockAdoptPicker } from './StockAdoptPicker'

const NO_OFFER = '__none__'

/** What each line kind does at confirm (ruling 3), as its choice says it. */
const KIND_TITLES: Record<LineKind, string> = { stock: 'Stock', expense: 'Expense', asset: 'Asset', personal: 'Personal' }

/** What a personal line is (#9290), where the line would name its item. */
const PERSONAL_NOTE = 'Not a business cost: counted in the total, left out of spend and shipping.'

interface Shared {
  /** A money amount in the invoice's currency, with its own digits. */
  money: (amount: string) => string
  /** Every item a line can name, archived ones too, so a line's own item always has a name. */
  items: readonly LineItem[]
  spools: Spool[]
}

interface EditableProps extends Shared {
  rows: LineDraft[]
  /** The server's line for each row, by the row's key: its cost, tax and basis are shown read-only. */
  computed: ReadonlyMap<string, InvoiceLine>
  errors: LineErrors
  /** Lines are edited and not saved yet: the server's figures beside them are out of date. */
  pending?: boolean
  /** The invoice's supplier's offers. */
  offers: Offer[]
  kinds: readonly Pick<ItemKind, 'id' | 'name' | 'tracking' | 'archived_at'>[]
  /** The server's candidates for each saved line, by position. */
  candidates: ReadonlyMap<number, LineCandidates>
  /** Rows not saved yet (an amend's new lines): the first row's position, so each row finds its candidates by `firstNewPosition + index`. */
  firstNewPosition?: number
  onChange: (rows: LineDraft[]) => void
  /** A field was left, or a choice made: save the lines soon. */
  onCommit: () => void
}

const field = 'h-8 px-2 text-[13px]'
const note = 'text-[12px] text-muted-foreground'

/** "1 free" (ok) or "1 short" (warn) beside a line's units received. */
function GapChip({ gap }: { gap: ReturnType<typeof receivedGap> }) {
  if (!gap) return null
  return 'free' in gap ? (
    <Badge variant="outline" className="border-ok/40 text-ok">
      {countText(gap.free)} free
    </Badge>
  ) : (
    <Badge variant="outline" className="border-warn/40 text-warn">
      {countText(gap.short)} short
    </Badge>
  )
}

/** "2 owed" beside a line's units received: units billed that are still to come (#8778). */
function OwedChip({ owed }: { owed: string }) {
  return (
    <Badge variant="outline" className="border-primary/40 text-primary">
      {countText(owed)} owed
    </Badge>
  )
}

/** What the lines of a draft are: typed in, saved as they are left, the server's figures beside them. */
function Editable({ rows, computed, errors, pending = false, offers, items, kinds, candidates, firstNewPosition, spools, money, onChange, onCommit }: EditableProps) {
  const change = (at: number, patch: Partial<LineDraft>) => onChange(rows.map((row, i) => (i === at ? { ...row, ...patch } : row)))
  const itemOf = (id: string) => items.find((item) => item.id === id)
  const table = useRef<HTMLTableElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const [proposing, setProposing] = useState<number | null>(null)
  // A link to one line (`inventoryPaths.invoiceLine`) scrolls to it and marks it (#6869).
  const target = useHashTarget(computed.size > 0)
  // A line added by the button: its description takes focus once the row is there.
  const focusLine = useRef<number | null>(null)
  useEffect(() => {
    if (focusLine.current === null) return
    table.current?.querySelector<HTMLInputElement>(`input[aria-label="Description, line ${focusLine.current}"]`)?.focus()
    focusLine.current = null
  }, [rows.length])
  const stale = pending ? 'opacity-50' : ''
  const taken = (at: number) => new Set(rows.flatMap((row, i) => (i === at ? [] : row.adoptIds)))

  /** An item chosen: its offer at this supplier comes with it, and adopted rows of another item go. */
  function pickItem(at: number, item: LineItem) {
    const row = rows[at]!
    const offer = offers.find((one) => one.id === row.offerId && one.item_id === item.id) ?? offers.find((one) => !one.archived_at && one.item_id === item.id)
    change(at, { itemId: item.id, proposedItem: null, offerId: offer?.id ?? '', adoptIds: item.id === row.itemId ? row.adoptIds : [] })
    onCommit()
  }

  function leaveSku(at: number) {
    const row = rows[at]!
    const sku = row.sku.trim().toLowerCase()
    // Only an offer of the row's item, or of any item while the row has none; never on a row that proposes an item.
    const offer =
      row.offerId === '' && sku && !row.proposedItem
        ? offers.find((one) => !one.archived_at && one.sku.toLowerCase() === sku && (row.itemId === '' || one.item_id === row.itemId))
        : undefined
    if (offer) change(at, { offerId: offer.id, ...(row.itemId === '' && !row.proposedItem ? { itemId: offer.item_id } : {}) })
    onCommit()
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="relative overflow-x-auto rounded-md border">
        <table ref={table} aria-label="Invoice lines" className="w-full min-w-[62rem] text-left text-[13px]">
          <thead className="bg-muted/50 text-muted-foreground">
            <tr>
              <th scope="col" className={TH}>Line</th>
              <th scope="col" className={TH}>What it is</th>
              <th scope="col" className={TH}>Packs</th>
              <th scope="col" className={TH}>Received</th>
              <th scope="col" className={TH}>Unit price</th>
              <th scope="col" className={TH}>Line tax</th>
              <th scope="col" className={`${TH} text-right`}>Cost</th>
              <th scope="col" className={TH}>
                <span className="sr-only">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, at) => {
              const n = at + 1
              const problems = errors[row.key] ?? {}
              const server = computed.get(row.key)
              const item = itemOf(row.itemId)
              const offer = offers.find((one) => one.id === row.offerId)
              const offerPack = offer?.pack_size
              const billed = billedOf(row, offerPack)
              const unit = offer?.pack_uom ?? 'each'
              const filament = item?.tracking === 'filament'
              const candidate = server ? candidates.get(server.position) : firstNewPosition === undefined ? undefined : candidates.get(firstNewPosition + at)
              const suggested = !row.itemId && !row.proposedItem ? candidate?.items[0] : undefined
              const received = receivedOf(row, offerPack)
              const owed = owedOf(row)
              const adoptMax = received === null ? 1 : Math.max(1, Math.floor(Number(received)))
              return (
                <tr
                  key={row.key}
                  id={server ? anchors.invoiceLine(server.id) : undefined}
                  data-line={n}
                  aria-current={server && target === anchors.invoiceLine(server.id) ? 'location' : undefined}
                  className="scroll-mt-24 border-t align-top aria-[current=location]:bg-secondary/60"
                >
                  <td className={`${TD} min-w-52`}>
                    <div className="flex flex-col gap-1">
                      <Input className={field} aria-label={`Description, line ${n}`} aria-invalid={problems.description ? true : undefined} value={row.description} onChange={(e) => change(at, { description: e.target.value })} onBlur={onCommit} />
                      {problems.description && <p className="text-[12px] text-warn">{problems.description}</p>}
                      <div className="flex gap-1">
                        <Input className={field} aria-label={`SKU, line ${n}`} placeholder="SKU" value={row.sku} onChange={(e) => change(at, { sku: e.target.value })} onBlur={() => leaveSku(at)} />
                        <Input className={field} aria-label={`Colour code, line ${n}`} placeholder="Colour code" value={row.colourCode} onChange={(e) => change(at, { colourCode: e.target.value })} onBlur={onCommit} />
                      </div>
                    </div>
                  </td>
                  <td className={`${TD} min-w-56`}>
                    <div className="flex flex-col gap-1">
                      <div className="flex gap-1">
                        <Select
                          value={row.kind}
                          onValueChange={(next) => {
                            const kind = next as LineKind
                            change(at, {
                              kind,
                              ...(receivesNothing(kind) ? { adoptIds: [], owedUnits: '' } : {}),
                              // A personal line names no item (#9290).
                              ...(kind === 'personal' ? { itemId: '', offerId: '', proposedItem: null } : {}),
                            })
                            onCommit()
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={`Line kind, line ${n}`} className="w-28 shrink-0">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {(Object.keys(KIND_TITLES) as LineKind[]).map((kind) => (
                              <SelectItem key={kind} value={kind}>
                                {KIND_TITLES[kind]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {row.kind === 'personal' ? (
                          <p className={`${note} flex-1 self-center`}>{PERSONAL_NOTE}</p>
                        ) : row.proposedItem && !row.itemId ? (
                          <span className="flex min-w-0 flex-1 items-center gap-1 rounded-md border border-dashed px-2 text-[12px]" title="Made when you confirm the invoice">
                            <SparklesIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                            <span className="truncate">New: {row.proposedItem.name ?? String((row.proposedItem.spool_type as { code?: string } | null)?.code ?? row.proposedItem.kind)}</span>
                          </span>
                        ) : (
                          <ItemPicker label={`Item, line ${n}`} items={items} kinds={kinds} value={row.itemId} onPick={(next) => pickItem(at, next)} className="min-w-0 flex-1" />
                        )}
                      </div>
                      {row.kind !== 'personal' && suggested && itemOf(suggested.item_id) && (
                        <button type="button" className="w-fit text-left text-[12px] text-muted-foreground underline underline-offset-4 hover:text-foreground" onClick={() => pickItem(at, itemOf(suggested.item_id)!)}>
                          Use {itemOf(suggested.item_id)!.name} (by {suggested.by})
                        </button>
                      )}
                      <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1', row.kind === 'personal' && 'hidden')}>
                        <button type="button" className="text-[12px] underline underline-offset-4" onClick={() => setProposing(at)}>
                          New item
                        </button>
                        {row.proposedItem && !row.itemId && (
                          <button
                            type="button"
                            className="text-[12px] text-muted-foreground underline underline-offset-4"
                            onClick={() => {
                              change(at, { proposedItem: null })
                              onCommit()
                            }}
                          >
                            Drop the new item
                          </button>
                        )}
                      </div>
                      {row.itemId && (
                        <Select
                          value={row.offerId || NO_OFFER}
                          onValueChange={(next) => {
                            change(at, { offerId: next === NO_OFFER ? '' : next })
                            onCommit()
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={`Offer, line ${n}`} className="w-full">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={NO_OFFER}>Offer by SKU</SelectItem>
                            {offers
                              .filter((one) => one.item_id === row.itemId && (!one.archived_at || one.id === row.offerId))
                              .map((one) => (
                                <SelectItem key={one.id} value={one.id}>
                                  {one.sku}, pack of {countText(one.pack_size)} {one.pack_uom}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      )}
                      {!receivesNothing(row.kind) && item && filament && (
                        <FilamentAdopt line={n} row={row} spools={spools} taken={taken(at)} quantity={adoptMax} money={money} onChange={(next) => (change(at, { adoptIds: next }), onCommit())} />
                      )}
                      {!receivesNothing(row.kind) && item && !filament && item.tracking !== 'none' && (
                        <StockAdoptPicker
                          line={n}
                          rows={(candidate?.adopt ?? []).filter((one) => one.item_id === row.itemId && !one.spool_id && !taken(at).has(one.lot_id ?? one.unit_id ?? ''))}
                          max={adoptMax}
                          value={row.adoptIds}
                          onChange={(next) => {
                            change(at, { adoptIds: next })
                            onCommit()
                          }}
                        />
                      )}
                    </div>
                  </td>
                  <td className={TD}>
                    <Input className={`${field} w-16`} inputMode="numeric" aria-label={`Packs, line ${n}`} aria-invalid={problems.quantity ? true : undefined} value={row.quantity} onChange={(e) => change(at, { quantity: e.target.value })} onBlur={onCommit} />
                    {problems.quantity && <p className="mt-1 max-w-24 text-[12px] text-warn">{problems.quantity}</p>}
                  </td>
                  <td className={`${TD} min-w-40`}>
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-1">
                        <Input
                          className={`${field} w-16`}
                          inputMode="decimal"
                          aria-label={`Pack size, line ${n}`}
                          placeholder={offerPack ? countText(offerPack) : '1'}
                          aria-invalid={problems.packSize ? true : undefined}
                          value={row.packSize}
                          onChange={(e) => change(at, { packSize: e.target.value })}
                          onBlur={onCommit}
                        />
                        <span className={note}>a pack</span>
                      </div>
                      {problems.packSize && <p className="max-w-40 text-[12px] text-warn">{problems.packSize}</p>}
                      <p className={note}>{billed === null ? 'Billed: enter the packs' : `Billed ${countText(billed)} ${unit}`}</p>
                      <div className="flex items-center gap-1">
                        <Input
                          className={`${field} w-16`}
                          inputMode="decimal"
                          aria-label={`Units received, line ${n}`}
                          placeholder={billed === null ? '' : countText(billed)}
                          aria-invalid={problems.receivedUnits ? true : undefined}
                          value={row.receivedUnits}
                          onChange={(e) => change(at, { receivedUnits: e.target.value })}
                          onBlur={onCommit}
                        />
                        <GapChip gap={receivedGap(row, offerPack)} />
                        {owed && <OwedChip owed={owed} />}
                      </div>
                      {problems.receivedUnits && <p className="max-w-40 text-[12px] text-warn">{problems.receivedUnits}</p>}
                      {!receivesNothing(row.kind) && (
                        <div className="flex items-center gap-1">
                          <Input
                            className={`${field} w-16`}
                            inputMode="decimal"
                            aria-label={`Units owed, line ${n}`}
                            placeholder="0"
                            aria-invalid={problems.owedUnits ? true : undefined}
                            value={row.owedUnits}
                            onChange={(e) => change(at, { owedUnits: e.target.value })}
                            onBlur={onCommit}
                          />
                          <span className={note}>still to come</span>
                        </div>
                      )}
                      {problems.owedUnits && <p className="max-w-40 text-[12px] text-warn">{problems.owedUnits}</p>}
                    </div>
                  </td>
                  <td className={TD}>
                    <Input className={`${field} w-24`} inputMode="decimal" aria-label={`Unit price, line ${n}`} aria-invalid={problems.unitPrice ? true : undefined} value={row.unitPrice} onChange={(e) => change(at, { unitPrice: e.target.value })} onBlur={onCommit} />
                    <p className={`${note} mt-1`}>a pack</p>
                    {problems.unitPrice && <p className="mt-1 max-w-28 text-[12px] text-warn">{problems.unitPrice}</p>}
                  </td>
                  <td className={TD}>
                    <Input className={`${field} w-20`} inputMode="decimal" aria-label={`Line tax, line ${n}`} placeholder="Receipt-wide" aria-invalid={problems.lineTax ? true : undefined} value={row.lineTax} onChange={(e) => change(at, { lineTax: e.target.value })} onBlur={onCommit} />
                    {problems.lineTax && <p className="mt-1 max-w-28 text-[12px] text-warn">{problems.lineTax}</p>}
                    {server && (
                      <p className={`mt-1 text-[12px] text-muted-foreground ${stale}`} title={pending ? 'Worked out again when the lines are saved' : undefined}>
                        {money(server.line_tax)}
                        {server.tax_basis !== 'none' && server.tax_basis !== 'line' && <span className="block">{server.tax_basis}</span>}
                      </p>
                    )}
                  </td>
                  <td className={`${TD} text-right tabular-nums ${stale}`} title={pending ? 'Worked out again when the lines are saved' : undefined}>
                    {server ? (
                      <>
                        {money(server.allocated_cost)}
                        {server.unit_cost && <span className="block text-[12px] text-muted-foreground">{money(server.unit_cost)} each</span>}
                      </>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className={`${TD} text-right`}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove line ${n}`}
                      onClick={() => {
                        onChange(rows.filter((_, i) => i !== at))
                        onCommit()
                        // The row and its button are gone: focus the button that adds one.
                        addButton.current?.focus()
                      }}
                    >
                      <Trash2Icon aria-hidden />
                    </Button>
                  </td>
                </tr>
              )
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className={`${TD} text-muted-foreground`}>
                  No lines yet. Add one for each product on the receipt.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          ref={addButton}
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            focusLine.current = rows.length + 1
            onChange([...rows, blankLine()])
          }}
        >
          <PlusIcon aria-hidden />
          Add line
        </Button>
        <p className="text-[12px] text-muted-foreground">Leave every line tax empty to spread the receipt&apos;s tax over the lines by price.</p>
      </div>
      {proposing !== null && rows[proposing] && (
        <NewItemDialog
          line={proposing + 1}
          kinds={kinds}
          start={rows[proposing]!.description}
          onClose={() => setProposing(null)}
          onPropose={(proposed) => {
            change(proposing, { itemId: '', offerId: '', adoptIds: [], proposedItem: proposed })
            setProposing(null)
            onCommit()
          }}
        />
      )}
    </div>
  )
}

/** A filament line's spools to adopt, and the cost per kg each costed one has that the line replaces (#6700). */
function FilamentAdopt({ line, row, spools, taken, quantity, money, onChange }: { line: number; row: LineDraft; spools: Spool[]; taken: ReadonlySet<string>; quantity: number; money: (amount: string) => string; onChange: (next: string[]) => void }) {
  const candidates = fillable(spools, row.itemId, taken)
  const ticked = row.adoptIds.map((id) => spools.find((one) => one.id === id)).filter((one): one is Spool => !!one)
  return (
    <>
      <SpoolMatchPicker line={line} candidates={[...ticked.filter((one) => !candidates.some((c) => c.id === one.id)), ...candidates]} quantity={quantity} value={row.adoptIds} money={money} onChange={onChange} />
      {ticked.some((one) => one.cost_per_kg !== null) && (
        <ul className="flex flex-col text-[12px] text-muted-foreground">
          {ticked
            .filter((one) => one.cost_per_kg !== null)
            .map((one) => (
              <li key={one.id}>
                <SpoolLink spool={one} className="underline-offset-4 hover:underline">
                  Spool #{one.number}
                </SpoolLink>{' '}
                replaces {money(one.cost_per_kg!)}/kg
              </li>
            ))}
        </ul>
      )}
    </>
  )
}

interface FrozenOnly {
  lines: InvoiceLine[]
  supplierId?: string
  /** The invoice's id: with it, an expense line can be marked personal and back (#9290), or made stock (#9291). */
  invoiceId?: string
  /** The item kinds the "Make it stock" item picker groups by. */
  kinds?: readonly Pick<ItemKind, 'id' | 'name'>[]
  /** A line's kind changed: read the invoice again. */
  onKindChanged?: () => void
  /** `spools` was read after the invoice was confirmed, so a spool it lacks is gone. */
  spoolsCurrent?: boolean
  /** Where the newest read of `spools` is, for "Make it stock" of a filament item. */
  spoolsRead?: SpoolsRead
  /** Read `spools` again, after a failed read. */
  onReadSpools?: () => void
  /** A line's links were saved: read the invoice again. */
  onLinksChanged?: () => void
}

/** What a confirmed line made: its lots, units and spools, each linked to its page (#6869). */
function MadeList({ line, spools, spoolsCurrent }: { line: InvoiceLine; spools: Spool[]; spoolsCurrent: boolean }) {
  const spoolNumber = new Map(spools.map((spool) => [spool.id, spool.number]))
  if (line.made.length === 0) return <span className="text-muted-foreground">{line.kind === 'expense' ? 'An expense' : line.kind === 'personal' ? 'Nothing: a personal purchase' : '—'}</span>
  return (
    <ul className="flex flex-wrap gap-x-2 gap-y-1">
      {line.made.map((made) => (
        <li key={made.id}>
          {made.spool_id ? (
            // A spool missing from a read that covers it, archived too, was deleted (R-6869-5).
            spoolsCurrent && !spoolNumber.has(made.spool_id) ? (
              <EntityLink to={filamentLinks.spool(made.spool_id)} deleted>
                Spool
              </EntityLink>
            ) : (
              <SpoolLink spool={{ id: made.spool_id }} className="underline-offset-4 hover:underline">
                Spool #{spoolNumber.get(made.spool_id) ?? '?'}
              </SpoolLink>
            )
          ) : made.kind === 'lot' && line.item_id ? (
            <EntityLink to={inventoryPaths.itemLot(line.item_id, made.id)}>Lot</EntityLink>
          ) : (
            <EntityLink to={made.kind === 'lot' ? inventoryPaths.lot(made.id) : inventoryPaths.unit(made.id)}>{made.kind === 'lot' ? 'Lot' : 'Unit'}</EntityLink>
          )}
        </li>
      ))}
    </ul>
  )
}

/**
 * A confirmed expense line's "Mark as personal" and "Make it stock…" (#9291, MakeStockDialog),
 * and a personal line's "Mark as business expense" (#9290). An expense line with links cannot be
 * personal or stock: both actions are off and say so. A stock or asset line made stock, so it
 * has no action.
 */
function KindAction({
  invoiceId,
  line,
  items,
  kinds,
  spools,
  spoolsRead,
  onReadSpools,
  money,
  onChanged,
}: {
  invoiceId: string
  line: InvoiceLine
  items: readonly LineItem[]
  kinds: readonly Pick<ItemKind, 'id' | 'name'>[]
  spools: Spool[]
  spoolsRead: SpoolsRead
  onReadSpools?: () => void
  money: (amount: string) => string
  onChanged?: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [making, setMaking] = useState(false)
  if (line.kind !== 'expense' && line.kind !== 'personal') return null
  const next = line.kind === 'expense' ? 'personal' : 'expense'
  const linked = line.kind === 'expense' && line.links.length > 0

  async function mark() {
    setBusy(true)
    setError(null)
    try {
      await setInvoiceLineKind(invoiceId, line.id, { kind: next })
      onChanged?.()
    } catch (failure) {
      setError(message(failure, 'The line was not changed. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1 flex flex-col items-start gap-0.5 text-[12px]">
      <div className="flex flex-wrap gap-x-3">
        <button type="button" className="underline underline-offset-4 disabled:text-muted-foreground disabled:no-underline" aria-label={`${next === 'personal' ? 'Mark as personal' : 'Mark as business expense'}, line ${line.position}`} disabled={busy || linked} onClick={() => void mark()}>
          {next === 'personal' ? 'Mark as personal' : 'Mark as business expense'}
        </button>
        {line.kind === 'expense' && (
          <button type="button" className="underline underline-offset-4 disabled:text-muted-foreground disabled:no-underline" aria-label={`Make it stock, line ${line.position}`} disabled={busy || linked} onClick={() => setMaking(true)}>
            Make it stock…
          </button>
        )}
      </div>
      {linked && <span className="text-muted-foreground">Remove its links first: a personal or stock line takes none.</span>}
      {error && (
        <span role="alert" className="text-warn">
          {error}
        </span>
      )}
      {making && <MakeStockDialog open={making} onOpenChange={setMaking} invoiceId={invoiceId} line={line} items={items} kinds={kinds} spools={spools} spoolsRead={spoolsRead} onReadSpools={onReadSpools} money={money} onDone={onChanged} />}
    </div>
  )
}

/** A confirmed invoice's lines: what was bought, billed and received, what it cost, what it made, and its links. */
function Frozen({ lines, items, kinds = [], spools, spoolsCurrent = false, spoolsRead = 'ready', onReadSpools, money, supplierId, invoiceId, onLinksChanged, onKindChanged }: Shared & FrozenOnly) {
  // A link to one line (`inventoryPaths.invoiceLine`) scrolls to it and marks it (#6869).
  const target = useHashTarget(lines.length > 0)
  return (
    <div className="relative overflow-x-auto rounded-md border">
      <table aria-label="Invoice lines" className="w-full min-w-[52rem] text-left text-[13px]">
        <thead className="bg-muted/50 text-muted-foreground">
          <tr>
            <th scope="col" className={TH}>Line</th>
            <th scope="col" className={TH}>Item</th>
            <th scope="col" className={`${TH} text-right`}>Billed</th>
            <th scope="col" className={`${TH} text-right`}>Received</th>
            <th scope="col" className={`${TH} text-right`}>Cost</th>
            <th scope="col" className={TH}>Made</th>
            <th scope="col" className={TH}>Links</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line, at) => {
            const item = items.find((one) => one.id === line.item_id)
            const received = line.received_units ?? line.billed_units
            return (
              <tr
                key={line.id}
                id={anchors.invoiceLine(line.id)}
                data-line={at + 1}
                aria-current={target === anchors.invoiceLine(line.id) ? 'location' : undefined}
                className={cn('scroll-mt-24 border-t align-top aria-[current=location]:bg-secondary/60')}
              >
                <td className={TD}>
                  {line.description}
                  {(line.sku || line.colour_code) && (
                    <span className="block text-[12px] text-muted-foreground">
                      {line.sku && supplierId && line.offer_id ? <EntityLink to={inventoryPaths.supplierOffer(supplierId, line.offer_id)}>{line.sku}</EntityLink> : line.sku}
                      {line.sku && line.colour_code ? ', ' : ''}
                      {line.colour_code}
                    </span>
                  )}
                </td>
                <td className={TD}>
                  {line.item_id && item ? (
                    <EntityLink to={item.tracking === 'filament' ? filamentLinks.type(item.id) : inventoryPaths.item(item.id)}>{item.name}</EntityLink>
                  ) : line.item_id ? (
                    <EntityLink to={inventoryPaths.item(line.item_id)}>Item</EntityLink>
                  ) : (
                    <span className="text-muted-foreground">No item</span>
                  )}
                  <span className="block text-[12px] text-muted-foreground">{KIND_TITLES[line.kind]}</span>
                  {invoiceId && <KindAction invoiceId={invoiceId} line={line} items={items} kinds={kinds} spools={spools} spoolsRead={spoolsRead} onReadSpools={onReadSpools} money={money} onChanged={onKindChanged} />}
                </td>
                <td className={`${TD} text-right tabular-nums`}>
                  {line.quantity} × {countText(line.pack_size)} = {countText(line.billed_units)}
                  <span className="block text-[12px] text-muted-foreground">{money(line.unit_price)} a pack</span>
                </td>
                <td className={`${TD} text-right tabular-nums`}>
                  {countText(received)}
                  {(Number(line.free_units) > 0 || Number(line.short_units) > 0) && (
                    <span className="mt-0.5 block">
                      <GapChip gap={Number(line.free_units) > 0 ? { free: line.free_units } : { short: line.short_units }} />
                    </span>
                  )}
                  {cmpDecimals(line.owed_units, '0') > 0 && (
                    <span className="mt-0.5 block">
                      <OwedChip owed={line.owed_units} />
                    </span>
                  )}
                </td>
                <td className={`${TD} text-right tabular-nums`}>
                  {money(line.allocated_cost)}
                  {line.unit_cost && <span className="block text-[12px] text-muted-foreground">{money(line.unit_cost)} each</span>}
                  <span className="block text-[12px] text-muted-foreground">
                    tax {money(line.line_tax)}
                    {line.tax_basis !== 'none' && line.tax_basis !== 'line' ? `, ${line.tax_basis}` : ''}
                  </span>
                </td>
                <td className={TD}>
                  <MadeList line={line} spools={spools} spoolsCurrent={spoolsCurrent} />
                </td>
                <td className={TD}>
                  {line.kind === 'personal' ? <span className="text-[12px] text-muted-foreground">None: a personal line takes no links</span> : <LineLinks line={line} onSaved={onLinksChanged} />}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function InvoiceLinesTable(props: ({ editable: true } & EditableProps) | ({ editable: false } & FrozenOnly & Shared)) {
  return props.editable ? <Editable {...props} /> : <Frozen {...props} />
}
