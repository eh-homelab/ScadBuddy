package librarysearch

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// norm is the SQL of a text as the search compares it: lower(), each run of separators one
// space (Python's library_listing.py search_library splits on the same set), trimmed.
func norm(x string) string {
	return `btrim(regexp_replace(lower(` + x + `), '[[:space:]_.()\[\]-]+', ' ', 'g'))`
}

// fuzzyMin is the least word_similarity a fuzzy match needs, pg_trgm's default
// word_similarity_threshold, which the candidates' `<%` uses.
const fuzzyMin = 0.6

// searchSQL ranks the native library's files. Each word must match a field: as a word
// prefix (1.0), a substring (0.7) or, from 3 characters, by word_similarity (0.6 times it).
// A word's score is its best field's weight times that (name 1.0, model 0.8, path 0.6,
// tags 0.5; a tie goes to the earlier field), and `how` records which, for the spans. The
// score is the words' mean plus a quarter of the name's similarity to the whole query,
// rounded to 6 places so that the cursor compares it exactly. Ties go to the newer
// updated_at, then the higher print count, then the higher id. `base` is materialized so
// that only the candidates are scored: inlined, the planner scored every file of the
// library first and dropped the ones no word matched after.
var searchSQL = fmt.Sprintf(`
WITH RECURSIVE
words AS (
	SELECT w, ord, '%%' || replace(replace(w, '\', '\\'), '%%', '\%%') || '%%' AS pat
	FROM unnest($1::text[]) WITH ORDINALITY AS u(w, ord)
),
tree AS (
	SELECT id, ARRAY[id] AS ids, ARRAY[name] AS names FROM library_folders WHERE parent_id IS NULL
	UNION ALL
	SELECT c.id, t.ids || c.id, t.names || c.name
	FROM library_folders c JOIN tree t ON c.parent_id = t.id
	WHERE c.id <> ALL (t.ids)
),
named AS (
	SELECT f.id FROM words w
	JOIN LATERAL (
		SELECT f.id FROM library_files f WHERE lower(f.name) LIKE w.pat OR w.w <%% lower(f.name)
	) f ON true
),
foldered AS (
	SELECT f.id FROM words w
	JOIN LATERAL (
		SELECT d.id FROM library_folders d WHERE lower(d.name) LIKE w.pat OR w.w <%% lower(d.name)
	) d ON true
	JOIN tree t ON d.id = ANY (t.ids)
	JOIN library_files f ON f.folder_id = t.id
),
model_tags AS (
	SELECT m.template_id, m.name, m.meta,
		ARRAY(SELECT x FROM jsonb_array_elements_text(
			CASE WHEN jsonb_typeof(m.meta -> 'tags') = 'array' THEN m.meta -> 'tags' ELSE '[]'::jsonb END
		) WITH ORDINALITY AS e(x, o) ORDER BY o) AS tags
	FROM templates m
),
hit_models AS (
	SELECT DISTINCT m.template_id FROM model_tags m, words w
	WHERE strpos(%[1]s, w.w) > 0
		OR (char_length(w.w) >= 3 AND word_similarity(w.w, %[1]s) >= %[2]v)
),
modelled AS (
	SELECT f.id FROM hit_models h JOIN outputs o ON o.slug = h.template_id
	JOIN library_files f ON f.output_id = o.output_id
	UNION
	SELECT f.id FROM hit_models h JOIN outputs o ON o.slug = h.template_id
	JOIN library_files f ON f.print_subject = o.output_id
	UNION
	SELECT a.library_file_id FROM hit_models h
	JOIN library_file_associations a ON a.target = 'model:' || h.template_id
),
base AS MATERIALIZED (
	SELECT f.id, f.name, f.folder_id, f.size, f.sha256, f.created_at, f.updated_at, f.has_thumbnail,
		f.output_id, f.print_subject IS NOT NULL AS per_print, f.deleted_at IS NOT NULL AS trashed,
		ft.file_type, coalesce(t.ids, '{}') AS folder_ids, coalesce(t.names, '{}') AS folder_names,
		m.slug, m.mname, coalesce(m.tags, '{}') AS tags
	FROM library_files f
	CROSS JOIN LATERAL (SELECT CASE
		WHEN lower(f.name) LIKE '%%.gcode.3mf' THEN 'gcode.3mf'
		WHEN f.name LIKE '%%.%%' THEN substring(lower(f.name) from '[^.]*$')
		ELSE '' END AS file_type) ft
	LEFT JOIN tree t ON t.id = f.folder_id
	LEFT JOIN LATERAL (
		SELECT x.slug, mt.name AS mname, mt.tags
		FROM (
			SELECT o.slug, 1 AS pref, NULL::timestamptz AS at FROM outputs o WHERE o.output_id = f.output_id
			UNION ALL
			SELECT o.slug, 2, NULL FROM outputs o WHERE o.output_id = f.print_subject
			UNION ALL
			SELECT substr(a.target, 7), 3, a.created_at FROM library_file_associations a
			WHERE a.library_file_id = f.id AND a.target LIKE 'model:%%'
		) x
		LEFT JOIN model_tags mt ON mt.template_id = x.slug
		ORDER BY x.pref, x.at, x.slug
		LIMIT 1
	) m ON true
	WHERE f.id IN (SELECT id FROM named UNION SELECT id FROM foldered UNION SELECT id FROM modelled)
		AND ($4::boolean OR f.deleted_at IS NULL)
		AND ($5::bigint IS NULL OR $5::bigint = ANY (t.ids))
		AND (cardinality($6::text[]) = 0 OR ft.file_type = ANY ($6::text[]))
),
texts AS (
	SELECT b.*, %[3]s AS n_name, %[4]s AS n_model, %[5]s AS n_path, %[6]s AS n_tags FROM base b
),
scored AS (
	SELECT x.*, p.how, round((p.total / $3::int + 0.25 * similarity($2::text, x.n_name))::numeric, 6) AS score
	FROM texts x
	CROSS JOIN LATERAL (
		SELECT jsonb_agg(jsonb_build_array(b.field, b.kind) ORDER BY w.ord) AS how,
			sum(b.score) AS total, count(b.field) AS matched
		FROM words w
		LEFT JOIN LATERAL (
			SELECT f.field, k.kind, f.weight * k.base AS score
			FROM (VALUES ('name', 1.0::float8, 1, x.n_name), ('model', 0.8::float8, 2, x.n_model),
				('path', 0.6::float8, 3, x.n_path), ('tags', 0.5::float8, 4, x.n_tags)) AS f(field, weight, ord, t)
			CROSS JOIN LATERAL (SELECT word_similarity(w.w, f.t)::float8 AS ws) s
			CROSS JOIN LATERAL (SELECT
				CASE WHEN strpos(' ' || f.t, ' ' || w.w) > 0 THEN 'prefix'
					WHEN strpos(f.t, w.w) > 0 THEN 'substring'
					WHEN char_length(w.w) >= 3 AND s.ws >= %[2]v THEN 'fuzzy' END AS kind,
				CASE WHEN strpos(' ' || f.t, ' ' || w.w) > 0 THEN 1.0::float8
					WHEN strpos(f.t, w.w) > 0 THEN 0.7::float8
					WHEN char_length(w.w) >= 3 AND s.ws >= %[2]v THEN 0.6 * s.ws END AS base) k
			WHERE coalesce(f.t, '') <> '' AND k.kind IS NOT NULL
			ORDER BY f.weight * k.base DESC, f.ord
			LIMIT 1
		) b ON true
	) p
	WHERE p.matched = $3::int
),
counted AS (
	SELECT s.*,
		(SELECT count(*) FROM print_runs r WHERE r.output_id = 'library:' || s.id AND r.status = 'succeeded')
		+ (SELECT count(*) FROM print_links l LEFT JOIN print_sends ps ON ps.queue_item_id = l.queue_item_id
			WHERE l.subject = 'library:' || s.id AND ps.run_id IS NULL) AS print_count
	FROM scored s
)
SELECT c.id, c.name, lower(c.name), c.file_type, c.folder_id, c.folder_ids, c.folder_names,
	ARRAY(SELECT lower(n) FROM unnest(c.folder_names) WITH ORDINALITY AS u(n, o) ORDER BY o),
	c.size, c.sha256, c.created_at, c.updated_at, c.has_thumbnail, c.output_id, c.per_print, c.trashed,
	c.print_count, c.slug, c.mname, lower(c.mname), c.tags,
	ARRAY(SELECT lower(g) FROM unnest(c.tags) WITH ORDINALITY AS u(g, o) ORDER BY o),
	c.score::text, c.score::float8, c.how::text,
	(SELECT count(*) FROM library_files o WHERE o.sha256 = c.sha256 AND o.id <> c.id AND o.deleted_at IS NULL),
	ARRAY(SELECT o.id FROM library_files o WHERE o.sha256 = c.sha256 AND o.id <> c.id AND o.deleted_at IS NULL
		ORDER BY o.id LIMIT %[7]d)
FROM counted c
WHERE ($7::boolean IS NULL OR (c.print_count > 0) = $7::boolean)
	AND ($8::numeric IS NULL OR (c.score, c.updated_at, c.print_count, c.id)
		< ($8::numeric, $9::timestamptz, $10::bigint, $11::bigint))
ORDER BY c.score DESC, c.updated_at DESC, c.print_count DESC, c.id DESC
LIMIT $12::int`,
	norm(`m.name || ' ' || array_to_string(m.tags, ' ')`), fuzzyMin,
	norm("b.name"), norm("b.mname"), norm(`array_to_string(b.folder_names, ' ')`), norm(`array_to_string(b.tags, ' ')`),
	CopyIDsMax)

