package store

import (
	"os"
	"regexp"
	"testing"
)

// Python's filament/shopping.py add_for_empty_on and ShoppingAutoAdd lock one item by the
// same key, so the key literals must be equal (the shoppingLock comment).
func TestShoppingLockIsPythonsItemLock(t *testing.T) {
	raw, err := os.ReadFile("../../../../../../backend/scadbuddy/filament/shopping.py")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^_ITEM_LOCK: Final = "([^"]*)"$`).FindSubmatch(raw)
	if m == nil {
		t.Fatal(`filament/shopping.py has no line _ITEM_LOCK: Final = "…"`)
	}
	if got := string(m[1]); got != shoppingLock {
		t.Fatalf("_ITEM_LOCK is %q, shoppingLock is %q", got, shoppingLock)
	}
}
