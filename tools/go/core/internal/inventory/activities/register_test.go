package activities

import (
	"slices"
	"testing"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
)

// k1Names are the activities of K1 (plan Task 12) and receive.service_term's (K3 plan
// Task 1), and purchasingNames K3's (#9006), by name.
var k1Names = []string{
	"inventory.KindCreate", "inventory.KindUpdate", "inventory.KindArchive", "inventory.KindRestore",
	"inventory.ItemCreate", "inventory.ItemUpdate", "inventory.ItemArchive", "inventory.ItemRestore",
	"inventory.ItemKindChange",
	"inventory.ReceiveLot", "inventory.ReceiveUnits", "inventory.ReceiveTerm", "inventory.LotUpdate", "inventory.LotAdjust",
	"inventory.BreakDown",
	"inventory.Take", "inventory.Count", "inventory.UnitUpdate", "inventory.UnitStatus",
	"inventory.GiveBack", "inventory.Recost", "inventory.Repoint",
}

var purchasingNames = []string{
	"inventory.SupplierCreate", "inventory.SupplierUpdate", "inventory.SupplierLinkBambuddy",
	"inventory.OfferCreate", "inventory.OfferUpdate", "inventory.OfferArchive", "inventory.OfferRestore",
	"inventory.PriceAdd", "inventory.PriceDelete",
}

// invoiceNames are K3's invoice writes (#9006, plan Tasks 5 and 8).
var invoiceNames = []string{
	"inventory.InvoiceCreate", "inventory.InvoiceUpdate", "inventory.InvoiceLinesReplace", "inventory.InvoiceDelete",
	"inventory.InvoiceSetFile", "inventory.InvoiceConfirm", "inventory.InvoiceAmend",
	"inventory.LineLinkSet",
}

// shoppingNames are K3's shopping list writes (#9006, plan Task 12).
var shoppingNames = []string{
	"inventory.ShoppingAdd", "inventory.ShoppingUpdate", "inventory.ShoppingRemove", "inventory.ShoppingClear",
}

// costNames are the read-only costing activity (#9301).
var costNames = []string{"inventory.Cost"}

// owedNames are the receive of a line's owed units (#8778). Its answer is an InvoiceLine,
// whose shape the invoice goldens hold, so it has no golden file of its own.
var owedNames = []string{"inventory.InvoiceReceiveOwed"}

// lineKindNames are a confirmed line's kind change (#9290). Its answer is an InvoiceDetail,
// whose shape the invoice goldens hold, so it has no golden file of its own.
var lineKindNames = []string{"inventory.InvoiceLineKind"}

// moveKindNames are the move kinds' writes and the moves of a configured kind (#7925).
var moveKindNames = []string{
	"inventory.MoveKindCreate", "inventory.MoveKindUpdate", "inventory.MoveKindArchive", "inventory.MoveKindRestore",
	"inventory.LotMove", "inventory.UnitMove", "inventory.ItemMove",
}

// registry records what Register registers.
type registry struct{ names []string }

func (r *registry) RegisterActivity(any) {}
func (r *registry) RegisterActivityWithOptions(_ any, o activity.RegisterOptions) {
	r.names = append(r.names, o.Name)
}
func (r *registry) RegisterDynamicActivity(any, activity.DynamicRegisterOptions) {}

func TestEveryActivityIsRegisteredByName(t *testing.T) {
	// A real worker over a lazy client: Register must not panic (the SDK panics on a
	// method whose shape it cannot run).
	c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:1"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	Register(worker.New(c, "inventory", worker.Options{}), &Activities{})

	r := &registry{}
	Register(r, &Activities{})
	got := slices.Clone(r.names)
	want := slices.Concat(k1Names, purchasingNames, invoiceNames, shoppingNames, costNames, owedNames, lineKindNames, moveKindNames)
	slices.Sort(got)
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("registered %v\nwant %v", got, want)
	}
	// The operations read asks Temporal for an activity of each of Names (#9259).
	if names := Names(); !slices.Equal(names, want) {
		t.Fatalf("Names %v\nwant %v", names, want)
	}
}
