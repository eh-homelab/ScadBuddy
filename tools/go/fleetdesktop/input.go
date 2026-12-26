package desktop

import (
	"encoding/json"
	"errors"
	"time"
	"unicode/utf8"
)

// TextMax is the most characters of one text.
const TextMax = 20000

// keysAtOnce is how many characters of a text go before a pause (Limits.KeyPause).
const keysAtOnce = 8

// wheelMax is the most turns of the wheel in one message.
const wheelMax = 20

// event is one message from a browser: what the person did.
//
//	{"type":"pointer","x","y","buttons"}  buttons as VNC counts them: 1 left, 2 middle, 4 right
//	{"type":"wheel","x","y","dx","dy"}    turns, right and down positive
//	{"type":"key","key","down"}           KeyboardEvent.key: a name in named, or one character
//	{"type":"text","text"}                typed as keys
//	{"type":"release"}                    lets go of every key and button
//	{"type":"quality","quality"}
type event struct {
	Type    string  `json:"type"`
	X       int     `json:"x"`
	Y       int     `json:"y"`
	Buttons byte    `json:"buttons"`
	DX      int     `json:"dx"`
	DY      int     `json:"dy"`
	Key     string  `json:"key"`
	Down    bool    `json:"down"`
	Text    string  `json:"text"`
	Quality Quality `json:"quality"`
}

var errEvent = errors.New("not an input message")

func parseEvent(data []byte) (event, error) {
	var e event
	if json.Unmarshal(data, &e) != nil {
		return e, errEvent
	}
	ok := false
	switch e.Type {
	case "pointer":
		ok = e.X >= 0 && e.X <= 0xffff && e.Y >= 0 && e.Y <= 0xffff && e.Buttons <= 7
	case "wheel":
		ok = e.X >= 0 && e.X <= 0xffff && e.Y >= 0 && e.Y <= 0xffff
		e.DX, e.DY = max(min(e.DX, wheelMax), -wheelMax), max(min(e.DY, wheelMax), -wheelMax)
	case "key":
		ok = e.Key != "" && len(e.Key) <= 32
	case "text":
		ok = utf8.RuneCountInString(e.Text) <= TextMax
	case "release":
		ok = true
	case "quality":
		_, ok = pictures[e.Quality]
	}
	if !ok {
		return e, errEvent
	}
	return e, nil
}

// do takes one event. The desktop's own goroutine runs them in their order; do waits while many
// are queued.
func (d *Desktop) do(e event) {
	if e.Type == "quality" {
		d.SetQuality(e.Quality)
		return
	}
	d.mu.Lock()
	d.used = time.Now()
	d.mu.Unlock()
	select {
	case d.input <- func() { d.run(e) }:
	case <-d.ctx.Done():
	}
}

func (d *Desktop) run(e event) {
	switch e.Type {
	case "pointer":
		d.buttons = e.Buttons
		_ = d.tell(toPointer, pointerBody(e.X, e.Y, e.Buttons))
	case "wheel":
		d.wheel(e.X, e.Y, e.DY, 8, 16)
		d.wheel(e.X, e.Y, e.DX, 32, 64)
	case "key":
		if strokes, ok := d.keys.key(e.Key, e.Down); ok {
			d.strokes(strokes)
		}
	case "text":
		n := 0
		for _, r := range e.Text {
			strokes, ok := d.keys.text(r)
			if !ok {
				continue
			}
			d.strokes(strokes)
			if n++; n%keysAtOnce == 0 {
				select {
				case <-time.After(d.hub.Limits.KeyPause):
				case <-d.ctx.Done():
					return
				}
			}
		}
	case "release":
		d.strokes(d.keys.release())
		if d.buttons != 0 {
			d.buttons = 0
			// Where the pointer is does not matter to a button that goes up.
			_ = d.tell(toPointer, pointerBody(e.X, e.Y, 0))
		}
	}
}

// wheel turns the wheel n times: a turn is a press of a button, as VNC has it.
func (d *Desktop) wheel(x, y, n int, back, forward byte) {
	button := forward
	if n < 0 {
		n, button = -n, back
	}
	for range n {
		_ = d.tell(toPointer, pointerBody(x, y, d.buttons|button))
		_ = d.tell(toPointer, pointerBody(x, y, d.buttons))
	}
}

func (d *Desktop) strokes(list []stroke) {
	for _, k := range list {
		_ = d.tell(toKey, keyBody(k))
	}
}

// Missing are the characters of text that this desktop cannot type.
func (d *Desktop) Missing(text string) int {
	k, n := newKeyboard(d.keys.protocol, d.keys.unicode), 0
	for _, r := range text {
		if _, ok := k.text(r); !ok {
			n++
		}
	}
	return n
}
