package spooloffers

import (
	"slices"
	"testing"
	"time"
)

var ten = time.Date(2026, 12, 21, 10, 32, 21, 0, time.UTC)

func out(name string, after time.Duration, tray int) Out {
	return Out{EventID: "u-" + name, SpoolID: name, At: ten.Add(after), PrinterID: "p", AmsID: 2, TrayID: tray}
}

func left(box, spool string, after time.Duration, tray int) Emptied {
	return Emptied{EventID: "m-" + spool, BoxID: box, SpoolID: spool, At: ten.Add(after), PrinterID: "p", AmsID: 2, TrayID: tray}
}

func appeared(tray string, after time.Duration) Appeared {
	return Appeared{TrayID: tray, First: ten.Add(after)}
}

func TestTheSpoolsArePairedWithTheBoxesAndTheSlots(t *testing.T) {
	for name, c := range map[string]struct {
		outs  []Out
		boxes []Emptied
		slots []Appeared
		want  []string
	}{
		// Production, 2026-12-21: S-62 took the slot S-57 came out of, in one report.
		"a swap in one slot": {
			outs: []Out{out("red", 0, 1)}, boxes: []Emptied{left("green's box", "green", 0, 1)},
			want: []string{"red > green's box"},
		},
		"a swap in another slot, the load first": {
			outs: []Out{out("red", 79*time.Second, 1)}, boxes: []Emptied{left("green's box", "green", 0, 3)},
			want: []string{"red > green's box"},
		},
		"an unknown spool goes before the box": {
			outs: []Out{out("red", 0, 1)}, boxes: []Emptied{left("green's box", "green", 0, 1)},
			slots: []Appeared{appeared("slot 4", 40*time.Second)}, want: []string{"red > slot 4"},
		},
		"the box is free for the other spool then": {
			outs:  []Out{out("red", 0, 1), out("blue", 2*time.Minute, 2)},
			boxes: []Emptied{left("green's box", "green", 0, 1)},
			slots: []Appeared{appeared("slot 4", 40*time.Second)},
			// blue came out after slot 4 showed its spool, so it is not that one.
			want: []string{"red > slot 4", "blue > green's box"},
		},
		"two swaps, each in its slot": {
			outs:  []Out{out("red", 0, 1), out("blue", time.Second, 2)},
			boxes: []Emptied{left("green's box", "green", 2*time.Second, 2), left("white's box", "white", time.Minute, 1)},
			want:  []string{"blue > green's box", "red > white's box"},
		},
		"one box, two spools: the nearer in time": {
			outs:  []Out{out("red", 0, 1), out("blue", 4*time.Minute, 2)},
			boxes: []Emptied{left("green's box", "green", 5*time.Minute, 3)},
			want:  []string{"blue > green's box"},
		},
		"further apart than the window": {
			outs: []Out{out("red", 0, 1)}, boxes: []Emptied{left("green's box", "green", Window+time.Second, 1)},
			slots: []Appeared{appeared("slot 4", Window+time.Second)},
		},
		"a slot that showed its spool before": {
			outs: []Out{out("red", 0, 1)}, slots: []Appeared{appeared("slot 4", -time.Second)},
		},
		"a spool that went in and came out again, and its own box": {
			outs: []Out{out("green", time.Minute, 1)}, boxes: []Emptied{left("green's box", "green", 0, 1)},
		},
	} {
		t.Run(name, func(t *testing.T) {
			got := []string{}
			for _, p := range choose(pairs(c.outs, c.boxes, c.slots, Window), func(p Pair) Pair { return p }) {
				to := ""
				if p.Appeared != nil {
					to = p.Appeared.TrayID
				} else {
					to = p.Emptied.BoxID
				}
				got = append(got, p.Out.SpoolID+" > "+to)
			}
			if !slices.Equal(got, c.want) {
				t.Errorf("%v, want %v", got, c.want)
			}
		})
	}
}
