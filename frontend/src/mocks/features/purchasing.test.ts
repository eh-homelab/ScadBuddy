import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { createSpool, getSpool, getType, listSpoolEvents, listSpools } from '../../api/filament'
import {
  amendInvoice,
  clearShopping,
  confirmInvoice,
  createInvoice,
  createSupplier,
  deleteInvoice,
  deletePrice,
  entityInvoiceLines,
  getCandidates,
  getInvoice,
  getPriceSheet,
  getPurchasingMetrics,
  getSupplierStats,
  invoiceConflictId,
  invoiceFileUrl,
  listInvoices,
  listItemPrices,
  listShopping,
  listSuppliers,
  patchInvoice,
  patchShopping,
  patchSupplier,
  putInvoiceLines,
  putLineLinks,
  runningImportId,
  setInvoiceLineKind,
  startInvoiceImport,
  uploadInvoiceFile,
  addShopping,
  zeroCostRefusal,
  type InvoiceLine,
} from '../../api/purchasing'
import { inventoryApi } from '../../pages/inventory/api'
import { resetMockState } from '../handlers'
import { linkBookType } from './filament'
import { M, spoolId, T } from './filament/seed'
import { inventoryMock, newOffer } from './inventory'
import { INVENTORY } from './inventorySeed'
import { typeSuppliersOf } from './purchasing'
import { INVOICE, ITEM, LINE, PRODUCT, SUPPLIER } from './purchasingSeed'

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

/** The spools a confirmed line made or adopted. */
const spools = (line: InvoiceLine) => line.made.flatMap((made) => (made.spool_id ? [made.spool_id] : []))

