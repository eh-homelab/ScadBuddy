package upload

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// SweptAPI is core's list of the sessions its retention swept (#9617). An API without it
// takes no session as swept.
type SweptAPI interface {
	SweptSessions(ctx context.Context, machineID, after string, limit int) ([]string, bool, error)
}

// sweptEvery is how often the uploader reads the swept sessions again. Core's sweep runs every
// 30 minutes (core's fleet.RetentionEvery).
const sweptEvery = 30 * time.Minute

// readSwept reads the machine's swept sessions from core when sweptEvery has passed since the
// last read. A failed read keeps the last list and is tried at the next pass; a core that does
// not serve the route has none.
func (u *Uploader) readSwept(ctx context.Context) {
	api, ok := u.api.(SweptAPI)
	if !ok || !u.sweptAt.IsZero() && u.now().Sub(u.sweptAt) < sweptEvery {
		return
	}
	swept := map[string]bool{}
	after := ""
	for {
		var list []string
		var more bool
		err := u.retry(ctx, true, func() (err error) {
			list, more, err = api.SweptSessions(ctx, u.machine, after, pageSize)
			return err
		})
		if errors.Is(err, registry.ErrRouteMissing) {
			u.swept, u.sweptAt = map[string]bool{}, u.now()
			return
		}
		if err != nil {
			if ctx.Err() == nil {
				slog.Warn("fleetd: reading the sessions core's retention swept failed; the next pass reads them again",
					"err", err)
			}
			return
		}
		for _, id := range list {
			swept[id] = true
			after = id
		}
		if !more || len(list) == 0 {
			break
		}
	}
	// Core deleted these sessions' files after fleetd sent them: a session that leaves the list
	// (the retention was turned off, say) is sent whole.
	fresh := map[string]bool{}
	for id := range swept {
		if !u.swept[id] {
			fresh[id] = true
		}
	}
	// Core holds what a live one sent since its sweep: the pass reads that again (reload), or a paste
	// core holds under it would go up under another session (holder).
	maps.Copy(u.stale, u.forget(func(k string) bool { return fresh[sessionOf(k)] }))
	if len(swept) > len(u.swept) {
		slog.Info("fleetd: core's retention swept sessions of this machine; their files are not sent again while they have ended",
			"sessions", len(swept))
	}
	u.swept, u.sweptAt = swept, u.now()
}
