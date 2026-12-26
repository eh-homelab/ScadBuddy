package desktop

import "unicode/utf8"

// stroke is one key event as the helper takes it.
type stroke struct {
	kind byte
	down bool
	code uint32
}

// named are the keys that have no character, by their name in the browser (KeyboardEvent.key):
// the VNC keysym (X11's keysymdef.h) and the PC scancode, 0x100 added for an extended one.
var named = map[string][2]uint32{
	"Backspace": {0xff08, 0x0e}, "Tab": {0xff09, 0x0f}, "Enter": {0xff0d, 0x1c}, "Escape": {0xff1b, 0x01},
	"Delete": {0xffff, 0x153}, "Insert": {0xff63, 0x152}, "Home": {0xff50, 0x147}, "End": {0xff57, 0x14f},
	"PageUp": {0xff55, 0x149}, "PageDown": {0xff56, 0x151},
	"ArrowLeft": {0xff51, 0x14b}, "ArrowUp": {0xff52, 0x148}, "ArrowRight": {0xff53, 0x14d}, "ArrowDown": {0xff54, 0x150},
	"Shift": {0xffe1, 0x2a}, "Control": {0xffe3, 0x1d}, "Alt": {0xffe9, 0x38}, "Meta": {0xffeb, 0x15b},
	"CapsLock": {0xffe5, 0x3a}, "NumLock": {0xff7f, 0x45}, "ScrollLock": {0xff14, 0x46},
	"PrintScreen": {0xff61, 0x137}, "ContextMenu": {0xff67, 0x15d},
	"F1": {0xffbe, 0x3b}, "F2": {0xffbf, 0x3c}, "F3": {0xffc0, 0x3d}, "F4": {0xffc1, 0x3e},
	"F5": {0xffc2, 0x3f}, "F6": {0xffc3, 0x40}, "F7": {0xffc4, 0x41}, "F8": {0xffc5, 0x42},
	"F9": {0xffc6, 0x43}, "F10": {0xffc7, 0x44}, "F11": {0xffc8, 0x57}, "F12": {0xffc9, 0x58},
}

// usRows are the character keys of a US keyboard: the scancode of each row's first key, its
// characters, and the same with Shift.
var usRows = []struct {
	first          uint32
	plain, shifted string
}{
	{0x02, "1234567890-=", "!@#$%^&*()_+"},
	{0x10, "qwertyuiop[]", "QWERTYUIOP{}"},
	{0x1e, "asdfghjkl;'`", "ASDFGHJKL:\"~"},
	{0x2b, "\\zxcvbnm,./", "|ZXCVBNM<>?"},
	{0x39, " ", " "},
}

type usKey struct {
	code    uint32
	shifted bool
}

var usKeys = func() map[rune]usKey {
	m := map[rune]usKey{}
	for _, row := range usRows {
		for i, r := range row.plain {
			m[r] = usKey{row.first + uint32(i), false}
		}
		for i, r := range row.shifted {
			if r != ' ' {
				m[r] = usKey{row.first + uint32(i), true}
			}
		}
	}
	return m
}()

// keyboard turns the browser's keys into strokes, and remembers what is held.
//
// RDP takes keys of a keyboard whose layout the client names, which is US here. So a character
// that a US keyboard has goes as that key, which every program takes, and any other as a Unicode
// character, where the machine takes those. VNC takes the character itself.
type keyboard struct {
	protocol Protocol
	// unicode says an RDP machine takes Unicode characters.
	unicode bool
	// held are the keys that are down, by their name or character, with the stroke that let go
	// of each.
	held map[string]stroke
}

func newKeyboard(p Protocol, takesUnicode bool) *keyboard {
	return &keyboard{protocol: p, unicode: takesUnicode, held: map[string]stroke{}}
}

// key is the strokes of one key going down or up. ok is false for a key that has none.
func (k *keyboard) key(key string, down bool) (strokes []stroke, ok bool) {
	if !down {
		up, was := k.held[key]
		if !was {
			return nil, true
		}
		delete(k.held, key)
		return []stroke{up}, true
	}
	if codes, is := named[key]; is {
		s := stroke{kind: keysym, code: codes[0]}
		if k.protocol == RDP {
			s = stroke{kind: scancode, code: codes[1]}
		}
		k.held[key] = s
		s.down = true
		return []stroke{s}, true
	}
	r, size := utf8.DecodeRuneInString(key)
	if size == 0 || size != len(key) || r == utf8.RuneError || r < ' ' {
		return nil, false
	}
	s, shift, ok := k.character(r)
	if !ok {
		return nil, false
	}
	k.held[key] = s
	s.down = true
	return k.withShift(shift, s), true
}

// character is r's stroke, and whether Shift must be held for it (nil: either way).
func (k *keyboard) character(r rune) (stroke, *bool, bool) {
	if k.protocol == VNC {
		code := uint32(r)
		if r > 0xff { // X11's keysym of a character past Latin-1
			code |= 0x01000000
		}
		return stroke{kind: keysym, code: code}, nil, true
	}
	if us, is := usKeys[r]; is {
		if r == ' ' {
			return stroke{kind: scancode, code: us.code}, nil, true
		}
		return stroke{kind: scancode, code: us.code}, &us.shifted, true
	}
	if !k.unicode {
		return stroke{}, nil, false
	}
	return stroke{kind: unicode, code: uint32(r)}, nil, true
}

// withShift is s with Shift pressed or let go around it when what is held is not what it needs.
// A key held with Control, Alt or Meta is a shortcut, whose Shift is the person's own.
func (k *keyboard) withShift(need *bool, s stroke) []stroke {
	_, has := k.held["Shift"]
	if need == nil || *need == has || k.shortcut() {
		return []stroke{s}
	}
	shift := stroke{kind: scancode, code: named["Shift"][1]}
	press, letGo := shift, shift
	press.down = true
	if *need {
		return []stroke{press, s, letGo}
	}
	return []stroke{letGo, s, press}
}

func (k *keyboard) shortcut() bool {
	for _, name := range []string{"Control", "Alt", "Meta"} {
		if _, is := k.held[name]; is {
			return true
		}
	}
	return false
}

// text is the strokes that type r, with nothing left held. ok is false for a character that
// cannot be typed there.
func (k *keyboard) text(r rune) (strokes []stroke, ok bool) {
	name := string(r)
	switch r {
	case '\n':
		name = "Enter"
	case '\t':
		name = "Tab"
	}
	if _, was := k.held[name]; was {
		up, _ := k.key(name, false)
		strokes = append(strokes, up...)
	}
	down, ok := k.key(name, true)
	if !ok {
		return nil, false
	}
	up, _ := k.key(name, false)
	return append(append(strokes, down...), up...), true
}

// release lets go of everything that is held.
func (k *keyboard) release() []stroke {
	out := make([]stroke, 0, len(k.held))
	for _, s := range k.held {
		out = append(out, s)
	}
	clear(k.held)
	return out
}