describe('the purchasing mocks (#9006 K3)', () => {
  it('starts an invoice import as the agent route does: a session, then 409 import_running, 409 confirmed, 422', async () => {
    resetMockState()
    const first = await startInvoiceImport(INVOICE.DRAFT_A)
    expect((await getInvoice(INVOICE.DRAFT_A)).import_run_id).toBe(first.session_id)
    const again = await refusal(startInvoiceImport(INVOICE.DRAFT_A))
    expect(again.status).toBe(409)
    expect(runningImportId(again)).toBe(first.session_id)
    expect((await refusal(startInvoiceImport(INVOICE.CONFIRMED_A))).problem).toMatchObject({ type: 'confirmed' })
    expect((await refusal(startInvoiceImport(INVOICE.DRAFT_B))).status).toBe(422)
  })

  it('seeds the suppliers with their offers of every kind, the invoices and the shopping list', async () => {
    resetMockState()
    expect((await listSuppliers()).map((row) => [row.name, row.product_count])).toEqual([
      ['Amazon', 2],
      ['Bambu Lab', 3],
      ['Micro Center', 1],
    ])
    expect((await listInvoices({ status: 'draft' })).length).toBe(2)
    expect((await listInvoices({ status: 'confirmed' })).length).toBe(2)
    const list = await listShopping()
    expect(list.filter((item) => item.status === 'purchased').map((item) => item.id)).toEqual([ITEM.CLEAR])
    expect(list.at(-1)?.status).toBe('purchased')
    expect(list.find((item) => item.id === ITEM.HOOK)).toMatchObject({ item_id: INVENTORY.HOOK, item_name: 'Silver keychain hook', kind_id: 'hardware', type_id: null })
  })

  it('works out tax and cost exactly, as the backend does, with the units billed and the unit cost', async () => {
    resetMockState()
    const draft = await getInvoice(INVOICE.DRAFT_A)
    expect(draft.difference).toBe('0.0000')
    expect(draft.reconciles).toBe(true)
    expect(draft.lines.map((line) => [line.line_tax, line.allocated_cost, line.tax_basis])).toEqual([
      ['3.2957', '43.2757', 'receipt-wide 8.2%'],
      ['3.9543', '51.9243', 'receipt-wide 8.2%'],
    ])
    expect(draft.lines[0]).toMatchObject({ billed_units: '2', free_units: '0', short_units: '0', unit_cost: '21.6379', kind: 'stock' })
  })

  it('refuses a mixed line tax, a fifth decimal and a quantity over 1,000 with 422', async () => {
    resetMockState()
    const line = { description: 'x', quantity: 1, unit_price: '10' }
    const base = { supplier_id: SUPPLIER.BAMBU, invoice_date: '2026-11-16', currency: 'USD', subtotal: '20', total: '20' }
    expect((await refusal(createInvoice({ ...base, lines: [{ ...line, line_tax: '1' }, line] }))).status).toBe(422)
    expect((await refusal(createInvoice({ ...base, subtotal: '20.00001', lines: [line] }))).status).toBe(422)
    expect((await refusal(createInvoice({ ...base, lines: [{ ...line, quantity: 1001 }] }))).status).toBe(422)
  })

  it('refuses a duplicate number with 409 and the first invoice', async () => {
    resetMockState()
    const body = { supplier_id: SUPPLIER.BAMBU, invoice_date: '2026-11-16', currency: 'USD', subtotal: '0', total: '0', number: 'US-441907' }
    const error = await refusal(createInvoice(body))
    expect(error.status).toBe(409)
    expect(invoiceConflictId(error)).toBe(INVOICE.CONFIRMED_A)
    const made = await createInvoice({ ...body, number: 'NEW-1' })
    expect(invoiceConflictId(await refusal(patchInvoice(made.id, { number: 'US-441907' })))).toBe(INVOICE.CONFIRMED_A)
  })

  it('freezes a confirmed invoice but for its note', async () => {
    resetMockState()
    expect((await patchInvoice(INVOICE.CONFIRMED_A, { note: 'filed' })).note).toBe('filed')
    const frozen = await refusal(patchInvoice(INVOICE.CONFIRMED_A, { total: '1' }))
    expect([frozen.status, invoiceConflictId(frozen)]).toEqual([409, null])
    expect((await refusal(putInvoiceLines(INVOICE.CONFIRMED_A, []))).status).toBe(409)
    expect((await refusal(deleteInvoice(INVOICE.CONFIRMED_A))).status).toBe(409)
  })

  it('keeps both of two saves that overlap: a save reads the invoice once its body has arrived (#12015)', async () => {
    resetMockState()
    let arrive = () => {}
    const arrived = new Promise<void>((resolve) => (arrive = resolve))
    const json = Request.prototype.json
    const read = vi.spyOn(Request.prototype, 'json').mockImplementationOnce(async function (this: Request) {
      const body: unknown = await json.call(this)
      await arrived
      return body
    })
    const slow = patchInvoice(INVOICE.DRAFT_A, { tax: '4' })
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    await patchInvoice(INVOICE.DRAFT_A, { total: '59' })
    arrive()
    await slow
    read.mockRestore()
    expect(await getInvoice(INVOICE.DRAFT_A)).toMatchObject({ tax: '4.0000', total: '59.0000' })
  })

  it('refuses a wrong currency, an empty draft, an unreconciled total and a line with no item on confirm, writing nothing', async () => {
    resetMockState()
    const base = { supplier_id: SUPPLIER.BAMBU, invoice_date: '2026-11-16', subtotal: '10', total: '10' }
    const eur = await createInvoice({ ...base, currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price: '10', item_id: T.JADE }] })
    expect((await refusal(confirmInvoice(eur.id))).problem).toMatchObject({ code: 'invoice_currency' })
    const empty = await createInvoice({ ...base, currency: 'USD' })
    expect((await refusal(confirmInvoice(empty.id))).problem).toMatchObject({ code: 'invoice_no_lines' })
    const off = await createInvoice({ ...base, currency: 'USD', total: '12', lines: [{ description: 'x', quantity: 1, unit_price: '10', item_id: T.JADE }] })
    expect((await refusal(confirmInvoice(off.id))).problem).toMatchObject({ code: 'invoice_not_reconciled', difference: '2.0000' })
    const bare = await createInvoice({ ...base, currency: 'USD', lines: [{ description: 'x', quantity: 1, unit_price: '10' }] })
    const none = await refusal(confirmInvoice(bare.id))
    expect([none.status, none.detail]).toEqual([409, 'line 1: it names no item and proposes none'])
    expect((await getInvoice(off.id)).status).toBe('draft')
  })

  it('asks for a $0 line\'s values with 409, refuses a misfit with 422, then prices the offer and the type from them (#9301)', async () => {
    resetMockState()
    const gift = await createInvoice({
      supplier_id: SUPPLIER.BAMBU,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '10',
      total: '10',
      lines: [
        { description: 'Jade', quantity: 1, unit_price: '10', item_id: T.JADE },
        { description: 'Free black', quantity: 1, unit_price: '0', item_id: T.BLACK },
      ],
    })
    expect(zeroCostRefusal(await refusal(confirmInvoice(gift.id)))).toEqual({ positions: [2], typeCost: [2] })
    const misfit = await refusal(confirmInvoice(gift.id, [{ position: 1, offer_value_minor: 100, type_cost_per_kg: '10' }]))
    expect([misfit.status, misfit.problem.positions]).toEqual([422, [1]])
    expect((await getInvoice(gift.id)).status).toBe('draft')
    const done = await confirmInvoice(gift.id, [{ position: 2, offer_value_minor: 1250, type_cost_per_kg: '24.5' }])
    expect(done.status).toBe('confirmed')
    const points = await listItemPrices(T.BLACK)
    expect(points.find((point) => point.invoice_line_id === done.lines[1]!.id)?.price).toBe('12.5')
    expect((await getType(T.BLACK)).cost_per_kg).toBe('24.5')
  })

  it("names the price book row of the $0 line's type again when it takes the type cost, as Go's linkBook does (#9588)", async () => {
    resetMockState()
    const before = (await getType(T.BLACK)).filament_id
    linkBookType(T.BLACK, 'stale-row')
    const gift = await createInvoice({
      supplier_id: SUPPLIER.BAMBU,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '10',
      total: '10',
      lines: [
        { description: 'Jade', quantity: 1, unit_price: '10', item_id: T.JADE },
        { description: 'Free black', quantity: 1, unit_price: '0', item_id: T.BLACK },
      ],
    })
    await confirmInvoice(gift.id, [{ position: 2, offer_value_minor: 1250, type_cost_per_kg: '24.5' }])
    expect((await getType(T.BLACK)).filament_id).toBe(before)
  })

  /** A Bambu draft whose `free` lines cost 0, each of type `T.MISTLETOE`, after one paid Jade line. */
  const freeDraft = (free: number) =>
    createInvoice({
      supplier_id: SUPPLIER.BAMBU,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '10',
      total: '10',
      lines: [
        { description: 'Jade', quantity: 1, unit_price: '10', item_id: T.JADE },
        ...Array.from({ length: free }, () => ({ description: 'Free mistletoe', quantity: 1, unit_price: '0', item_id: T.MISTLETOE })),
      ],
    })

  it("gives the $0 line's type cost an edited event on each spool that takes its cost from the type, and bounds it (#9301)", async () => {
    resetMockState()
    const inherits = await createSpool({ type_id: T.MISTLETOE })
    const gift = await freeDraft(1)
    const high = await refusal(confirmInvoice(gift.id, [{ position: 2, offer_value_minor: 100, type_cost_per_kg: '100000000' }]))
    expect([high.status, high.problem.positions]).toEqual([422, [2]])
    await confirmInvoice(gift.id, [{ position: 2, offer_value_minor: 1250, type_cost_per_kg: '25' }])
    const edited = (await listSpoolEvents(inherits.id)).filter((event) => event.kind === 'edited')
    expect(edited.map((event) => [event.actor, event.data])).toEqual([['mock@example.com', { changes: { cost_per_kg: [null, '25.0000'] }, type_id: T.MISTLETOE }]])
  })

  it('refuses two $0 lines of one type with different type costs, and takes the same cost twice (#9301)', async () => {
    resetMockState()
    const gift = await freeDraft(2)
    const split = await refusal(
      confirmInvoice(gift.id, [
        { position: 2, offer_value_minor: 100, type_cost_per_kg: '25' },
        { position: 3, offer_value_minor: 100, type_cost_per_kg: '26' },
      ]),
    )
    expect([split.status, split.problem.positions]).toEqual([422, [2, 3]])
    const done = await confirmInvoice(gift.id, [
      { position: 2, offer_value_minor: 100, type_cost_per_kg: '25' },
      { position: 3, offer_value_minor: 100, type_cost_per_kg: '25.0' },
    ])
    expect(done.status).toBe('confirmed')
    expect((await getType(T.MISTLETOE)).cost_per_kg).toBe('25')
  })

  it('refuses two $0 lines that propose one new type with different type costs, and takes the same cost twice (#9301)', async () => {
    resetMockState()
    const proposing = (code: string) => ({
      description: 'Free sample',
      quantity: 1,
      unit_price: '0',
      proposed_item: { kind: 'filament', spool_type: { code, rgba: '#FFFFFFFF', label_weight_g: 1000, material_name: 'PLA' } },
    })
    const gift = await createInvoice({
      supplier_id: SUPPLIER.BAMBU,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '0',
      total: '0',
      lines: [proposing('NEWGIFT'), proposing('newgift')],
    })
    const split = await refusal(
      confirmInvoice(gift.id, [
        { position: 1, offer_value_minor: 100, type_cost_per_kg: '25' },
        { position: 2, offer_value_minor: 100, type_cost_per_kg: '26' },
      ]),
    )
    expect([split.status, split.problem.positions]).toEqual([422, [1, 2]])
    const done = await confirmInvoice(gift.id, [
      { position: 1, offer_value_minor: 100, type_cost_per_kg: '25' },
      { position: 2, offer_value_minor: 100, type_cost_per_kg: '25.0' },
    ])
    expect(done.status).toBe('confirmed')
    expect(done.lines[0]!.item_id).toBe(done.lines[1]!.item_id)
  })

  it('asks an amend for the values of a $0 line it adds, then prices the offer and the type from them (#9301)', async () => {
    resetMockState()
    const confirmed = await getInvoice(INVOICE.CONFIRMED_A)
    const body = {
      subtotal: confirmed.subtotal,
      tax: confirmed.tax,
      shipping: confirmed.shipping,
      total: confirmed.total,
      lines: [{ description: 'Free mistletoe', quantity: 1, unit_price: '0', item_id: T.MISTLETOE }],
    }
    const position = confirmed.lines.length + 1
    expect(zeroCostRefusal(await refusal(amendInvoice(INVOICE.CONFIRMED_A, body)))).toEqual({ positions: [position], typeCost: [position] })
    expect((await getInvoice(INVOICE.CONFIRMED_A)).lines).toHaveLength(confirmed.lines.length)
    const done = await amendInvoice(INVOICE.CONFIRMED_A, { ...body, zero_cost: [{ position, offer_value_minor: 1250, type_cost_per_kg: '20' }] })
    const points = await listItemPrices(T.MISTLETOE)
    expect(points.find((point) => point.invoice_line_id === done.lines[position - 1]!.id)?.price).toBe('12.5')
    expect((await getType(T.MISTLETOE)).cost_per_kg).toBe('20')
  })

  it('confirms a filament line: spools at the cost per kg, a price point, and the spool page shows both', async () => {
    resetMockState()
    const done = await confirmInvoice(INVOICE.DRAFT_A)
    expect(done.status).toBe('confirmed')
    const [orange, jade] = done.lines
    expect([spools(orange!).length, spools(jade!).length]).toEqual([2, 3])
    const spool = await getSpool(spools(jade!)[0]!)
    expect(spool.cost_per_kg).toBe('17.3081')
    expect(spool.invoice).toMatchObject({ invoice_id: INVOICE.DRAFT_A, number: 'US-452318', supplier_name: 'Bambu Lab', line_id: LINE.DRAFT_A2, line_position: 2, unit_cost: '17.3081' })
    expect(spool.type_suppliers.map((row) => [row.supplier_name, row.sku])).toEqual([['Bambu Lab', 'A00-W1']])
    expect((await inventoryApi.prices(PRODUCT.JADE))[0]).toMatchObject({ source: 'invoice', on_date: '2026-11-12', price: '17.3081' })
    expect(spools((await confirmInvoice(INVOICE.DRAFT_A)).lines[0]!)).toEqual(spools(orange!))
  })

  it('confirms a hardware line: a lot of the units received at the unit cost, and the offer by SKU', async () => {
    resetMockState()
    const made = await createInvoice({
      supplier_id: SUPPLIER.AMAZON,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '11.98',
      total: '11.98',
      lines: [{ description: 'Keychain hooks', sku: 'b0hook100', quantity: 2, unit_price: '5.99', item_id: INVENTORY.HOOK, pack_size: '50', received_units: '101' }],
    })
    expect(made.lines[0]).toMatchObject({ billed_units: '100', free_units: '1', unit_cost: '0.1186' })
    const done = await confirmInvoice(made.id)
    const line = done.lines[0]!
    expect(line.offer_id).toBe(INVENTORY.HOOK_OFFER)
    expect(line.made.map((one) => one.kind)).toEqual(['lot'])
    const lot = await inventoryApi.lot(line.made[0]!.id)
    expect(lot).toMatchObject({ item_id: INVENTORY.HOOK, invoice_line_id: line.id })
    expect(Number(lot.received_qty)).toBe(101)
    // The price of the offer's pack of 100: the line total (11.98) over the 100 units billed, times 100.
    expect((await inventoryApi.prices(INVENTORY.HOOK_OFFER)).find((price) => price.source === 'invoice')).toMatchObject({ price: '11.98' })
  })

  it('makes the item a line proposes when it confirms, and its spool type for a filament one', async () => {
    resetMockState()
    const done = await confirmInvoice(INVOICE.DRAFT_B)
    const proposed = done.lines[1]!
    expect(proposed.item_id).not.toBeNull()
    expect((await getSpool(spools(proposed)[0]!)).type_id).toBe(proposed.item_id)
    const hardware = await createInvoice({
      supplier_id: SUPPLIER.AMAZON,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '4',
      total: '4',
      lines: [{ description: 'Brass inserts', quantity: 1, unit_price: '4', proposed_item: { kind: 'hardware', name: 'M3 brass insert' } }],
    })
    const line = (await confirmInvoice(hardware.id)).lines[0]!
    expect((await inventoryApi.item(line.item_id!)).name).toBe('M3 brass insert')
    expect(line.offer_id).not.toBeNull()
  })

  it('adopts a lot on no invoice line and refuses one named twice, of another item, or more than received', async () => {
    resetMockState()
    const base = { supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '5.99', total: '5.99' }
    const line = { description: 'Hooks', quantity: 1, unit_price: '5.99', item_id: INVENTORY.HOOK }
    const twice = await createInvoice({ ...base, subtotal: '11.98', total: '11.98', lines: [{ ...line, quantity: 2, adopt_ids: [INVENTORY.HOOK_LOT, INVENTORY.HOOK_LOT] }] })
    expect((await refusal(confirmInvoice(twice.id))).detail).toBe(`line 1: it names ${INVENTORY.HOOK_LOT} twice`)
    const other = await createInvoice({ ...base, lines: [{ ...line, adopt_ids: [INVENTORY.NOZZLE_UNIT] }] })
    expect((await refusal(confirmInvoice(other.id))).detail).toBe(`line 1: it adopts ${INVENTORY.NOZZLE_UNIT}, which is stock of another item`)
    const many = await createInvoice({ ...base, lines: [{ ...line, adopt_ids: [INVENTORY.HOOK_LOT, spoolId(6)] }] })
    expect((await refusal(confirmInvoice(many.id))).detail).toBe('line 1: it adopts 2 rows but receives 1')
    const fewer = await createInvoice({ ...base, subtotal: '11.98', total: '11.98', lines: [{ ...line, quantity: 2, received_units: '1', adopt_ids: [INVENTORY.HOOK_LOT, spoolId(6)] }] })
    expect((await refusal(confirmInvoice(fewer.id))).detail).toBe('line 1: it adopts 2 rows but receives 1')
    const good = await createInvoice({ ...base, lines: [{ ...line, adopt_ids: [INVENTORY.HOOK_LOT] }] })
    const adopted = (await confirmInvoice(good.id)).lines[0]!
    expect(adopted.made).toEqual([{ kind: 'lot', id: INVENTORY.HOOK_LOT, spool_id: null }])
    expect((await inventoryApi.lot(INVENTORY.HOOK_LOT)).invoice_line_id).toBe(adopted.id)
  })

  it('refuses an expense line that adopts stock, and confirms one with no item', async () => {
    resetMockState()
    const base = { supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '3', total: '3' }
    const adopts = await createInvoice({ ...base, lines: [{ description: 'Glue', quantity: 1, unit_price: '3', kind: 'expense', adopt_ids: [INVENTORY.HOOK_LOT] }] })
    expect((await refusal(confirmInvoice(adopts.id))).detail).toBe('line 1: an expense line adopts no stock')
    const plain = await createInvoice({ ...base, lines: [{ description: 'Glue', quantity: 1, unit_price: '3', kind: 'expense' }] })
    expect((await confirmInvoice(plain.id)).lines[0]).toMatchObject({ kind: 'expense', made: [] })
  })

  describe('a personal line (#9290)', () => {
    /** A draft at a new supplier: a $60 hook line and a $40 personal line, tax 7, shipping 10. */
    async function withPersonal() {
      const supplier = await createSupplier({ name: 'Corner Shop' })
      return createInvoice({
        supplier_id: supplier.id,
        invoice_date: '2026-11-16',
        currency: 'USD',
        subtotal: '100',
        tax: '7',
        shipping: '10',
        total: '117',
        lines: [
          { description: 'Keychain hooks', quantity: 1, unit_price: '60', item_id: INVENTORY.HOOK },
          { description: 'Snacks', quantity: 1, unit_price: '40', kind: 'personal' },
        ],
      })
    }

    it('keeps its tax, takes no shipping, and the invoice still reconciles', async () => {
      resetMockState()
      const draft = await withPersonal()
      expect(draft.reconciles).toBe(true)
      expect(draft.lines.map((line) => [line.line_tax, line.line_total, line.allocated_cost])).toEqual([
        ['4.2000', '64.2000', '74.2000'],
        ['2.8000', '42.8000', '42.8000'],
      ])
    })

    it('names no item, adopts and owes nothing, makes nothing, takes no links and has no candidates', async () => {
      resetMockState()
      const base = { supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '3', total: '3' }
      const line = { description: 'Snacks', quantity: 1, unit_price: '3', kind: 'personal' as const }
      expect((await refusal(createInvoice({ ...base, lines: [{ ...line, item_id: INVENTORY.HOOK }] }))).status).toBe(422)
      expect((await refusal(createInvoice({ ...base, lines: [{ ...line, adopt_ids: [INVENTORY.HOOK_LOT] }] }))).status).toBe(422)
      expect((await refusal(createInvoice({ ...base, lines: [{ ...line, received_units: '0', owed_units: '1' }] }))).status).toBe(422)
      const draft = await createInvoice({ ...base, lines: [line] })
      expect((await getCandidates(draft.id))[0]).toEqual({ position: 1, items: [], adopt: [] })
      const done = await confirmInvoice(draft.id)
      expect(done.lines[0]).toMatchObject({ kind: 'personal', item_id: null, offer_id: null, made: [] })
      const linked = await refusal(putLineLinks(done.lines[0]!.id, [{ entity: 'printer:3', share: null }]))
      expect([linked.status, linked.problem.code]).toEqual([409, 'line_personal'])
    })

    it('is left out of spend, the spend by kind and the supplier stats', async () => {
      resetMockState()
      const done = await confirmInvoice((await withPersonal()).id)
      const metrics = await getPurchasingMetrics({ since: '2026-11-01', until: '2026-11-30' })
      expect(metrics.spend.find((row) => row.supplier_id === done.supplier_id)?.total).toBe('74.2000')
      expect(metrics.spend_by_kind.filter((row) => row.supplier_id === done.supplier_id).map((row) => [row.kind_id, row.total, row.lines])).toEqual([['hardware', '74.2000', 1]])
      expect((await getSupplierStats()).find((row) => row.supplier_id === done.supplier_id)?.spend).toBe('74.2000')
    })

    it('marks a confirmed expense line personal and back, and refuses a linked, a stock or a draft line', async () => {
      resetMockState()
      const base = { supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '63', total: '63' }
      const lines = [
        { description: 'Keychain hooks', quantity: 1, unit_price: '60', item_id: INVENTORY.HOOK },
        { description: 'Glue', quantity: 1, unit_price: '3', kind: 'expense' as const },
      ]
      const draft = await createInvoice({ ...base, lines })
      const notYet = await refusal(setInvoiceLineKind(draft.id, draft.lines[1]!.id, { kind: 'personal' }))
      expect([notYet.status, notYet.problem.code]).toEqual([409, 'invoice_not_confirmed'])
      const done = await confirmInvoice(draft.id)
      const [stock, glue] = [done.lines[0]!, done.lines[1]!]
      expect((await setInvoiceLineKind(done.id, glue.id, { kind: 'personal' })).lines[1]).toMatchObject({ kind: 'personal', allocated_cost: glue.allocated_cost })
      expect((await setInvoiceLineKind(done.id, glue.id, { kind: 'expense' })).lines[1]!.kind).toBe('expense')
      const made = await refusal(setInvoiceLineKind(done.id, stock.id, { kind: 'personal' }))
      expect([made.status, made.problem.code, made.problem.kind]).toEqual([409, 'line_made_stock', 'stock'])
      await putLineLinks(glue.id, [{ entity: 'printer:3', share: null }])
      const linked = await refusal(setInvoiceLineKind(done.id, glue.id, { kind: 'personal' }))
      expect([linked.status, linked.problem.code, linked.problem.links]).toEqual([409, 'line_linked', 1])
    })

    // #9291: an expense line made stock adopts stock received by hand, or receives its own.
    it('makes a confirmed expense line stock: it adopts a unit, or receives a lot, and refuses a stock line', async () => {
      resetMockState()
      const base = { supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '63', total: '63' }
      const lines = [
        { description: 'Spare nozzle', quantity: 1, unit_price: '60', kind: 'expense' as const },
        { description: 'Hooks', quantity: 1, unit_price: '3', kind: 'expense' as const },
      ]
      const done = await confirmInvoice((await createInvoice({ ...base, lines })).id)
      const [nozzle, hooks] = [done.lines[0]!, done.lines[1]!]
      const bare = await refusal(setInvoiceLineKind(done.id, nozzle.id, { kind: 'stock' }))
      expect(bare.status).toBe(422)
      const adopted = (await setInvoiceLineKind(done.id, nozzle.id, { kind: 'stock', item_id: INVENTORY.NOZZLE, adopt_ids: [INVENTORY.NOZZLE_UNIT] })).lines[0]!
      expect(adopted).toMatchObject({ kind: 'stock', item_id: INVENTORY.NOZZLE, adopt_ids: [INVENTORY.NOZZLE_UNIT], allocated_cost: nozzle.allocated_cost })
      expect(adopted.made.map((one) => one.id)).toEqual([INVENTORY.NOZZLE_UNIT])
      const again = await refusal(setInvoiceLineKind(done.id, nozzle.id, { kind: 'asset', item_id: INVENTORY.NOZZLE }))
      expect([again.status, again.problem.code, again.problem.kind]).toEqual([409, 'line_not_expense', 'stock'])
      const asset = (await setInvoiceLineKind(done.id, hooks.id, { kind: 'asset', item_id: INVENTORY.HOOK, received_at: '2026-11-20' })).lines[1]!
      expect(asset).toMatchObject({ kind: 'asset', item_id: INVENTORY.HOOK, received_at: '2026-11-20' })
      expect(asset.made.map((one) => one.kind)).toEqual(['lot'])
    })
  })

  it('offers each saved line its candidates: the item by SKU and the stock it may adopt', async () => {
    resetMockState()
    const made = await createInvoice({ supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '5.99', total: '5.99', lines: [{ description: 'Hooks', sku: 'B0HOOK100', quantity: 1, unit_price: '5.99' }] })
    const [first] = await getCandidates(made.id)
    expect(first!.items[0]).toEqual({ item_id: INVENTORY.HOOK, offer_id: INVENTORY.HOOK_OFFER, by: 'sku' })
    expect(first!.adopt.map((row) => row.lot_id)).toContain(INVENTORY.HOOK_LOT)
  })

  it('amends a confirmed invoice: a new line, "Keep confirmed lines" keeps the old costs', async () => {
    resetMockState()
    const before = await getInvoice(INVOICE.CONFIRMED_A)
    const sum = before.lines.map((line) => Number(line.allocated_cost)).reduce((a, b) => a + b, 0)
    const amended = await amendInvoice(INVOICE.CONFIRMED_A, {
      subtotal: String(Number(before.subtotal) + 5.99),
      tax: before.tax,
      shipping: before.shipping,
      total: (sum + 5.99).toFixed(4),
      lines: [{ description: 'Hooks', quantity: 1, unit_price: '5.99', item_id: INVENTORY.HOOK }],
      respread: false,
    })
    expect(amended.lines.length).toBe(before.lines.length + 1)
    expect(amended.lines.slice(0, -1).map((line) => line.allocated_cost)).toEqual(before.lines.map((line) => line.allocated_cost))
    expect(amended.changed).toEqual([])
    expect(amended.allocations.at(-1)).toMatchObject({ old: null, new: '5.9900' })
    expect(amended.lines.at(-1)!.made[0]!.kind).toBe('lot')
    expect((await refusal(amendInvoice(INVOICE.DRAFT_A, { subtotal: '1', lines: [], respread: false }))).status).toBe(409)
  })

  it('puts the new shipping on the new business lines only, and refuses it when every new line is personal (#11208)', async () => {
    resetMockState()
    const before = await getInvoice(INVOICE.CONFIRMED_A)
    const sum = before.lines.map((line) => Number(line.allocated_cost)).reduce((a, b) => a + b, 0)
    const body = (lines: NonNullable<Parameters<typeof amendInvoice>[1]['lines']>, added: number) => ({
      subtotal: (Number(before.subtotal) + added).toFixed(4),
      tax: before.tax,
      shipping: (Number(before.shipping) + 5).toFixed(4),
      total: (sum + added + 5).toFixed(4),
      lines,
      respread: false,
    })
    const gift = { description: 'Gift wrap', quantity: 1, unit_price: '2', kind: 'personal' as const }
    const failed = await refusal(amendInvoice(INVOICE.CONFIRMED_A, body([gift], 2)))
    expect(failed.status).toBe(409)
    expect(failed.problem).toMatchObject({ code: 'invoice_personal_shipping', shipping: '5.0000' })
    const amended = await amendInvoice(INVOICE.CONFIRMED_A, body([gift, { description: 'Hooks', quantity: 1, unit_price: '4', item_id: INVENTORY.HOOK }], 6))
    expect(amended.lines.slice(-2).map((line) => line.allocated_cost)).toEqual(['2.0000', '9.0000'])
  })

  it("puts all the new shipping on the new lines when the total grows by less, within the tolerance, as Go's spreadNew", async () => {
    resetMockState()
    const before = await getInvoice(INVOICE.CONFIRMED_A)
    const sum = before.lines.map((line) => Number(line.allocated_cost)).reduce((a, b) => a + b, 0)
    const amended = await amendInvoice(INVOICE.CONFIRMED_A, {
      subtotal: (Number(before.subtotal) + 4).toFixed(4),
      tax: before.tax,
      shipping: (Number(before.shipping) + 5).toFixed(4),
      total: (sum + 4 + 4.97).toFixed(4),
      lines: [{ description: 'Hooks', quantity: 1, unit_price: '4', item_id: INVENTORY.HOOK }],
      respread: false,
    })
    expect(amended.lines.at(-1)!.allocated_cost).toBe('9.0000')
  })

  it("keeps the tax a new line states, as Go's spreadNew, and leaves the confirmed lines' basis (#11220)", async () => {
    resetMockState()
    const before = await getInvoice(INVOICE.CONFIRMED_A)
    const sum = before.lines.map((line) => Number(line.allocated_cost)).reduce((a, b) => a + b, 0)
    const body = (lines: NonNullable<Parameters<typeof amendInvoice>[1]['lines']>) => ({
      subtotal: (Number(before.subtotal) + 8).toFixed(4),
      tax: (Number(before.tax) + 0.4).toFixed(4),
      shipping: before.shipping,
      total: (sum + 8.4).toFixed(4),
      lines,
      respread: false,
    })
    const hooks = { description: 'Hooks', quantity: 1, unit_price: '4', item_id: INVENTORY.HOOK }
    const mixed = await refusal(amendInvoice(INVOICE.CONFIRMED_A, body([{ ...hooks, line_tax: '0.1' }, hooks])))
    expect(mixed.status).toBe(422)
    expect(mixed.problem).toMatchObject({ code: 'mixed_line_tax' })
    expect(mixed.detail).toBe("every line gives a line_tax, or none does and the invoice's tax is spread")
    const amended = await amendInvoice(INVOICE.CONFIRMED_A, body([{ ...hooks, line_tax: '0.1' }, { ...hooks, line_tax: '0.3' }]))
    expect(amended.lines.slice(-2).map((line) => [line.line_tax, line.tax_basis, line.allocated_cost])).toEqual([
      ['0.1000', 'line', '4.1000'],
      ['0.3000', 'line', '4.3000'],
    ])
    expect(amended.lines.slice(0, -2).map((line) => line.tax_basis)).toEqual(before.lines.map((line) => line.tax_basis))
  })

  it('amends with "Re-spread over all lines": the confirmed spools take their new cost, listed as changed', async () => {
    resetMockState()
    const before = await getInvoice(INVOICE.CONFIRMED_A)
    const amended = await amendInvoice(INVOICE.CONFIRMED_A, { subtotal: before.subtotal, tax: before.tax, shipping: '5', total: (Number(before.total) + 5).toFixed(4), lines: [], respread: true })
    expect(amended.changed.length).toBeGreaterThan(0)
    expect(amended.changed.every((change) => change.kind === 'spool' && change.new_unit_cost !== change.old_unit_cost)).toBe(true)
    // A spool's change is its cost per kg in major units, as Go's `recostLine` answers it.
    for (const change of amended.changed) expect((await getSpool(change.id)).cost_per_kg).toBe(change.new_unit_cost)
  })

  it('keeps a manual price point deletable and an invoice one not', async () => {
    resetMockState()
    const made = await inventoryApi.addPrice(PRODUCT.JADE, { price: '16.49' })
    expect(made.source).toBe('manual')
    expect(made.price_per_kg).toBe('16.49')
    await deletePrice(made.id)
    const fromInvoice = (await inventoryApi.prices(PRODUCT.JADE)).find((price) => price.source === 'invoice')
    expect(fromInvoice).toBeDefined()
    expect((await refusal(deletePrice(fromInvoice!.id))).status).toBe(409)
  })

  it("reads the price sheet of every offer, an item's price history and the stats", async () => {
    resetMockState()
    const sheet = await getPriceSheet(SUPPLIER.BAMBU)
    const jade = sheet.find((row) => row.offer.id === PRODUCT.JADE)!
    expect(jade.change_pct).toBe('8.2')
    expect((await getPriceSheet(SUPPLIER.AMAZON)).map((row) => row.offer.id)).toContain(INVENTORY.HOOK_OFFER)
    expect((await listItemPrices(T.TPU_RED)).map((price) => [price.supplier_name, price.price_per_kg])).toEqual([
      ['Amazon', '32.46'],
      ['Amazon', '28.99'],
    ])
    expect((await listItemPrices(INVENTORY.HOOK)).map((price) => [price.sku, price.price, price.price_per_unit])).toEqual([['B0HOOK100', '5.99', '0.0599']])
    expect((await getSupplierStats()).map((row) => [row.supplier_name, row.spool_count, row.spend, row.received])).toEqual([
      ['Bambu Lab', 2, '34.6100', [{ kind_id: 'filament', qty: '2' }]],
      ['Amazon', 1, '21.2200', [{ kind_id: 'filament', qty: '1' }]],
    ])
  })

  it('reads the purchasing metrics of every item, with the spend by kind', async () => {
    resetMockState()
    const metrics = await getPurchasingMetrics({ since: '2026-01-01', until: '2026-12-31' })
    expect(metrics.prices.some((series) => series.item_id === INVENTORY.HOOK && series.type_id === null)).toBe(true)
    expect(metrics.spend_by_kind.every((row) => row.kind_id === 'filament')).toBe(true)
  })

  it('refuses a duplicate supplier name and clears the purchased items', async () => {
    resetMockState()
    expect((await refusal(createSupplier({ name: 'amazon' }))).status).toBe(409)
    expect((await refusal(createSupplier({ name: 'Shop', website: 'javascript:alert(1)' }))).status).toBe(422)
    await patchShopping(ITEM.PINK, { status: 'purchased' })
    expect(await clearShopping({ purchasedOnly: true })).toEqual({ removed: 2 })
  })

  it('adds an item of any kind to the shopping list, filling its text from the item', async () => {
    resetMockState()
    const row = await addShopping({ item_id: INVENTORY.NOZZLE, quantity_packs: 2 })
    expect(row).toMatchObject({ item_id: INVENTORY.NOZZLE, text: 'Hardened steel nozzle 0.4', brand: 'Bambu Lab', kind_id: 'nozzle', quantity_packs: 2 })
    expect((await refusal(addShopping({ quantity_packs: 1 }))).status).toBe(422)
  })

  it("keeps a line's links, and lists the lines an entity is on", async () => {
    resetMockState()
    const links = await putLineLinks(LINE.CONFIRMED_A1, [{ entity: 'printer:7', share: null }])
    expect(links.map((link) => link.entity)).toEqual(['printer:7'])
    expect((await entityInvoiceLines('printer:7')).map((line) => line.line_id)).toEqual([LINE.CONFIRMED_A1])
    expect((await refusal(putLineLinks(LINE.CONFIRMED_A1, [{ entity: 'nope', share: null }]))).status).toBe(422)
  })

  it('takes a PDF file and refuses a text one', async () => {
    resetMockState()
    // A text body, as `printAttachments.ts`: jsdom's `FormData` does not go through Node's fetch.
    const send = (name: string, type: string) =>
      fetch(`/api/v1/inventory/invoices/${INVOICE.DRAFT_B}/file`, {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
        body: `--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n%PDF-1.4\r\n--x--\r\n`,
      })
    expect((await send('a.txt', 'text/plain')).status).toBe(422)
    const done = await send('receipt.pdf', 'application/pdf')
    expect(await done.json()).toMatchObject({ name: 'receipt.pdf', media_type: 'application/pdf', size: 8 })
    expect((await getInvoice(INVOICE.DRAFT_B)).file?.name).toBe('receipt.pdf')
    expect(invoiceFileUrl(INVOICE.DRAFT_B)).toBe(`/api/v1/inventory/invoices/${INVOICE.DRAFT_B}/file`)
  })

  describe('a filament line that adopts existing spools (Decision 11)', () => {
    const header = { supplier_id: SUPPLIER.BAMBU, invoice_date: '2026-11-16', currency: 'USD', subtotal: '30', total: '30' }
    const draft = (adopt: string[], quantity = 2, item_id: string = T.JADE) => createInvoice({ ...header, lines: [{ description: 'Jade', quantity, unit_price: String(30 / quantity), item_id, adopt_ids: adopt }] })

    it('adopts a needs-type spool and makes only the rest as new spools', async () => {
      resetMockState()
      const typeless = spoolId(6)
      const line = (await confirmInvoice((await draft([typeless])).id)).lines[0]!
      expect(spools(line)).toHaveLength(2)
      expect(spools(line)[0]).toBe(typeless)
      const filled = await getSpool(typeless)
      expect(filled).toMatchObject({ type_id: T.JADE, cost_per_kg: '15.0000' })
      expect(filled.invoice).toMatchObject({ line_id: line.id, unit_cost: '15.0000' })
      expect((await listSpools({ includeArchived: true })).length).toBe(13)
    })

    it('adopts a costed spool with no invoice line and replaces its cost, with one edited event (#6700)', async () => {
      resetMockState()
      const costed = await createSpool({ type_id: T.JADE, cost_per_kg: '10', weight_locked: false })
      const line = (await confirmInvoice((await draft([costed.id])).id)).lines[0]!
      expect(spools(line)[0]).toBe(costed.id)
      expect(await getSpool(costed.id)).toMatchObject({ cost_per_kg: '15.0000' })
      const edited = (await listSpoolEvents(costed.id)).filter((event) => event.kind === 'edited')
      expect(edited.map((event) => event.data)).toEqual([{ changes: { cost_per_kg: ['10', '15.0000'] } }])
    })

    it('adopts an archived spool with the line cost only: it stays archived and keeps its type (#6707)', async () => {
      resetMockState()
      const spent = spoolId(19)
      const before = await getSpool(spent)
      const [filled, made] = spools((await confirmInvoice((await draft([spent], 2, T.INLAND_BLACK)).id)).lines[0]!)
      expect(filled).toBe(spent)
      const after = await getSpool(spent)
      expect([after.archived_at, after.type_id]).toEqual([before.archived_at, before.type_id])
      expect(after.cost_per_kg).toBe((await getSpool(made!)).cost_per_kg)
    })

    it('refuses an invoiced or other-type spool and a duplicate, naming the line', async () => {
      resetMockState()
      const cases: [string[], string][] = [
        [[spoolId(1)], 'which an invoice line has'],
        [[spoolId(9)], 'which is stock of another item'],
        [[spoolId(6), spoolId(6)], 'twice'],
      ]
      for (const [ids, text] of cases) {
        const made = await draft(ids)
        const error = await refusal(confirmInvoice(made.id))
        expect(error.status).toBe(409)
        expect(error.detail).toContain('line 1: ')
        expect(error.detail).toContain(text)
        expect((await getInvoice(made.id)).status).toBe('draft')
      }
      expect((await getSpool(spoolId(6))).type_id).toBeNull()
    })

    it("prices an adopted spool from the type's label weight when its own is 0", async () => {
      resetMockState()
      const spool = await createSpool({ material_id: M.PLA, label_weight_g: 0, weight_locked: false })
      const line = (await confirmInvoice((await draft([spool.id], 1, T.JADE)).id)).lines[0]!
      expect(spools(line)[0]).toBe(spool.id)
      expect((await getSpool(spool.id)).cost_per_kg).toBe('30.0000')
    })
  })

  it("refuses a line whose offer is of another item or not this supplier's, writing nothing", async () => {
    resetMockState()
    const before = (await listSpools({ includeArchived: true })).length
    const base = { supplier_id: SUPPLIER.BAMBU, invoice_date: '2026-11-16', currency: 'USD', subtotal: '10', total: '10' }
    const named = await createInvoice({ ...base, lines: [{ description: 'x', quantity: 1, unit_price: '10', item_id: T.PINK, offer_id: PRODUCT.JADE }] })
    expect((await refusal(confirmInvoice(named.id))).detail).toBe('line 1: its offer is of another item')
    const other = await createInvoice({ ...base, lines: [{ description: 'x', quantity: 1, unit_price: '10', item_id: T.INLAND_BLACK, offer_id: PRODUCT.INLAND }] })
    expect((await refusal(confirmInvoice(other.id))).detail).toBe("line 1: its offer is archived or not this supplier's")
    expect((await listSpools({ includeArchived: true })).length).toBe(before)
  })

  it('refuses an invoice for an archived supplier, and confirming one that became archived', async () => {
    resetMockState()
    const base = { invoice_date: '2026-11-16', currency: 'USD', subtotal: '10', total: '10', lines: [{ description: 'x', quantity: 1, unit_price: '10', item_id: T.JADE }] }
    const open = await createInvoice({ ...base, supplier_id: SUPPLIER.AMAZON })
    await patchSupplier(SUPPLIER.AMAZON, { archived: true })
    expect((await refusal(createInvoice({ ...base, supplier_id: SUPPLIER.AMAZON }))).status).toBe(422)
    const confirmed = await refusal(confirmInvoice(open.id))
    expect([confirmed.status, confirmed.problem]).toEqual([409, expect.objectContaining({ code: 'invoice_supplier_archived' })])
  })

  it('writes nothing when a later line is refused', async () => {
    resetMockState()
    const before = (await listSpools({ includeArchived: true })).length
    const made = await createInvoice({
      supplier_id: SUPPLIER.MICRO,
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '30',
      total: '30',
      lines: [
        { description: 'Good', quantity: 2, unit_price: '10', item_id: T.JADE },
        // No material: the proposed type is invalid.
        { description: 'Bad', quantity: 1, unit_price: '10', proposed_item: { kind: 'filament', spool_type: { code: 'NEW-1', rgba: '#FFFFFFFF', label_weight_g: 1000 } } },
      ],
    })
    const error = await refusal(confirmInvoice(made.id))
    expect(error.status).toBe(409)
    expect(error.detail).toContain('line 2: its proposed spool type is invalid')
    expect((await listSpools({ includeArchived: true })).length).toBe(before)
    const after = await getInvoice(made.id)
    expect([after.status, after.lines[0]!.made, after.lines[0]!.offer_id]).toEqual(['draft', [], null])
  })
})

