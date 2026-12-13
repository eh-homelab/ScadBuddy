// Package filamentids names a Bambu filament id (GFA00) by its Bambu Studio system profile
// (#10307): the profile's name and its filament_type.
//
// filament_ids.json is a byte copy of backend/scadbuddy/bambuddy/filament_ids.json, which
// backend/scripts/generate_filament_ids.py writes, both files at once, from the profiles of
// the Bambu Studio tag the Dockerfile pins. TestTheTableIsTheBackendsOwn holds the two equal.
package filamentids

import (
	_ "embed"
	"encoding/json"
	"strings"
)

//go:embed filament_ids.json
var raw []byte

// Profile is one id's row.
type Profile struct {
	Name     string `json:"name"`
	Material string `json:"material"`
}

var table = func() map[string]Profile {
	var document struct {
		FilamentIDs map[string]Profile `json:"filament_ids"`
	}
	if err := json.Unmarshal(raw, &document); err != nil {
		panic("filamentids: " + err.Error())
	}
	return document.FilamentIDs
}()

// Lookup is the profile of id, as filament_ids.py _known reads it: trimmed and upper-cased.
// An empty or unknown id is not found.
func Lookup(id string) (Profile, bool) {
	p, ok := table[strings.ToUpper(strings.TrimSpace(id))]
	return p, ok
}
