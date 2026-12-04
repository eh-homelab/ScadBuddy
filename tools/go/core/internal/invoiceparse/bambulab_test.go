package invoiceparse

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

type goldenLine struct {
	SKU          string  `json:"sku"`
	ColourCode   *string `json:"colour_code"`
	Quantity     int     `json:"quantity"`
	ListPrice    string  `json:"list_price"`
	Discount     string  `json:"discount"`
	LineSubtotal string  `json:"line_subtotal"`
	LineTax      string  `json:"line_tax"`
	Gift         bool    `json:"gift"`
}

type goldenHeader struct {
	Number      string `json:"number"`
	InvoiceDate string `json:"invoice_date"`
	Currency    string `json:"currency"`
	Subtotal    string `json:"subtotal"`
	Shipping    string `json:"shipping"`
	ShippingTax string `json:"shipping_tax"`
	Tax         string `json:"tax"`
	Total       string `json:"total"`
}

type golden struct {
	Parser   string       `json:"parser"`
	Supplier string       `json:"supplier"`
	Header   goldenHeader `json:"header"`
	Lines    []goldenLine `json:"lines"`
}

func asGolden(p Parsed) golden {
	g := golden{
		Parser:   p.Parser,
		Supplier: p.SupplierName,
		Header: goldenHeader{
			Number: p.Header.Number, InvoiceDate: p.Header.InvoiceDate, Currency: p.Header.Currency,
			Subtotal: p.Header.Subtotal, Shipping: p.Header.Shipping, ShippingTax: p.Header.ShippingTax,
			Tax: p.Header.Tax, Total: p.Header.Total,
		},
		Lines: []goldenLine{},
	}
	for _, l := range p.Lines {
		g.Lines = append(g.Lines, goldenLine{
			SKU: l.SKU, ColourCode: l.ColourCode, Quantity: l.Quantity, ListPrice: l.ListPrice,
			Discount: l.Discount, LineSubtotal: l.LineSubtotal, LineTax: l.LineTax, Gift: l.Gift,
		})
	}
	return g
}

func readGolden(t *testing.T, name string) golden {
	t.Helper()
	var g golden
	if err := json.Unmarshal([]byte(readText(t, name)), &g); err != nil {
		t.Fatal(err)
	}
	return g
}

func checkGolden(t *testing.T, p Parsed, want golden) {
	t.Helper()
	got := asGolden(p)
	if !reflect.DeepEqual(got, want) {
		gotJSON, _ := json.MarshalIndent(got, "", "  ")
		wantJSON, _ := json.MarshalIndent(want, "", "  ")
		t.Errorf("parsed:\n%s\nwant:\n%s", gotJSON, wantJSON)
	}
	for i, l := range p.Lines {
		if l.Position != i+1 {
			t.Errorf("line %d has position %d", i+1, l.Position)
		}
		if l.Description == "" {
			t.Errorf("line %d has no description", i+1)
		}
	}
}

func TestBambuLabInvoicesParseToTheirGoldens(t *testing.T) {
	goldens, err := filepath.Glob("testdata/*.golden.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(goldens) == 0 {
		t.Fatal("no golden files in testdata")
	}
	for _, path := range goldens {
		name := strings.TrimSuffix(filepath.Base(path), ".golden.json")
		t.Run(name, func(t *testing.T) {
			p, err := Parse([]string{readText(t, name+".txt")})
			if err != nil {
				t.Fatal(err)
			}
			checkGolden(t, p, readGolden(t, name+".golden.json"))
		})
	}
}

// repeatedHeaderRe is the column header's first two rows, which a page break repeats.
var repeatedHeaderRe = regexp.MustCompile(`(?m)^ *Product +Tax +Items *\n *Items +Qty`)

func TestAPageBreakAtTheRepeatedHeaderReadsTheSame(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	locs := repeatedHeaderRe.FindAllStringIndex(text, -1)
	if len(locs) != 2 {
		t.Fatalf("the filament text has %d column headers; want the first and the repeated one", len(locs))
	}
	at := locs[1][0]
	pages := []string{strings.TrimSuffix(text[:at], "\n"), text[at:]}
	p, err := Parse(pages)
	if err != nil {
		t.Fatal(err)
	}
	checkGolden(t, p, readGolden(t, "bambulab-filament.golden.json"))
}