describe('a draft changing supplier', () => {
  it('moves, drops the offers, and is refused as the backend refuses', async () => {
    resetMockState()
    const moved = await patchInvoice(INVOICE.DRAFT_A, { supplier_id: SUPPLIER.AMAZON })
    expect(moved.supplier_id).toBe(SUPPLIER.AMAZON)
    expect(moved.lines.map((line) => line.offer_id)).toEqual([null, null])
    expect((await refusal(patchInvoice(INVOICE.CONFIRMED_A, { supplier_id: SUPPLIER.AMAZON }))).status).toBe(409)
    expect((await refusal(patchInvoice(INVOICE.DRAFT_B, { supplier_id: '00000000-0000-4000-8000-000000000999' }))).status).toBe(422)
    const taken = await createInvoice({ supplier_id: SUPPLIER.BAMBU, number: 'US-452318', invoice_date: '2026-11-01', currency: 'USD', subtotal: '1', total: '1' })
    const clash = await refusal(patchInvoice(INVOICE.DRAFT_A, { supplier_id: SUPPLIER.BAMBU }))
    expect([clash.status, invoiceConflictId(clash)]).toEqual([409, taken.id])
  })

  it('counts the lines of each invoice', async () => {
    resetMockState()
    const counts = new Map((await listInvoices()).map((row) => [row.id, row.line_count]))
    expect([counts.get(INVOICE.DRAFT_A), counts.get(INVOICE.CONFIRMED_A)]).toEqual([2, 2])
  })
})

