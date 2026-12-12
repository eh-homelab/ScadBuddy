package filamentpresets

import (
	"context"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// Row is one preset in the list's JSON. It has no blob_key: the document is the detail's.
type Row struct {
	ID                 int64       `json:"id"`
	Ref                string      `json:"ref"`
	Kind               string      `json:"kind"`
	Name               string      `json:"name"`
	Source             string      `json:"source"`
	Version            int32       `json:"version"`
	TypeID             *string     `json:"type_id"`
	PrinterModel       *string     `json:"printer_model"`
	NozzleDiameter     *string     `json:"nozzle_diameter"`
	FilamentType       *string     `json:"filament_type"`
	FilamentColour     *string     `json:"filament_colour"`
	CompatiblePrinters []string    `json:"compatible_printers"`
	SHA256             string      `json:"sha256"`
	BBPresetID         *int64      `json:"bb_preset_id"`
	BBInstance         *string     `json:"bb_instance"`
	Mirror             string      `json:"mirror"`
	MirrorError        *string     `json:"mirror_error"`
	MirrorErrorAt      *jsonv.Time `json:"mirror_error_at"`
	UsedByTypes        int64       `json:"used_by_types"`
	UsedBySpools       int64       `json:"used_by_spools"`
	// UsedBySlots is how many AMS slots' saved presets name the preset's ref (#10123).
	UsedBySlots int64      `json:"used_by_slots"`
	CreatedAt   jsonv.Time `json:"created_at"`
	UpdatedAt   jsonv.Time `json:"updated_at"`

	// A fork's pin (#9990): Base is its base at the base's current version, BaseVersion the
	// base's version it follows and OwnKeys the keys it sets itself; each is null for a
	// whole preset. Behind is whether the base has versions after the pin. Changes are the
	// base's changes since the pin and Conflicts the changed keys the fork owns: empty when
	// it is not behind, null for a whole preset or when they were not read. ChangesError
	// is the document code of a base document that was not read.
	Base         *BaseRef    `json:"base"`
	BaseVersion  *int32      `json:"base_version"`
	OwnKeys      []string    `json:"own_keys"`
	Behind       bool        `json:"behind"`
	Changes      []KeyChange `json:"changes"`
	Conflicts    []string    `json:"conflicts"`
	ChangesError *string     `json:"changes_error"`

	blobKey string
	// pinKey and baseKey are a fork's base's blob keys at the pin and now.
	pinKey, baseKey string
}

// selectRows reads presets with their binding counts: the distinct types and spools whose
// bindings name each by the generated preset_id column (sb_presets.py BINDINGS), and the AMS
// slots whose saved preset is its ref. A fork's base row and its version at the pin give the
// base's ref and the two blob keys. Each caller leaves out a deleted preset (#10123).
const selectRows = `
	SELECT p.id, p.kind, p.name, p.source, p.version, p.type_id::text, p.printer_model,
	       p.nozzle_diameter, p.filament_type, p.filament_colour, p.compatible_printers,
	       p.sha256, p.bb_preset_id, p.bb_instance, p.mirrored_sha256, p.mirror_error,
	       p.mirror_error_at, t.n, s.n, sl.n, p.created_at, p.updated_at, p.blob_key,
	       p.base_id, base.name, base.version, base.blob_key, p.base_version, p.own_keys, bv.blob_key
	FROM filament_presets p
	LEFT JOIN filament_presets base ON base.id = p.base_id
	LEFT JOIN filament_preset_versions bv ON (bv.preset_id, bv.version) = (p.base_id, p.base_version)
	LEFT JOIN LATERAL (SELECT count(DISTINCT b.type_id) AS n FROM filament_spool_type_presets b
	                   WHERE b.preset_id = p.id) t ON true
	LEFT JOIN LATERAL (SELECT count(DISTINCT b.spool_id) AS n FROM filament_spool_presets b
	                   WHERE b.preset_id = p.id) s ON true
	LEFT JOIN LATERAL (SELECT count(*) AS n FROM printer_slot_presets sp
	                   WHERE sp.preset_id = 'sb-' || p.id) sl ON true`

func scanRows(rows pgx.Rows) ([]Row, error) {
	defer rows.Close()
	out := []Row{}
	for rows.Next() {
		var r Row
		var mirrored, baseName, baseKey, pinKey *string
		var baseID *int64
		var baseVersion *int32
		if err := rows.Scan(&r.ID, &r.Kind, &r.Name, &r.Source, &r.Version, &r.TypeID, &r.PrinterModel,
			&r.NozzleDiameter, &r.FilamentType, &r.FilamentColour, &r.CompatiblePrinters,
			&r.SHA256, &r.BBPresetID, &r.BBInstance, &mirrored, &r.MirrorError,
			&r.MirrorErrorAt, &r.UsedByTypes, &r.UsedBySpools, &r.UsedBySlots, &r.CreatedAt, &r.UpdatedAt,
			&r.blobKey, &baseID, &baseName, &baseVersion, &baseKey, &r.BaseVersion, &r.OwnKeys,
			&pinKey); err != nil {
			return nil, err
		}
		r.Ref = ref(r.ID)
		r.Mirror = MirrorState(r.Kind, r.Source, r.SHA256, mirrored, r.MirrorError)
		if r.CompatiblePrinters == nil {
			r.CompatiblePrinters = []string{}
		}
		if baseID != nil && baseName != nil && baseVersion != nil && baseKey != nil && pinKey != nil {
			r.Base = &BaseRef{ID: *baseID, Ref: ref(*baseID), Name: *baseName, Version: *baseVersion}
			r.baseKey, r.pinKey = *baseKey, *pinKey
			r.forkState()
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ref is a preset's ScadBuddy ref, sb-<id> (slicing/own_presets.py sb_ref).
func ref(id int64) string { return "sb-" + strconv.FormatInt(id, 10) }

// sources are filament_presets.source's values.
var sources = map[string]bool{"3dfp": true, "bambuddy": true, "manual": true}

// kinds are filament_presets.kind's values.
var kinds = map[string]bool{"filament": true, "process": true}

// List is every preset of kind ("" is filament), by source and type when given ("" for
// any), in the order lower(name), then id. It has no paging (plan ruling R14). Each fork
// that is behind has its changes and conflicts from blobs (withForkState).
func List(ctx context.Context, pool *pgxpool.Pool, blobs Blobs, kind, source, typeID string) ([]Row, error) {
	if kind == "" {
		kind = "filament"
	}
	res, err := pool.Query(ctx, selectRows+`
		WHERE p.deleted_at IS NULL AND p.kind = $1 AND ($2::text IS NULL OR p.source = $2::text) AND ($3::uuid IS NULL OR p.type_id = $3::uuid)
		ORDER BY lower(p.name), p.id`, kind, given(source), given(typeID))
	if err != nil {
		return nil, err
	}
	rows, err := scanRows(res)
	if err != nil {
		return nil, err
	}
	return withForkState(ctx, blobs, rows), nil
}

func serveList(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, blobs Blobs) {
	query := r.URL.Query()
	kind, source, typeID := query.Get("kind"), query.Get("source"), query.Get("type_id")
	var issues []httpx.Issue
	if query.Has("kind") && !kinds[kind] {
		issues = append(issues, httpx.Issue{Loc: []string{"query", "kind"},
			Msg: "kind is one of filament and process"})
	}
	if query.Has("source") && !sources[source] {
		issues = append(issues, httpx.Issue{Loc: []string{"query", "source"},
			Msg: "source is one of 3dfp, bambuddy and manual"})
	}
	if query.Has("type_id") && !crud.IsUUID(typeID) {
		issues = append(issues, httpx.Issue{Loc: []string{"query", "type_id"}, Msg: "type_id is a UUID"})
	}
	if len(issues) > 0 {
		httpx.WriteProblem(w, r, httpx.Invalid(issues...))
		return
	}
	rows, err := List(r.Context(), pool, blobs, kind, source, typeID)
	if err != nil {
		failed(w, r, err)
		return
	}
	answer(w, r, rows)
}

// given is s, or nil (SQL NULL) for "".
func given(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