func TestTheDescriptionJoinsTheWrappedText(t *testing.T) {
	p, err := Parse([]string{readText(t, "bambulab-filament.txt")})
	if err != nil {
		t.Fatal(err)
	}
	want := map[int]string{
		0: "PLA Metal / Cobalt Blue Metallic (13600) / Filament with spool / 1 kg",
		1: "PLA Basic / Jade White (10100) / Refill / 1kg",
		5: "PETG Matte / Avocado Green(35501) / Filament with spool / 1kg",
	}
	for i, d := range want {
		if got := p.Lines[i].Description; got != d {
			t.Errorf("line %d description = %q; want %q", i+1, got, d)
		}
	}
	parts, err := Parse([]string{readText(t, "bambulab-parts.txt")})
	if err != nil {
		t.Fatal(err)
	}
	wantParts := map[int]string{
		0: "Bambu Lab AMS 2 Pro - Automatic Material System / H2D/H2C / Connect 3 or more AMS 2 Pro units",
		3: "PTFE Tubes / H2C / 4000mm*1 White (Cut-to-length)",
	}
	for i, d := range wantParts {
		if got := parts.Lines[i].Description; got != d {
			t.Errorf("parts line %d description = %q; want %q", i+1, got, d)
		}
	}
}

func TestAGiftLabelMakesAGiftLine(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	// The gift line with a subtotal above 0: only the label makes it a gift.
	changed := strings.Replace(text, "$15.99     $15.99                   $0.00      $0.00",
		"$15.99     $15.00                   $0.00      $0.99", 1)
	changed = strings.Replace(changed, "$97.18", "$98.17", 2)
	changed = strings.Replace(changed, "$103.49", "$104.48", 2)
	if strings.Count(changed, "$98.17") != 2 || strings.Count(changed, "$104.48") != 2 {
		t.Fatal("the filament text's totals are not where the test expects them")
	}
	p, err := Parse([]string{changed})
	if err != nil {
		t.Fatal(err)
	}
	last := p.Lines[len(p.Lines)-1]
	if !last.Gift || last.SKU != "G03-G01-1.75-1000-SPL" || last.LineSubtotal != "0.99" {
		t.Errorf("last line = %+v; want the gift G03-G01-1.75-1000-SPL at 0.99", last)
	}
	for _, l := range p.Lines[:len(p.Lines)-1] {
		if l.Gift {
			t.Errorf("line %d (%s) is a gift", l.Position, l.SKU)
		}
	}
}

func TestAZeroLineWithAListPriceIsAGift(t *testing.T) {
	text := strings.Replace(readText(t, "bambulab-filament.txt"), "\n Gift\n", "\n", 1)
	p, err := Parse([]string{text})
	if err != nil {
		t.Fatal(err)
	}
	if last := p.Lines[len(p.Lines)-1]; !last.Gift {
		t.Errorf("last line = %+v; want a gift", last)
	}
}

func TestAnOrderDiscountIsUnsupported(t *testing.T) {
	_, err := Parse([]string{readText(t, "bambulab-order-discount.txt")})
	u := unread(t, err, ReasonUnsupported)
	if !strings.Contains(strings.ToLower(u.Detail), "order discount") {
		t.Errorf("detail = %q; want it to name the order discount", u.Detail)
	}
}

func TestStoreCreditIsUnsupported(t *testing.T) {
	_, err := Parse([]string{readText(t, "bambulab-store-credit.txt")})
	u := unread(t, err, ReasonUnsupported)
	if !strings.Contains(strings.ToLower(u.Detail), "store credit") {
		t.Errorf("detail = %q; want it to name the store credit", u.Detail)
	}
}

func TestANetPaymentThatIsNotTheGrandTotalIsUnsupported(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	at := strings.LastIndex(text, "$103.49")
	if at < 0 || !strings.Contains(text[at-60:at], "Net payment") {
		t.Fatal("the filament text has no net payment $103.49")
	}
	_, err := Parse([]string{text[:at] + "$100.00" + text[at+len("$103.49"):]})
	u := unread(t, err, ReasonUnsupported)
	if !strings.Contains(u.Detail, "net payment") {
		t.Errorf("detail = %q; want it to name the net payment", u.Detail)
	}
}

func TestShippingTaxAboveTheShippingDoesNotAddUp(t *testing.T) {
	// The lines' taxes drop by 8.00, so the tax left for shipping (8.49) is above the
	// shipping (7.49).
	text := readText(t, "bambulab-parts.txt")
	changed := strings.Replace(text, "$17.85", "$9.85", 1)
	if changed == text {
		t.Fatal("the parts text has no line tax $17.85")
	}
	_, err := Parse([]string{changed})
	u := unread(t, err, ReasonDoesNotAddUp)
	if !strings.Contains(u.Detail, "shipping") {
		t.Errorf("detail = %q; want it to name the shipping", u.Detail)
	}
}

