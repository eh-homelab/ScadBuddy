package invoiceparse

import (
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
)

// bambuLab reads the invoice PDF of Bambu Lab's web store. Its item table has the columns
// Items, Qty, Price(excl.tax), Product discount, Tax (jurisdictions), Tax amount and Items
// SubTotal; each item is a block of lines, and its amounts are on one row of the block.
// The summary below the table is a label and an amount per row. It tells a tax
// jurisdiction's cells apart by their column and pattern, not by name (Ruling T3-4).
type bambuLab struct{}

const (
	bambuLabParser   = "bambulab"
	bambuLabSupplier = "Bambu Lab"
)

var (
	bambuStoreRe    = regexp.MustCompile(`\b([a-z]{2})\.store\.bambulab\.com\b`)
	invoiceNumberRe = regexp.MustCompile(`Invoice Number:\s*(\S+)`)
	invoiceDateRe   = regexp.MustCompile(`Invoice Date:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})\b`)
	// tableHeaderRe is the column header's row that names Items and Qty. A page break
	// prints it again, at another indent.
	tableHeaderRe = regexp.MustCompile(`^\s*Items\s+(Qty)\b`)
	// chunkRe is a run of text with no two spaces in a row: one cell of a laid-out row.
	chunkRe = regexp.MustCompile(`\S+(?: \S+)*`)
	tokenRe = regexp.MustCompile(`\S+`)
	countRe = regexp.MustCompile(`^[0-9]+$`)
	// taxCellRe is a tax jurisdiction's cell in the summary: a name in capitals and its
	// rate, such as "STATE(6%)".
	taxCellRe = regexp.MustCompile(`^[A-Z][A-Z0-9 .,'&/-]*\([0-9.]+%\)$`)
	// thanksRe is the closing text that shares the summary's last rows.
	thanksRe     = regexp.MustCompile(`^Thank you\b`)
	colourCodeRe = regexp.MustCompile(`\(([0-9]{5})\)`)
)

// storeCurrencies maps a store's host prefix (us in us.store.bambulab.com) to its currency.
var storeCurrencies = map[string]string{"us": "USD"}

// currencyPlaces is each currency's decimal places.
var currencyPlaces = map[string]int{"USD": 2}

// The summary rows the parser reads. readSummary refuses any other row that holds an
// amount, unless it is a tax jurisdiction's (Ruling T3-2).
const (
	rowSubtotal     = "Items Subtotal"
	rowShipping     = "Shipping"
	rowGrandTotal   = "Grand total"
	rowTotalExclTax = "Total exclude tax"
	rowTax          = "Tax"
	rowNetPayment   = "Net payment"
)

var summaryRows = []string{rowSubtotal, rowShipping, rowGrandTotal, rowTotalExclTax, rowTax, rowNetPayment}

func (bambuLab) Reads(pages []string) bool {
	text := strings.Join(pages, "\n")
	return strings.Contains(text, "store.bambulab.com") && strings.Contains(text, "Invoice Number:")
}

// item is one block of the item table: its left-column text and its amounts row.
type item struct {
	pieces                         []string
	quantity                       int
	price, discount, tax, subtotal *big.Rat
	hasAmounts                     bool
}

func (bambuLab) Parse(pages []string) (Parsed, error) {
	text := strings.ReplaceAll(strings.Join(pages, "\n"), "\r\n", "\n")
	header, places, err := readBambuHeader(text)
	if err != nil {
		return Parsed{}, err
	}
	rows := strings.Split(text, "\n")

	summaryAt := -1
	for i, row := range rows {
		if cells, _, last := summaryCells(row); last && knownRow(cells) == rowSubtotal {
			summaryAt = i
			break
		}
	}
	if summaryAt < 0 {
		return Parsed{}, unsupported("the invoice has no %q row", rowSubtotal)
	}
	sums, err := readSummary(rows[summaryAt:], places)
	if err != nil {
		return Parsed{}, err
	}
	items, err := readItems(rows[:summaryAt])
	if err != nil {
		return Parsed{}, err
	}

	lines := make([]Line, 0, len(items))
	for i, it := range items {
		line, err := it.line(i+1, places)
		if err != nil {
			return Parsed{}, err
		}
		lines = append(lines, line)
	}
	if err := checkBambuSums(&header, items, sums, places); err != nil {
		return Parsed{}, err
	}
	return Parsed{Parser: bambuLabParser, SupplierName: bambuLabSupplier, Header: header, Lines: lines}, nil
}