// found is a hit and the exact text of its score, for the cursor.
type found struct {
	Hit
	scoreText string
}

// lowered is text lowered by the database, as the fields are, split into words.
func lowered(ctx context.Context, pool *pgxpool.Pool, text string) ([]string, error) {
	var low string
	if err := pool.QueryRow(ctx, `SELECT lower($1::text)`, text).Scan(&low); err != nil {
		return nil, err
	}
	return splitWords(low), nil
}

func folderExists(ctx context.Context, pool *pgxpool.Pool, id int64) (bool, error) {
	var found bool
	err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM library_folders WHERE id = $1)`, id).Scan(&found)
	return found, err
}

// find is one page of q's hits, and whether more follow.
func find(ctx context.Context, pool *pgxpool.Pool, q Query) ([]found, bool, error) {
	types := q.Types
	if types == nil {
		types = []string{}
	}
	var cs *string
	var cu *time.Time
	var cp, ci *int64
	if q.After != nil {
		cs, cu, cp, ci = &q.After.Score, &q.After.UpdatedAt, &q.After.PrintCount, &q.After.ID
	}
	rows, err := pool.Query(ctx, searchSQL, q.Words, strings.Join(q.Words, " "), len(q.Words),
		q.IncludeTrash, q.FolderID, types, q.Printed, cs, cu, cp, ci, q.Limit+1)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var out []found
	for rows.Next() {
		var (
			h                         found
			lowName                   string
			folderIDs                 []int64
			folderNames, lowFolders   []string
			slug, modelName, lowModel *string
			tags, lowTags             []string
			how                       string
		)
		if err := rows.Scan(&h.ID, &h.Name, &lowName, &h.FileType, &h.FolderID, &folderIDs, &folderNames,
			&lowFolders, &h.Size, &h.SHA256, &h.CreatedAt, &h.UpdatedAt, &h.HasThumbnail, &h.OutputID,
			&h.PerPrint, &h.Trashed, &h.PrintCount, &slug, &modelName, &lowModel, &tags, &lowTags,
			&h.scoreText, &h.Score, &how, &h.Copies, &h.CopyIDs); err != nil {
			return nil, false, err
		}
		h.Sliced = h.FileType == "gcode.3mf"
		h.FolderPath = make([]Folder, 0, len(folderIDs))
		for i, id := range folderIDs {
			h.FolderPath = append(h.FolderPath, Folder{ID: id, Name: folderNames[i]})
		}
		if h.CopyIDs == nil {
			h.CopyIDs = []int64{}
		}
		fields := Fields{Name: []Text{{h.Name, lowName}}}
		if slug != nil {
			h.Model = &Model{Slug: *slug, Name: modelName, Tags: tags}
			if h.Model.Tags == nil {
				h.Model.Tags = []string{}
			}
			if modelName != nil {
				fields.Model = []Text{{*modelName, deref(lowModel)}}
			}
			fields.Tags = texts(tags, lowTags)
		}
		fields.Path = texts(folderNames, lowFolders)
		var scored [][2]string
		if err := json.Unmarshal([]byte(how), &scored); err != nil {
			return nil, false, errors.New("library search: the database's match record is not [field, kind] pairs")
		}
		h.Matches = Spans(q.Words, scored, fields)
		out = append(out, h)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if len(out) > q.Limit {
		return out[:q.Limit], true, nil
	}
	return out, false, nil
}

func texts(shown, low []string) []Text {
	out := make([]Text, len(shown))
	for i := range shown {
		out[i] = Text{Shown: shown[i]}
		if i < len(low) {
			out[i].Lower = low[i]
		}
	}
	return out
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
