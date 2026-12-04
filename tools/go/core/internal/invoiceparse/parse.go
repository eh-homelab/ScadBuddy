// Package invoiceparse reads a supplier invoice's text layer into a header and lines
// (#8774). Each parser knows one supplier's layout; Parse picks the one whose signature the
// text carries. Amounts stay exact (math/big), and every check that fails is an *Unread,
// never a guess.
package invoiceparse

import (
	"fmt"
	"math/big"
	"regexp"
	"strings"
)

// Header is the invoice's own facts. Amounts are decimal strings with the currency's
// places, without a currency sign or a thousands comma.
type Header struct {
	Number, InvoiceDate, Currency  string // date YYYY-MM-DD
	Subtotal, Shipping, Tax, Total string
	// ShippingTax is Tax less the lines' taxes: the tax on shipping, which no line prints.
	ShippingTax string
}

// Line is one item of the invoice, in the order the text prints it.
type Line struct {
	Position int // from 1
	SKU      string
	// Description is the product name, then " / " and the variant text as printed.
	Description string
	Quantity    int
	// ListPrice is per unit; Discount is for the whole line, "0.00" when none is printed.
	ListPrice, Discount   string
	LineSubtotal, LineTax string
	ColourCode            *string // the five digits in "(13205)"
	Gift                  bool    // a "Gift" label, or LineSubtotal 0 and ListPrice above 0
}

// Parsed is a text that a parser read and whose sums check.
type Parsed struct {
	Parser, SupplierName string
	Header               Header
	Lines                []Line
}

// The reasons of an Unread.
const (
	ReasonNoParser     = "no_parser"
	ReasonDoesNotAddUp = "does_not_add_up"
	ReasonUnsupported  = "unsupported"
)

// Unread is a text that no parser reads, or that a parser reads and refuses.
type Unread struct {
	Reason, Detail string
}

func (u *Unread) Error() string {
	return "invoiceparse: " + u.Reason + ": " + u.Detail
}

func unsupported(format string, args ...any) *Unread {
	return &Unread{Reason: ReasonUnsupported, Detail: fmt.Sprintf(format, args...)}
}

func doesNotAddUp(format string, args ...any) *Unread {
	return &Unread{Reason: ReasonDoesNotAddUp, Detail: fmt.Sprintf(format, args...)}
}

type parser interface {
	// Reads says whether the text carries this parser's signature.
	Reads(pages []string) bool
	Parse(pages []string) (Parsed, error)
}

var parsers = []parser{bambuLab{}}

// Parse reads the pages' text with the first parser whose signature it carries. A text it
// does not read is an *Unread.
func Parse(pages []string) (Parsed, error) {
	for _, p := range parsers {
		if p.Reads(pages) {
			return p.Parse(pages)
		}
	}
	return Parsed{}, &Unread{Reason: ReasonNoParser, Detail: "no parser knows this invoice's layout"}
}

var amountRe = regexp.MustCompile(`^(-?)\$([0-9]{1,3}(?:,[0-9]{3})*|[0-9]+)\.([0-9]{2})$`)

// amount reads a printed amount such as "$1,234.56" or "-$4.35".
func amount(s string) (*big.Rat, bool) {
	m := amountRe.FindStringSubmatch(s)
	if m == nil {
		return nil, false
	}
	r, ok := new(big.Rat).SetString(m[1] + strings.ReplaceAll(m[2], ",", "") + "." + m[3])
	return r, ok
}

func isAmount(s string) bool {
	return amountRe.MatchString(s)
}
