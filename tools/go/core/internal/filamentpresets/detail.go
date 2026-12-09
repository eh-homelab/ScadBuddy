package filamentpresets

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// Version is one of a preset's versions.
type Version struct {
	Version     int32      `json:"version"`
	SHA256      string     `json:"sha256"`
	MadeBy      *string    `json:"made_by"`
	MadeAt      jsonv.Time `json:"made_at"`
	FetchRunID  *string    `json:"fetch_run_id"`
	BBUpdatedAt *string    `json:"bb_updated_at"`
	// Commit is the version's commit in the presets' git repository, null until Python has
	// committed it; Message is the version's stored commit message, null when its commit uses
	// the default one (`preset_history.default_message`) (#9989).
	Commit  *string `json:"commit"`
	Message *string `json:"message"`
	// BaseID and BaseVersion are the pin the version was written with, null for a whole
	// version; Pulled is whether a pull from the base wrote it (#9990).
	BaseID      *int64 `json:"base_id"`
	BaseVersion *int32 `json:"base_version"`
	Pulled      bool   `json:"pulled"`
}

// Detail is one preset: its row, its versions newest first, the current version's
// document without credential keys (plan ruling R15), and the presets that fork it, by
// name. Document is nil and DocumentError names why when the document was not read.
// UsedByChoices and UsedByQuotes are how many remembered print choices and open order
// quotes name the preset, as the delete counts them (#10158, readUses).
type Detail struct {
	Row
	Versions      []Version `json:"versions"`
	Document      any       `json:"document"`
	DocumentError *string   `json:"document_error"`
	Forks         []ForkRow `json:"forks"`
	UsedByChoices int64     `json:"used_by_choices"`
	UsedByQuotes  int64     `json:"used_by_quotes"`
}

var errNoPreset = errors.New("no such filament preset")

// read is the preset's row, versions and forks, and with uses its uses (readUses), in one
// read-only snapshot: a Detail with no document, its row as stored (no fork state).
func read(ctx context.Context, pool *pgxpool.Pool, id int64, uses bool) (*Detail, error) {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	res, err := tx.Query(ctx, selectRows+` WHERE p.id = $1 AND p.deleted_at IS NULL`, id)
	if err != nil {
		return nil, err
	}
	rows, err := scanRows(res)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, errNoPreset
	}
	d := &Detail{Row: rows[0]}
	if d.Versions, err = readVersions(ctx, tx, id); err != nil {
		return nil, err
	}
	if d.Forks, err = readForks(ctx, tx, id); err != nil {
		return nil, err
	}
	if uses {
		if d.UsedByChoices, d.UsedByQuotes, err = readUses(ctx, tx, id); err != nil {
			return nil, err
		}
	}
	return d, nil
}

func readVersions(ctx context.Context, tx pgx.Tx, id int64) ([]Version, error) {
	res, err := tx.Query(ctx, `
		SELECT version, sha256, made_by, made_at, fetch_run_id::text, bb_updated_at, commit, message,
		       base_id, base_version, pulled
		FROM filament_preset_versions WHERE preset_id = $1 ORDER BY version DESC`, id)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	versions := []Version{}
	for res.Next() {
		var v Version
		if err := res.Scan(&v.Version, &v.SHA256, &v.MadeBy, &v.MadeAt, &v.FetchRunID, &v.BBUpdatedAt, &v.Commit, &v.Message,
			&v.BaseID, &v.BaseVersion, &v.Pulled); err != nil {
			return nil, err
		}
		versions = append(versions, v)
	}
	return versions, res.Err()
}

// readForks is the presets that pin preset id as their base, in the list's order. A deleted
// fork is left out.
func readForks(ctx context.Context, tx pgx.Tx, id int64) ([]ForkRow, error) {
	res, err := tx.Query(ctx, `
		SELECT f.id, f.name, f.base_version, f.base_version < p.version
		FROM filament_presets f JOIN filament_presets p ON p.id = f.base_id
		WHERE f.base_id = $1 AND f.deleted_at IS NULL ORDER BY lower(f.name), f.id`, id)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	forks := []ForkRow{}
	for res.Next() {
		var f ForkRow
		if err := res.Scan(&f.ID, &f.Name, &f.BaseVersion, &f.Behind); err != nil {
			return nil, err
		}
		f.Ref = ref(f.ID)
		forks = append(forks, f)
	}
	return forks, res.Err()
}

func serveDetail(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, blobs Blobs) {
	id, ok := presetID(r)
	if !ok {
		writeCode(w, r, presetNotFound)
		return
	}
	answerDetail(w, r, pool, blobs, id, http.StatusOK)
}

// answerDetail answers preset id's Detail with status, or its problem.
func answerDetail(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, blobs Blobs, id int64, status int) {
	detail, err := detailOf(r, pool, blobs, id)
	if errors.Is(err, errNoPreset) {
		writeCode(w, r, presetNotFound)
		return
	}
	if err != nil {
		failed(w, r, err)
		return
	}
	answerStatus(w, r, status, detail)
}

// detailOf is preset id's Detail, or errNoPreset. A document that was not read is a
// DocumentError, not an error, and a fork's base document that was not read is a
// ChangesError (withForkState).
func detailOf(r *http.Request, pool *pgxpool.Pool, blobs Blobs, id int64) (*Detail, error) {
	detail, err := read(r.Context(), pool, id, true)
	if err != nil {
		return nil, err
	}
	detail.Row = withForkState(r.Context(), blobs, []Row{detail.Row})[0]
	doc, code, err := readDocument(r.Context(), blobs, detail.blobKey)
	if code == "" && err != nil {
		return nil, err
	}
	if code != "" {
		logRead(r, code, err)
		detail.DocumentError = &code
	} else {
		detail.Document = StripCredentials(doc)
	}
	return detail, nil
}