// replaceOnce replaces the one copy of old in text, and fails when text has another count.
func replaceOnce(t *testing.T, text, old, new string) string {
	t.Helper()
	if n := strings.Count(text, old); n != 1 {
		t.Fatalf("the text has %d copies of %q; want 1", n, old)
	}
	return strings.Replace(text, old, new, 1)
}

func TestAnUnknownSummaryRowIsUnsupported(t *testing.T) {
	const netPayment = "                               Net payment"
	cases := []struct {
		name, file, old, new, names string
	}{
		{"a code in parentheses", "bambulab-filament.txt", netPayment,
			"                               Discount (SAVE10)                        -$5.00\n\n" + netPayment, "Discount (SAVE10)"},
		{"a positive code row", "bambulab-filament.txt", netPayment,
			"                               Discount (SAVE10)                         $5.00\n\n" + netPayment, "Discount (SAVE10)"},
		{"a label in capitals", "bambulab-order-discount.txt", "Order discount", "ORDER DISCOUNT", "ORDER DISCOUNT"},
		{"a label in parentheses", "bambulab-order-discount.txt", "Order discount", "Discount (SAVE10)", "Discount (SAVE10)"},
		{"a label with a colon", "bambulab-order-discount.txt", "Order discount", "Coupon: SAVE10", "Coupon: SAVE10"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			text := replaceOnce(t, readText(t, c.file), c.old, c.new)
			_, err := Parse([]string{text})
			u := unread(t, err, ReasonUnsupported)
			if !strings.Contains(u.Detail, c.names) {
				t.Errorf("detail = %q; want it to name %q", u.Detail, c.names)
			}
		})
	}
}

// Each sum check, with its one total off by a cent.
func TestEachTotalThatDoesNotAddUpIsNamed(t *testing.T) {
	text := readText(t, "bambulab-filament.txt")
	cases := []struct {
		name, old, new, names string
	}{
		{"items subtotal", "Items Subtotal                           $97.18",
			"Items Subtotal                           $97.17", "lines' subtotals"},
		{"total exclude tax", "Total exclude tax                        $97.18",
			"Total exclude tax                        $97.19", "items subtotal plus shipping"},
		{"printed tax", "$6.31", "$6.32", "prints the tax 6.32"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := Parse([]string{replaceOnce(t, text, c.old, c.new)})
			u := unread(t, err, ReasonDoesNotAddUp)
			if !strings.Contains(u.Detail, c.names) {
				t.Errorf("detail = %q; want it to name %q", u.Detail, c.names)
			}
		})
	}
}

func TestShippingTaxBelowZeroDoesNotAddUp(t *testing.T) {
	// The lines' taxes rise by 1.00, so the tax left for shipping is -0.51.
	text := replaceOnce(t, readText(t, "bambulab-parts.txt"), "$17.85", "$18.85")
	_, err := Parse([]string{text})
	u := unread(t, err, ReasonDoesNotAddUp)
	if !strings.Contains(u.Detail, "-0.51") {
		t.Errorf("detail = %q; want it to name the shipping tax -0.51", u.Detail)
	}
}

func TestAPartLineHasNoColourCode(t *testing.T) {
	text := replaceOnce(t, readText(t, "bambulab-parts.txt"),
		"Variant: All Series ", "Variant: Kit (12345)")
	p, err := Parse([]string{text})
	if err != nil {
		t.Fatal(err)
	}
	part := p.Lines[2]
	if part.SKU != "FAZ031" || !strings.Contains(part.Description, "(12345)") {
		t.Fatalf("line 3 = %+v; want FAZ031 with (12345) in its description", part)
	}
	if part.ColourCode != nil {
		t.Errorf("FAZ031 has the colour code %q; want none", *part.ColourCode)
	}
}

func TestABlockWithTwoSKUsIsUnsupported(t *testing.T) {
	// The FAZ031 block loses its amounts row, so its text runs into the next block's.
	text := regexp.MustCompile(`(?m)^( +SKU: FAZ031) .*$`).
		ReplaceAllString(readText(t, "bambulab-parts.txt"), "$1")
	if !strings.Contains(text, "SKU: FAZ031\n") {
		t.Fatal("the parts text has no FAZ031 row")
	}
	_, err := Parse([]string{text})
	u := unread(t, err, ReasonUnsupported)
	if !strings.Contains(u.Detail, "FAZ031") || !strings.Contains(u.Detail, "FAT003") {
		t.Errorf("detail = %q; want it to name both SKUs", u.Detail)
	}
}
