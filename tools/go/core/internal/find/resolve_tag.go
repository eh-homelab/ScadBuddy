package find

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
)

// resolveTagUID is the spool a tag of this UID is bound to now, nil for none: a Bambu spool's
// tag holds no code, only its UID (filament_tag_uids, spools/models.py clean_tag_uid).
func resolveTagUID(ctx context.Context, q codes.Querier, uid string) ([]candidate, error) {
	clean := cleanUID(uid)
	if clean == "" {
		return nil, nil
	}
	var id string
	err := q.QueryRow(ctx, `SELECT b.spool_id::text FROM filament_tag_uids u
		JOIN filament_tag_bindings b ON b.tag_id = u.tag_id AND b.unbound_at IS NULL
		WHERE u.uid = $1 ORDER BY b.bound_at DESC LIMIT 1`, clean).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r, err := codes.Resolve(ctx, q, "scadbuddy:spool:"+id)
	if err != nil || r == nil {
		return nil, err
	}
	c := coded(r)
	c.match = &Match{Field: "tag_uid", Label: "tag", Value: clean, Spans: [][2]int{{0, len(clean)}}}
	return []candidate{c}, nil
}

// cleanUID is tagreads.CleanUID (spools/models.py clean_tag_uid), which this package cannot
// import (tagreads imports devices, which imports it): the last 16 hex digits, upper case, a
// 4-byte UID with the AMS's suffix, "" for none or zeros.
func cleanUID(s string) string {
	var b strings.Builder
	for _, c := range strings.ToUpper(s) {
		if strings.ContainsRune("0123456789ABCDEF", c) {
			b.WriteRune(c)
		}
	}
	digits := b.String()
	if len(digits) > 16 {
		digits = digits[len(digits)-16:]
	}
	if strings.Trim(digits, "0") == "" {
		return ""
	}
	if len(digits) == 8 {
		return digits + "00000100"
	}
	return digits
}
