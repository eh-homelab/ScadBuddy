package fleet

import (
	"os"
	"regexp"
	"testing"
)

// The fleet server checks a rotation's machine_id with its own copy of MachinePattern
// (fleetchat's rotations.go `machineText`; fleetchat cannot import this internal
// package). If the two drift, the fleet server passes an id that core answers 422 for
// (#9033).
func TestFleetchatMachinePatternIsCores(t *testing.T) {
	src, err := os.ReadFile("../../../fleetchat/rotations.go")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile("machineText += regexp\\.MustCompile\\(`([^`]+)`\\)").FindSubmatch(src)
	if m == nil {
		t.Fatal("fleetchat/rotations.go has no machineText = regexp.MustCompile(`...`)")
	}
	if got, want := string(m[1]), MachinePattern.String(); got != want {
		t.Errorf("fleetchat machineText %q, core MachinePattern %q", got, want)
	}
}