func readBambuHeader(text string) (Header, int, error) {
	var h Header
	store := bambuStoreRe.FindStringSubmatch(text)
	if store == nil {
		return h, 0, unsupported("the invoice names no Bambu Lab store")
	}
	currency, ok := storeCurrencies[store[1]]
	if !ok {
		return h, 0, unsupported("the store %s.store.bambulab.com has no known currency", store[1])
	}
	number := invoiceNumberRe.FindStringSubmatch(text)
	if number == nil {
		return h, 0, unsupported("the invoice has no invoice number")
	}
	date := invoiceDateRe.FindStringSubmatch(text)
	if date == nil {
		return h, 0, unsupported("the invoice has no invoice date")
	}
	h.Number, h.InvoiceDate, h.Currency = number[1], date[1], currency
	return h, currencyPlaces[currency], nil
}

// summaryCells is a row's text cells, each without a trailing amount, the row's amounts,
// and whether its last token is an amount.
func summaryCells(row string) (cells []string, amounts []*big.Rat, endsInAmount bool) {
	tokens := strings.Fields(row)
	for _, tok := range tokens {
		if v, ok := amount(tok); ok {
			amounts = append(amounts, v)
		}
	}
	endsInAmount = len(tokens) > 0 && isAmount(tokens[len(tokens)-1])
	for _, cell := range chunkRe.FindAllString(row, -1) {
		if at := strings.LastIndex(cell, " "); at >= 0 && isAmount(cell[at+1:]) {
			cell = cell[:at]
		}
		if !isAmount(cell) {
			cells = append(cells, cell)
		}
	}
	return cells, amounts, endsInAmount
}

// knownRow is the first known summary row that a cell names, or "".
func knownRow(cells []string) string {
	for _, cell := range cells {
		for _, name := range summaryRows {
			if strings.EqualFold(cell, name) {
				return name
			}
		}
	}
	return ""
}

// readSummary reads the rows from Items Subtotal on. A row that holds an amount must name
// one known row, or none, and its other cells must be tax jurisdictions or the closing
// thanks. Any other row, a negative amount, a known row that does not end in its amount,
// a missing or repeated row and a Net payment that is not the Grand total are unsupported
// (Ruling T3-2).
func readSummary(rows []string, places int) (map[string]*big.Rat, error) {
	sums := map[string]*big.Rat{}
	for _, row := range rows {
		cells, amounts, endsInAmount := summaryCells(row)
		if len(amounts) == 0 {
			continue
		}
		text := strings.Join(strings.Fields(row), " ")
		known := ""
		for _, cell := range cells {
			name := knownRow([]string{cell})
			switch {
			case name != "" && known == "":
				known = name
			case name == "" && (taxCellRe.MatchString(cell) || thanksRe.MatchString(cell)):
			default:
				return nil, unsupported("the invoice has the summary row %q, which this parser does not read", text)
			}
		}
		for _, v := range amounts {
			if v.Sign() < 0 {
				return nil, unsupported("the summary row %q has a negative amount", text)
			}
		}
		if known == "" {
			continue
		}
		if !endsInAmount {
			return nil, unsupported("the summary row %q does not end in its amount", text)
		}
		if _, seen := sums[known]; seen {
			return nil, unsupported("the invoice has more than one %q row", known)
		}
		sums[known] = amounts[len(amounts)-1]
	}
	for _, name := range summaryRows {
		if _, ok := sums[name]; !ok {
			return nil, unsupported("the invoice has no %q row", name)
		}
	}
	if sums[rowNetPayment].Cmp(sums[rowGrandTotal]) != 0 {
		return nil, unsupported("the net payment %s is not the grand total %s",
			sums[rowNetPayment].FloatString(places), sums[rowGrandTotal].FloatString(places))
	}
	return sums, nil
}