describe('typeSuppliersOf (#9542)', () => {
  it("takes Go's newest point (date, then written at, then id, all descending) and rounds per kg half to even", () => {
    resetMockState()
    typeSuppliersOf(T.JADE)
    const offer = newOffer({ supplier_id: SUPPLIER.MICRO, item_id: T.JADE, type_id: T.JADE, sku: 'TIE-1', pack_size: '2', pack_uom: 'each' })
    const point = (id: string, price: string, on_date: string, created_at: string): (typeof inventoryMock.prices)[number] => ({ id, offer_id: offer.id, price, currency: 'USD', on_date, source: 'manual', invoice_line_id: null, created_at })
    // Pushed in this order, so the last one pushed is neither the newest date nor the newest id.
    inventoryMock.prices.push(
      point('95420000-0000-4000-8000-0000000000c1', '21.4001', '2026-11-20', '2026-11-20T12:00:00Z'),
      point('95420000-0000-4000-8000-0000000000c0', '50', '2026-11-20', '2026-11-20T12:00:00Z'),
      point('95420000-0000-4000-8000-0000000000b0', '99', '2026-11-20', '2026-11-20T10:00:00Z'),
      point('95420000-0000-4000-8000-0000000000ff', '7', '2026-11-01', '2026-11-30T00:00:00Z'),
    )
    const row = typeSuppliersOf(T.JADE).find((one) => one.sku === 'TIE-1')
    // 21.4001 for two 1 kg spools is 10.70005 per kg: half to even gives 10.7, half up 10.7001.
    expect(row).toMatchObject({ newest_price: '21.4001', price_per_kg: '10.7', currency: 'USD' })
  })
})

describe('uploadInvoiceFile', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('posts the browser file as a FormData `file` part and sets no Content-Type', async () => {
    const fetchStub = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ name: 'a.pdf', media_type: 'application/pdf', size: 3 }), { status: 200 })))
    vi.stubGlobal('fetch', fetchStub)
    const file = new File(['abc'], 'a.pdf', { type: 'application/pdf' })
    await uploadInvoiceFile(INVOICE.DRAFT_B, file)
    const [url, init] = fetchStub.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe(`/api/v1/inventory/invoices/${INVOICE.DRAFT_B}/file`)
    expect(init.method).toBe('POST')
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.body as FormData).get('file')).toBe(file)
    expect(new Headers(init.headers).has('Content-Type')).toBe(false)
  })
})
