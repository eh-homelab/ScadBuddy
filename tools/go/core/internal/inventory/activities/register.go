package activities

import (
	"maps"
	"slices"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/worker"
)

// Register registers each activity of a by its name, inventory.<Name>, one by one, so a
// method added to Activities is never registered by accident.
func Register(w worker.ActivityRegistry, a *Activities) {
	for name, fn := range byName(a) {
		w.RegisterActivityWithOptions(fn, activity.RegisterOptions{Name: name})
	}
}

// Names are the names that Register registers, sorted. The operations read asks Temporal
// for an activity of each (temporalx.Checker.Find).
func Names() []string {
	return slices.Sorted(maps.Keys(byName(nil)))
}

// byName is each activity of a by its name. With a nil a it gives the names: each method has
// a pointer receiver, so a method value of nil is not called here.
func byName(a *Activities) map[string]any {
	return map[string]any{
		"inventory.KindCreate":     a.KindCreate,
		"inventory.KindUpdate":     a.KindUpdate,
		"inventory.KindArchive":    a.KindArchive,
		"inventory.KindRestore":    a.KindRestore,
		"inventory.ItemCreate":     a.ItemCreate,
		"inventory.ItemUpdate":     a.ItemUpdate,
		"inventory.ItemArchive":    a.ItemArchive,
		"inventory.ItemRestore":    a.ItemRestore,
		"inventory.ItemKindChange": a.ItemKindChange,
		"inventory.ReceiveLot":     a.ReceiveLot,
		"inventory.ReceiveUnits":   a.ReceiveUnits,
		"inventory.ReceiveTerm":    a.ReceiveTerm,
		"inventory.LotUpdate":      a.LotUpdate,
		"inventory.LotAdjust":      a.LotAdjust,
		"inventory.BreakDown":      a.BreakDown,
		"inventory.Take":           a.Take,
		"inventory.Count":          a.Count,
		"inventory.UnitUpdate":     a.UnitUpdate,
		"inventory.UnitStatus":     a.UnitStatus,
		"inventory.GiveBack":       a.GiveBack,
		"inventory.Recost":         a.Recost,
		"inventory.Repoint":        a.Repoint,

		"inventory.MoveKindCreate":  a.MoveKindCreate,
		"inventory.MoveKindUpdate":  a.MoveKindUpdate,
		"inventory.MoveKindArchive": a.MoveKindArchive,
		"inventory.MoveKindRestore": a.MoveKindRestore,
		"inventory.LotMove":         a.LotMove,
		"inventory.UnitMove":        a.UnitMove,
		"inventory.ItemMove":        a.ItemMove,

		"inventory.SupplierCreate":       a.SupplierCreate,
		"inventory.SupplierUpdate":       a.SupplierUpdate,
		"inventory.SupplierLinkBambuddy": a.SupplierLinkBambuddy,
		"inventory.OfferCreate":          a.OfferCreate,
		"inventory.OfferUpdate":          a.OfferUpdate,
		"inventory.OfferArchive":         a.OfferArchive,
		"inventory.OfferRestore":         a.OfferRestore,
		"inventory.PriceAdd":             a.PriceAdd,
		"inventory.PriceDelete":          a.PriceDelete,

		"inventory.InvoiceCreate":       a.InvoiceCreate,
		"inventory.InvoiceUpdate":       a.InvoiceUpdate,
		"inventory.InvoiceLinesReplace": a.InvoiceLinesReplace,
		"inventory.InvoiceDelete":       a.InvoiceDelete,
		"inventory.InvoiceSetFile":      a.InvoiceSetFile,
		"inventory.InvoiceConfirm":      a.InvoiceConfirm,
		"inventory.InvoiceAmend":        a.InvoiceAmend,
		"inventory.InvoiceReceiveOwed":  a.InvoiceReceiveOwed,
		"inventory.InvoiceLineKind":     a.InvoiceLineKind,
		"inventory.LineLinkSet":         a.LineLinkSet,

		"inventory.ShoppingAdd":    a.ShoppingAdd,
		"inventory.ShoppingUpdate": a.ShoppingUpdate,
		"inventory.ShoppingRemove": a.ShoppingRemove,
		"inventory.ShoppingClear":  a.ShoppingClear,

		"inventory.Cost": a.Cost,
	}
}
