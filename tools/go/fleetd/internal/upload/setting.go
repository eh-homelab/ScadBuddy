package upload

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetd/internal/registry"
)

// settingEvery is how often core's setting is read again while uploads are off.
const settingEvery = time.Minute

// allowed is whether core takes uploads, as far as the uploader knows. While it does not, core's
// setting is read again every settingEvery, so uploads start by themselves when core answers again or a
// person turns the setting on. With no Options.Settings, core's own answer to an upload is asked for as
// often. Each change is logged once.
func (u *Uploader) allowed(ctx context.Context) bool {
	if u.on || u.now().Before(u.settingAt) {
		return u.on
	}
	if u.o.Settings == nil {
		u.on = true
		u.wants(true)
		return true
	}
	s, err := u.o.Settings(ctx)
	if ctx.Err() != nil {
		return false
	}
	u.settingAt = u.now().Add(settingEvery)
	why := ""
	u.down = err != nil && !errors.Is(err, registry.ErrRouteMissing)
	switch {
	case errors.Is(err, registry.ErrRouteMissing):
		why = "core does not serve the setting (404)"
	case err != nil:
		why = "reading core's setting failed"
	case !s.SessionFilesUpload:
		why = "core's setting fleet_session_files_upload is off"
		u.wants(false)
	default:
		u.on, u.offFor = true, ""
		u.wants(true)
		slog.Info("fleetd: uploads are on: core's setting fleet_session_files_upload is on")
		return true
	}
	u.off(why, err)
	return false
}

// off turns the uploads off for why, until allowed finds them on again.
func (u *Uploader) off(why string, err error) {
	u.on, u.settingAt = false, u.now().Add(settingEvery)
	if u.offFor == why {
		return
	}
	u.offFor = why
	level := slog.LevelInfo
	args := []any{"asking_again_every", settingEvery}
	if err != nil && !errors.Is(err, registry.ErrRouteMissing) {
		level = slog.LevelWarn
		args = append(args, "err", err)
	}
	slog.Log(context.Background(), level, "fleetd: uploads are off: "+why+"; unsent files wait in the queue", args...)
}
