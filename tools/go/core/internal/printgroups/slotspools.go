package printgroups

import (
	"context"
	"net/http"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The spools a file's prints used, by slot (#9876): GET
// /api/v1/print-groups/{key}/slot-spools for a file-level key (file:output:<id> or
// file:library:<n>). It reads the filament ledger's print_started events of the file's LAN
// starts (filament/print_uses.py: ref_id run/subtask/slot), so a print Bambuddy's queue
// sent books no slot and is not counted.
const (
	slotSpoolsPath = "/api/v1/print-groups/{key}/slot-spools"

	// maxSpoolsPerSlot is how many spools a slot lists, the ones used last first.
	maxSpoolsPerSlot = 10
)

// SlotSpools is the route's answer: the slots with a booked use, by slot id.
type SlotSpools struct {
	Slots []SlotUses `json:"slots"`
}

// SlotUses is one slot's spools, used last first, and how many spools it used in all.
type SlotUses struct {
	SlotID int         `json:"slot_id"`
	Spools []SpoolUsed `json:"spools"`
	Total  int         `json:"total"`
}

// SpoolUsed is one spool's uses in a slot. UsedG sums the uses whose print_ended is booked;
// it is null when none is.
type SpoolUsed struct {
	SpoolID    string    `json:"sb_spool_id"`
	Number     int64     `json:"sb_number"`
	Material   string    `json:"material"`
	ColourName *string   `json:"colour_name"`
	RGBA       *string   `json:"rgba"`
	Archived   bool      `json:"archived"`
	Prints     int       `json:"prints"`
	UsedG      *float64  `json:"used_g"`
	LastUsedAt time.Time `json:"last_used_at"`
}

// slotSpoolsSQL: starts are each LAN start of the subject's runs (result.lan), uses the
// print_started events of a start's slots, matched as copiesSQL's uses match them (a
// subtask may hold '/', so the rest after run/subtask/ must hold none), each event once.
// A use counts by its print_ended's data.basis (filament/prints.py, bambuddy_usage.py):
// a not_applied end (the start used nothing) leaves it out, and a covered end counts it
// on the spool and with the grams of the event its data.covered_by names, the spool
// Bambuddy booked the plate on (#10637). A covered end whose data.covered_by is no uuid,
// or names no print_ended event, counts the start on its own spool with no grams, since
// the covered end books none (#10644).
const slotSpoolsSQL = `
WITH starts AS (
	SELECT r.id AS run_id, e.x->>'subtask_name' AS subtask
	FROM print_runs r CROSS JOIN LATERAL jsonb_array_elements(
		CASE WHEN jsonb_typeof(r.result->'lan') = 'array' THEN r.result->'lan' END) AS e(x)
	WHERE r.output_id = $1 AND jsonb_typeof(e.x->'subtask_name') = 'string'
),
uses AS (
	SELECT DISTINCT ON (s.id) s.id, substr(s.ref_id, length(st.run_id || '/' || st.subtask || '/') + 1) AS slot,
		coalesce(c.spool_id, s.spool_id) AS spool_id, s.at,
		CASE WHEN d.basis = 'covered' THEN c.delta_g ELSE d.delta_g END AS ended_g
	FROM starts st
	JOIN filament_spool_events s ON s.kind = 'print_started' AND s.ref_kind = 'print_run'
		AND s.ref_id ~>=~ (st.run_id || '/' || st.subtask || '/') AND s.ref_id ~<~ (st.run_id || '/' || st.subtask || '0')
		AND strpos(substr(s.ref_id, length(st.run_id || '/' || st.subtask || '/') + 1), '/') = 0
	LEFT JOIN LATERAL (SELECT e.delta_g, e.data->>'basis' AS basis, e.data->>'covered_by' AS covered_by
		FROM filament_spool_events e
		WHERE e.spool_id = s.spool_id AND e.kind = 'print_ended' AND e.ref_kind = s.ref_kind AND e.ref_id = s.ref_id
		ORDER BY e.at LIMIT 1) d ON true
	LEFT JOIN filament_spool_events c ON d.basis = 'covered' AND c.kind = 'print_ended'
		AND c.id = CASE WHEN d.covered_by ~ '^[0-9a-fA-F-]{36}$' THEN d.covered_by::uuid END
	WHERE d.basis IS DISTINCT FROM 'not_applied'
	ORDER BY s.id
),
per AS (
	SELECT u.slot::int AS slot, u.spool_id, count(*) AS prints, max(u.at) AS last_at, sum(-u.ended_g) AS used_g
	FROM uses u WHERE u.slot ~ '^[0-9]{1,9}$'
	GROUP BY 1, 2
),
ranked AS (
	SELECT p.*, row_number() OVER (PARTITION BY p.slot ORDER BY p.last_at DESC, p.spool_id) AS n,
		count(*) OVER (PARTITION BY p.slot) AS total
	FROM per p
)
SELECT r.slot, r.spool_id::text, sp.number, coalesce(m.name, ''), coalesce(sp.colour_name, t.colour_name),
	coalesce(sp.rgba, t.rgba), sp.archived_at IS NOT NULL, r.prints, r.used_g, r.last_at, r.total
FROM ranked r
JOIN filament_spools sp ON sp.id = r.spool_id
LEFT JOIN filament_spool_types t ON t.id = sp.type_id
LEFT JOIN filament_materials m ON m.id = coalesce(sp.material_id, t.material_id)
WHERE r.n <= $2
ORDER BY r.slot, r.n`

// runSubject is the print_runs.output_id of a file-level key's runs, or false for any
// other key.
func runSubject(k Key) (string, bool) {
	if k.Level != ByFile {
		return "", false
	}
	switch k.Kind {
	case KindOutput:
		return k.ID, true
	case KindLibrary:
		return "library:" + k.ID, true
	}
	return "", false
}

func readSlotSpools(ctx context.Context, q querier, subject string, most int) (SlotSpools, error) {
	rows, err := q.Query(ctx, slotSpoolsSQL, subject, most)
	if err != nil {
		return SlotSpools{}, err
	}
	defer rows.Close()
	out := SlotSpools{Slots: []SlotUses{}}
	for rows.Next() {
		var slot, total int
		var u SpoolUsed
		if err := rows.Scan(&slot, &u.SpoolID, &u.Number, &u.Material, &u.ColourName, &u.RGBA, &u.Archived,
			&u.Prints, &u.UsedG, &u.LastUsedAt, &total); err != nil {
			return SlotSpools{}, err
		}
		if n := len(out.Slots); n == 0 || out.Slots[n-1].SlotID != slot {
			out.Slots = append(out.Slots, SlotUses{SlotID: slot, Spools: []SpoolUsed{}, Total: total})
		}
		last := &out.Slots[len(out.Slots)-1]
		last.Spools = append(last.Spools, u)
	}
	return out, rows.Err()
}

func (g *PrintGroups) slotSpools(r *http.Request) (any, error) {
	ctx := r.Context()
	key, err := ParseKey(r.PathValue("key"))
	if err != nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "key"}, Msg: "not a group key"})
	}
	subject, ok := runSubject(key)
	if !ok {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "key"}, Msg: "not a file's key: file:output:<id> or file:library:<n>"})
	}
	got, err := readSlotSpools(ctx, g.Pool, subject, maxSpoolsPerSlot)
	if err != nil {
		return nil, err
	}
	trace.SpanFromContext(ctx).SetAttributes(attribute.Int("scadbuddy.print_groups.slots", len(got.Slots)))
	return got, nil
}
