package camerafootage

import (
	"reflect"
	"testing"

	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/testsuite"
)

// Any client of the namespace can start core's activities (Standalone Activities). They take
// nothing from their input: what goes is read from the index, the settings and the recorder's
// sealed listing, so a start that names keys seals none of them.
func TestARogueStartThatNamesKeysDeletesOnlyWhatThePolicyPicks(t *testing.T) {
	h := newHarness(t)
	h.setting(SettingFootage, "86400")
	h.recording(h2c, "2026-12-10T10:00:00Z", "2026-12-10T11:00:00Z", "", "", false)
	kept := h.segment(h2c, at("2026-12-10T10:30:00Z"), false)
	young := h.segment(h2c, now.Add(-2*MinAge/3), false)
	unindexed := key(h2c, now.Add(-MinAge/3))
	h.bucket.objects[unindexed] = Object{Key: unindexed, Bytes: 1, Modified: now.Add(-2 * MinAge / 3)}
	named := []string{kept, young, unindexed, "rec/models/a.3mf"}

	for _, name := range []string{FootageActivity, OrphansActivity} {
		var suite testsuite.WorkflowTestSuite
		env := suite.NewTestActivityEnvironment()
		env.RegisterActivityWithOptions(h.sweep.FootageActivityRun, activity.RegisterOptions{Name: FootageActivity})
		env.RegisterActivityWithOptions(h.sweep.OrphansActivityRun, activity.RegisterOptions{Name: OrphansActivity})
		_, err := env.ExecuteActivity(name, named)
		t.Logf("%s: %v", name, err)
		for _, asked := range h.bucket.deletes {
			for _, k := range asked {
				for _, n := range named {
					if k == n {
						t.Fatalf("%s sealed %s, a key from its input", name, k)
					}
				}
			}
		}
	}
	if !reflect.DeepEqual(h.held(), sorted(kept, young, unindexed)) {
		t.Fatalf("held %v", h.held())
	}
}
