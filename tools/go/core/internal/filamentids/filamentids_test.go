package filamentids

import (
	"bytes"
	"os"
	"testing"
)

// backendTable is the file Python reads, which the generator writes with this package's copy.
const backendTable = "../../../../../backend/scadbuddy/bambuddy/filament_ids.json"

func TestTheTableIsTheBackendsOwn(t *testing.T) {
	theirs, err := os.ReadFile(backendTable)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(theirs, raw) {
		t.Fatal("filament_ids.json differs from the backend's: run backend/scripts/generate_filament_ids.py")
	}
}

func TestAnIDNamesItsProfile(t *testing.T) {
	for id, want := range map[string]Profile{
		"GFA00":   {"Bambu PLA Basic", "PLA"},
		" gfa20 ": {"Bambu PLA Palette", "PLA"},
		"GFG00":   {"Bambu PETG Basic", "PETG"},
	} {
		if got, ok := Lookup(id); !ok || got != want {
			t.Errorf("%q: %+v %v, want %+v", id, got, ok, want)
		}
	}
	for _, id := range []string{"", "GFZ42", "P56e25b4"} {
		if got, ok := Lookup(id); ok {
			t.Errorf("%q is known: %+v", id, got)
		}
	}
}