// readItems reads the item table's blocks. A blank row or a repeated column header ends a
// block. A block with no amounts row (a label such as "Gift" set apart, or an item cut by a
// page break) is carried into the next one.
func readItems(rows []string) ([]item, error) {
	qtyCol := -1
	var items []item
	var cur item
	end := func() {
		if cur.hasAmounts {
			items = append(items, cur)
			cur = item{}
		}
	}
	for _, row := range rows {
		if m := tableHeaderRe.FindStringSubmatchIndex(row); m != nil {
			end()
			qtyCol = m[2]
			continue
		}
		if qtyCol < 0 {
			continue
		}
		if strings.TrimSpace(row) == "" {
			end()
			continue
		}
		left, amounts, err := amountsRow(row)
		if err != nil {
			return nil, err
		}
		if amounts != nil {
			if cur.hasAmounts {
				return nil, unsupported("an item block has two amount rows: %q", strings.TrimSpace(row))
			}
			cur.hasAmounts = true
			cur.quantity = amounts.quantity
			cur.price, cur.discount, cur.tax, cur.subtotal = amounts.price, amounts.discount, amounts.tax, amounts.subtotal
			if left != "" {
				cur.pieces = append(cur.pieces, left)
			}
			continue
		}
		var cells []string
		for _, loc := range chunkRe.FindAllStringIndex(row, -1) {
			if loc[0] < qtyCol {
				cells = append(cells, row[loc[0]:loc[1]])
			}
		}
		if len(cells) > 0 {
			cur.pieces = append(cur.pieces, strings.Join(cells, " "))
		}
	}
	end()
	if len(cur.pieces) > 0 {
		return nil, unsupported("the item text %q has no amounts", strings.Join(cur.pieces, " "))
	}
	if len(items) == 0 {
		return nil, unsupported("the invoice has no item lines")
	}
	return items, nil
}

type rowAmounts struct {
	quantity                       int
	price, discount, tax, subtotal *big.Rat
}

// amountsRow reads an item's amounts row: a count, then the price, the discount when one
// is printed, the tax cells, the tax amount and the subtotal. left is the item text before
// the count. A row with no count before its first amount is not an amounts row.
func amountsRow(row string) (left string, a *rowAmounts, err error) {
	locs := tokenRe.FindAllStringIndex(row, -1)
	first := -1
	for i, loc := range locs {
		if isAmount(row[loc[0]:loc[1]]) {
			first = i
			break
		}
	}
	if first < 1 || !countRe.MatchString(row[locs[first-1][0]:locs[first-1][1]]) {
		return "", nil, nil
	}
	var values []*big.Rat
	for _, loc := range locs[first:] {
		if v, ok := amount(row[loc[0]:loc[1]]); ok {
			if v.Sign() < 0 {
				return "", nil, unsupported("an item row has a negative amount: %q", strings.TrimSpace(row))
			}
			values = append(values, v)
		}
	}
	a = &rowAmounts{}
	switch len(values) {
	case 3:
		a.price, a.discount, a.tax, a.subtotal = values[0], new(big.Rat), values[1], values[2]
	case 4:
		a.price, a.discount, a.tax, a.subtotal = values[0], values[1], values[2], values[3]
	default:
		return "", nil, unsupported("an item row has %d amounts: %q", len(values), strings.TrimSpace(row))
	}
	qty := row[locs[first-1][0]:locs[first-1][1]]
	a.quantity, err = strconv.Atoi(qty)
	if err != nil || a.quantity < 1 {
		return "", nil, unsupported("an item row has the quantity %q", qty)
	}
	return strings.TrimSpace(row[:locs[first-1][0]]), a, nil
}

