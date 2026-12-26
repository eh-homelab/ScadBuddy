//go:build js

// Command gooeypages is ScadBuddy's Gooey pages as one WebAssembly program,
// which runs in the web page (frontend/src/gooey). frontend/scripts/gen-gooey.mjs
// builds it.
package main

import (
	"context"
	"fmt"
	"os"
	"syscall/js"
	"time"

	"github.com/WonderForgeLabs/gooey/serve"
	"github.com/WonderForgeLabs/gooey/serve/browser"

	"github.com/eh-homelab/ScadBuddy/tools/go/gooeypages/printers"
)

// The page and this program talk through two events of the window. The names
// are in frontend/src/gooey/events.ts too.
const (
	newsEvent = "scadbuddy:printers"     // the page: a printer may have changed
	openEvent = "scadbuddy:open-printer" // the program: show this printer (detail is its id)
)

func main() { browser.Serve(open) }

func open(ctx context.Context, v *browser.View) (serve.Surface, serve.Config, error) {
	pages := map[string]func(printers.Host) *printers.Page{
		printers.Surface: printers.New, printers.NoticesSurface: printers.NewNotices,
	}
	if pages[v.Surface] == nil {
		return serve.Surface{}, serve.Config{}, fmt.Errorf("there is no page %q", v.Surface)
	}
	window, document := js.Global(), js.Global().Get("document")
	page := pages[v.Surface](printers.Host{
		Get:    browser.Get,
		News:   events(ctx, window, newsEvent),
		Shown:  events(ctx, document, "visibilitychange"),
		Hidden: func() bool { return document.Get("hidden").Bool() },
		Open: func(id string) {
			window.Call("dispatchEvent", window.Get("CustomEvent").New(openEvent, map[string]any{"detail": id}))
		},
		Clock: clock,
	})
	go func() {
		if err := page.Run(ctx, v.SetValues); err != nil {
			fmt.Fprintln(os.Stderr, "gooeypages: the printers stopped updating:", err)
		}
	}()
	surface, config := page.Serve()
	return surface, config, nil
}

// events gets a value for each event of target, until ctx ends. Of those
// that come faster than they are read, one is kept.
func events(ctx context.Context, target js.Value, name string) <-chan struct{} {
	c := make(chan struct{}, 1)
	on := js.FuncOf(func(js.Value, []js.Value) any {
		select {
		case c <- struct{}{}:
		default:
		}
		return nil
	})
	target.Call("addEventListener", name, on)
	context.AfterFunc(ctx, func() {
		target.Call("removeEventListener", name, on)
		on.Release()
	})
	return c
}

// clock is the time of day as the browser's own language writes it, the way
// the rest of the web page does.
func clock(t time.Time) string {
	return js.Global().Get("Date").New(t.UnixMilli()).Call("toLocaleTimeString", js.Global().Get("Array").New(),
		map[string]any{"hour": "2-digit", "minute": "2-digit"}).String()
}