// line reads the block's text: an optional "Gift" label, the product name, "SKU:" and the
// SKU (which can wrap after a "-"), then "Variant:" and the variant text.
func (it item) line(position, places int) (Line, error) {
	pieces := it.pieces
	giftLabel := len(pieces) > 0 && pieces[0] == "Gift"
	if giftLabel {
		pieces = pieces[1:]
	}
	var name []string
	i := 0
	for ; i < len(pieces) && !strings.HasPrefix(pieces[i], "SKU:"); i++ {
		name = append(name, pieces[i])
	}
	if i == len(pieces) {
		return Line{}, unsupported("item %d has no SKU: %q", position, strings.Join(it.pieces, " "))
	}
	sku := strings.TrimSpace(strings.TrimPrefix(pieces[i], "SKU:"))
	i++
	for ; i < len(pieces) && (sku == "" || strings.HasSuffix(sku, "-")); i++ {
		if strings.Contains(pieces[i], " ") || strings.HasPrefix(pieces[i], "Variant:") {
			break
		}
		sku += pieces[i]
	}
	if sku == "" || strings.Contains(sku, " ") {
		return Line{}, unsupported("item %d has no readable SKU", position)
	}
	var variant []string
	for ; i < len(pieces); i++ {
		if strings.HasPrefix(pieces[i], "SKU:") {
			return Line{}, unsupported("item %d has two SKUs: %q", position, strings.Join(it.pieces, " "))
		}
		variant = append(variant, strings.TrimSpace(strings.TrimPrefix(pieces[i], "Variant:")))
	}
	desc := strings.Join(name, " ")
	if v := strings.Join(variant, " "); v != "" {
		if desc != "" {
			desc += " / "
		}
		desc += v
	}

	line := Line{
		Position:     position,
		SKU:          sku,
		Description:  desc,
		Quantity:     it.quantity,
		ListPrice:    it.price.FloatString(places),
		Discount:     it.discount.FloatString(places),
		LineSubtotal: it.subtotal.FloatString(places),
		LineTax:      it.tax.FloatString(places),
		Gift:         giftLabel || (it.subtotal.Sign() == 0 && it.price.Sign() > 0),
	}
	if _, _, filament := VariantID(sku); filament {
		if m := colourCodeRe.FindStringSubmatch(strings.Join(variant, " ")); m != nil {
			code := m[1]
			line.ColourCode = &code
		}
	}
	return line, nil
}

// checkBambuSums checks each line and the totals, in order, and fills the header's
// amounts. Tax on shipping is Tax less the lines' taxes (Ruling T3-1).
func checkBambuSums(h *Header, items []item, sums map[string]*big.Rat, places int) error {
	subtotals := make([]*big.Rat, len(items))
	lineTax := new(big.Rat)
	for i, it := range items {
		want := new(big.Rat).Mul(big.NewRat(int64(it.quantity), 1), it.price)
		want.Sub(want, it.discount)
		if want.Cmp(it.subtotal) != 0 {
			return doesNotAddUp("line %d: %d × %s − %s is %s, and the invoice prints %s",
				i+1, it.quantity, it.price.FloatString(places), it.discount.FloatString(places),
				want.FloatString(places), it.subtotal.FloatString(places))
		}
		subtotals[i] = it.subtotal
		lineTax.Add(lineTax, it.tax)
	}
	subtotal, shipping := sums[rowSubtotal], sums[rowShipping]
	if d := money.Difference(subtotal, subtotals, new(big.Rat)); d.Sign() != 0 {
		return doesNotAddUp("the items subtotal %s differs from the lines' subtotals by %s",
			subtotal.FloatString(places), d.FloatString(places))
	}
	if d := money.Difference(sums[rowTotalExclTax], []*big.Rat{subtotal}, shipping); d.Sign() != 0 {
		return doesNotAddUp("the total exclude tax %s differs from the items subtotal plus shipping by %s",
			sums[rowTotalExclTax].FloatString(places), d.FloatString(places))
	}
	tax := new(big.Rat).Sub(sums[rowGrandTotal], sums[rowTotalExclTax])
	if tax.Cmp(sums[rowTax]) != 0 {
		return doesNotAddUp("the grand total less the total exclude tax is %s, and the invoice prints the tax %s",
			tax.FloatString(places), sums[rowTax].FloatString(places))
	}
	shippingTax := new(big.Rat).Sub(tax, lineTax)
	if shipping.Sign() == 0 && shippingTax.Sign() != 0 {
		return doesNotAddUp("the lines' taxes add up to %s, and the tax is %s with no shipping",
			lineTax.FloatString(places), tax.FloatString(places))
	}
	if shippingTax.Sign() < 0 || shippingTax.Cmp(shipping) > 0 {
		return doesNotAddUp("the tax %s less the lines' taxes %s is %s, outside 0 to the shipping %s",
			tax.FloatString(places), lineTax.FloatString(places), shippingTax.FloatString(places), shipping.FloatString(places))
	}
	h.Subtotal = subtotal.FloatString(places)
	h.Shipping = shipping.FloatString(places)
	h.ShippingTax = shippingTax.FloatString(places)
	h.Tax = tax.FloatString(places)
	h.Total = sums[rowGrandTotal].FloatString(places)
	return nil
}
