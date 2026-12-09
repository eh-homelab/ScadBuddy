package printgroups

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Statuses a copy reports.
const (
	StatusCompleted = "completed"
	StatusFailed    = "failed"
	StatusCancelled = "cancelled"
	StatusPrinting  = "printing"
	StatusQueued    = "queued"
	StatusUnknown   = "unknown"
)

const (
	// MaxCopies is the most copies one request reads, newest first.
	MaxCopies = 10000
	// OpenRunWindow is how long after its run was made a copy with no outcome counts as
	// printing; after it, its status is unknown.
	OpenRunWindow = 3 * 24 * time.Hour
)

// Cover is the image a copy's card shows: its output's thumbnail.
type Cover struct {
	Kind    string `json:"kind"`
	URL     string `json:"url"`
	FullURL string `json:"full_url"`
}

// Copy is one print of a group, or one print still queued, from ScadBuddy's own records.
// A fact the records lack is null, or the status unknown.
type Copy struct {
	ArchiveID     *int64     `json:"archive_id"`
	RunID         *string    `json:"run_id"`
	Subject       string     `json:"subject"`
	OutputID      *string    `json:"output_id"`
	Slug          *string    `json:"slug"`
	LibraryFileID *int64     `json:"library_file_id"`
	OutputName    *string    `json:"output_name"`
	Status        string     `json:"status"`
	Printer       *string    `json:"printer"`
	PrinterID     *int64     `json:"printer_id"`
	PrinterName   *string    `json:"printer_name"`
	StartedAt     *time.Time `json:"started_at"`
	EndedAt       *time.Time `json:"ended_at"`
	Seconds       *int64     `json:"seconds"`
	FilamentGrams *float64   `json:"filament_grams"`
	Cover         *Cover     `json:"cover"`

	// ID is unique over the copies of one read and names the same copy in every read
	// (`lan:<run>:<ord>`, `archive:<id>`, `send:<queue item>`, `wait:…`): what the copies'
	// cursor names, and the History page's key for the copy.
	ID string `json:"id"`
	// At orders the copies and dates them for the filters: the LAN start, else the run's
	// making, else when ScadBuddy first saw the archive or the send.
	At              time.Time `json:"-"`
	LibraryFileName *string   `json:"-"`
	LinkName        *string   `json:"-"`
	// QueueItemID is the queue item the owning link names, if any.
	QueueItemID *int64 `json:"-"`
}

func (c *Copy) subject() Subject {
	var s Subject
	if c.OutputID != nil {
		s.OutputID = *c.OutputID
	}
	if c.Slug != nil {
		s.Slug = *c.Slug
	}
	if c.LibraryFileID != nil {
		s.LibraryFileID = *c.LibraryFileID
	}
	return s
}

func (c *Copy) archive() int64 {
	if c.ArchiveID == nil {
		return 0
	}
	return *c.ArchiveID
}

// Filters narrow the copies read. Slug and LibraryFileID are a scope: the copies of a
// template's outputs (and the prints imported onto it) or of one library file. The rest
// narrow; with any of them set, no queued copy is read, unless Status is queued.
type Filters struct {
	Slug          string
	LibraryFileID int64
	Status        string
	PrinterID     *int64
	Printer       string
	From, To      *time.Time
	Q             string

	// group, when set, holds the read to one group's copies (the copies route).
	group *group
	// archived holds the read to the copies with an archive (the flat list).
	archived bool
	// after, when set, holds the read to the copies after that row in newest-first order.
	after *cursorAt
}

func (f Filters) narrowing() bool {
	return (f.Status != "" && f.Status != StatusQueued) || f.PrinterID != nil || f.Printer != "" ||
		f.From != nil || f.To != nil || f.Q != ""
}

// queued is whether the read takes the queued copies.
func (f Filters) queued() bool {
	return !f.archived && (f.Status == StatusQueued || !f.narrowing())
}

// group is the copies one key can name, for the SQL: a file key's subject, a family key's
// templates (the ids roots gives the key's root), a print key's archive. KeyOf then keeps
// the key's own copies of them.
type group struct {
	key   Key
	slugs []string
}

func groupOf(k Key, roots map[string]string) *group {
	g := &group{key: k}
	if k.Kind == KindFamily {
		for id, root := range roots {
			if root == k.ID {
				g.slugs = append(g.slugs, id)
			}
		}
		if _, ok := roots[k.ID]; !ok {
			g.slugs = append(g.slugs, k.ID)
		}
	}
	return g
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// copiesSQL reads every copy, newest first. Its CTEs:
//
//   - owner: each archive's owning link, by print_links.py _OWNER_ORDER.
//   - runs: each run's subject key (print_links' output:/library:/model:), outcome and
//     settle.
//   - lan: each LAN start of each run (result.lan, guarded as _LAN_JOBS guards it), with
//     the archive lan_print_archives records for it (the index
//     lan_print_archives_one_per_start keeps one per run and subtask).
//   - uses: what each start booked in the filament ledger (filament/prints.py runs_uses):
//     one use per slot, its print_ended when it has one.
//   - starts: each start's facts by orders/archives.py lan_facts, for that start alone.
//   - bb: the grams Bambuddy's usage rows booked per archive (ref_kind bb_usage).
//   - copies: the starts; the owned archives that are no start's (lan_print_archives
//     names none of them for a start's run and subtask; Bambuddy's queue: one run outcome
//     for each of its archives); and, when queued is true, the sends no link names and
//     the plates a run still waits to start.
//
// A link of an output whose row is gone is skipped, as GET /prints skips it.
const copiesSQL = `
WITH owner AS (
	SELECT DISTINCT ON (archive_id) subject, archive_id, matched_by, queue_item_id, printer_id, name, first_seen
	FROM print_links
	ORDER BY archive_id, (matched_by = 'import'), (subject LIKE 'library:%'), first_seen, subject, queue_item_id
),
runs AS (
	SELECT r.id, r.created_at, r.printer, r.status, r.result,
		CASE WHEN r.output_id LIKE 'library:%' OR r.output_id LIKE 'model:%' THEN r.output_id
			ELSE 'output:' || r.output_id END AS subject,
		o.outcome, o.settled_at
	FROM print_runs r LEFT JOIN print_outcomes o ON o.run_id = r.id
),
lan AS (
	SELECT r.id AS run_id, e.ord, jsonb_array_length(r.result->'lan') AS n, r.subject AS run_subject,
		r.created_at, r.printer, r.outcome, r.settled_at,
		e.x->>'subtask_name' AS subtask,
		CASE WHEN pg_input_is_valid(e.x->>'started_at', 'timestamptz') THEN (e.x->>'started_at')::timestamptz END AS started_at,
		e.x->>'ended' AS ended,
		CASE WHEN pg_input_is_valid(e.x->>'ended_at', 'timestamptz') THEN (e.x->>'ended_at')::timestamptz END AS ended_at,
		CASE WHEN jsonb_typeof(e.x->'grams_by_slot') = 'object' THEN
			(SELECT sum((g.v #>> '{}')::float8) FROM jsonb_each(e.x->'grams_by_slot') AS g(k, v)
			 WHERE jsonb_typeof(g.v) = 'number') END AS sliced_g,
		(SELECT min(a.archive_id) FROM lan_print_archives a
		 WHERE a.run_id = r.id AND a.subtask_name = e.x->>'subtask_name') AS archive_id
	FROM runs r CROSS JOIN LATERAL jsonb_array_elements(
		CASE WHEN jsonb_typeof(r.result->'lan') = 'array' THEN r.result->'lan' END) WITH ORDINALITY AS e(x, ord)
),
uses AS (
	SELECT l.run_id, l.ord, count(*) AS n_uses,
		bool_and(d.at IS NOT NULL AND d.data->>'basis' = 'sliced') AS all_applied,
		sum(-COALESCE(d.delta_g, 0)) FILTER (WHERE d.at IS NOT NULL) AS used_g,
		min(d.at) FILTER (WHERE d.data->>'ended' = 'report') AS timed_end
	FROM lan l
	JOIN filament_spool_events s ON s.kind = 'print_started' AND s.ref_kind = 'print_run'
		AND s.ref_id ~>=~ (l.run_id || '/' || l.subtask || '/') AND s.ref_id ~<~ (l.run_id || '/' || l.subtask || '0')
		AND strpos(substr(s.ref_id, length(l.run_id || '/' || l.subtask || '/') + 1), '/') = 0
	LEFT JOIN LATERAL (SELECT e.delta_g, e.at, e.data FROM filament_spool_events e
		WHERE e.spool_id = s.spool_id AND e.kind = 'print_ended' AND e.ref_kind = s.ref_kind AND e.ref_id = s.ref_id
		ORDER BY e.at LIMIT 1) d ON true
	WHERE l.subtask IS NOT NULL
	GROUP BY l.run_id, l.ord
),
starts AS (
	SELECT l.*, u.n_uses, u.all_applied, u.used_g,
		COALESCE(l.ended_at, u.timed_end, CASE WHEN l.ord = l.n THEN l.settled_at END) AS end_at,
		(l.ended = 'done' OR (l.ended IS NULL AND l.ord = l.n AND l.outcome = 'finished')) AS printed
	FROM lan l LEFT JOIN uses u ON u.run_id = l.run_id AND u.ord = l.ord
),
bb AS (
	SELECT data->>'bb_archive_id' AS archive, sum(-delta_g) AS grams
	FROM filament_spool_events
	WHERE ref_kind = 'bb_usage' AND kind = 'print_ended' AND jsonb_typeof(data->'bb_archive_id') = 'number'
	GROUP BY 1
),
copies AS (
	SELECT 'lan:' || s.run_id || ':' || s.ord AS id, s.archive_id, s.run_id,
		COALESCE(o.subject, s.run_subject) AS subject,
		CASE s.ended WHEN 'done' THEN 'completed' WHEN 'failed' THEN 'failed'
			WHEN 'cancelled' THEN 'cancelled' WHEN 'unknown' THEN 'unknown'
			ELSE CASE
				WHEN s.ord = s.n AND s.outcome IS NOT NULL THEN
					CASE s.outcome WHEN 'finished' THEN 'completed' WHEN 'failed' THEN 'failed'
						WHEN 'cancelled' THEN 'cancelled' ELSE 'unknown' END
				WHEN s.outcome IS NULL AND s.created_at > now() - make_interval(secs => $1) THEN 'printing'
				ELSE 'unknown' END
		END AS status,
		COALESCE(s.started_at, s.created_at) AS at,
		COALESCE(s.started_at, s.created_at) AS started_at,
		s.end_at AS ended_at,
		CASE WHEN s.started_at IS NOT NULL AND s.end_at >= s.started_at
			THEN round(extract(epoch FROM s.end_at - s.started_at))::bigint END AS seconds,
		CASE WHEN s.printed AND s.sliced_g IS NOT NULL THEN s.sliced_g
			WHEN s.n_uses > 0 AND s.all_applied THEN s.used_g END AS grams,
		s.printer, o.printer_id, o.name AS link_name, o.queue_item_id
	FROM starts s LEFT JOIN owner o ON o.archive_id = s.archive_id
	UNION ALL
	SELECT 'archive:' || o.archive_id, o.archive_id, r.id, o.subject,
		CASE
			WHEN r.outcome IS NOT NULL THEN
				CASE r.outcome WHEN 'finished' THEN 'completed' WHEN 'failed' THEN 'failed'
					WHEN 'cancelled' THEN 'cancelled' ELSE 'unknown' END
			WHEN r.id IS NOT NULL AND r.created_at > now() - make_interval(secs => $1) THEN 'printing'
			ELSE 'unknown' END,
		COALESCE(r.created_at, o.first_seen),
		COALESCE(r.created_at, o.first_seen),
		r.settled_at,
		NULL::bigint,
		bb.grams,
		r.printer, o.printer_id, o.name, o.queue_item_id
	FROM owner o
	LEFT JOIN lan_print_archives la ON la.archive_id = o.archive_id
	LEFT JOIN print_sends ps ON ps.queue_item_id = o.queue_item_id AND ps.subject = o.subject
	LEFT JOIN runs r ON r.id = COALESCE(la.run_id, ps.run_id)
	LEFT JOIN bb ON bb.archive = o.archive_id::text
	WHERE NOT EXISTS (SELECT 1 FROM starts s WHERE s.run_id = la.run_id AND s.subtask = la.subtask_name)
	UNION ALL
	SELECT 'send:' || ps.queue_item_id, NULL, ps.run_id, ps.subject, 'queued',
		ps.first_seen, NULL, NULL, NULL, NULL,
		r.printer, ps.printer_id, NULL, ps.queue_item_id
	FROM print_sends ps LEFT JOIN runs r ON r.id = ps.run_id
	WHERE $2 AND NOT ps.gone
		AND NOT EXISTS (SELECT 1 FROM print_links l WHERE l.queue_item_id = ps.queue_item_id AND l.subject = ps.subject)
	UNION ALL
	SELECT 'wait:' || r.id || ':' || w.list || ':' || w.n, NULL, r.id, r.subject, 'queued',
		r.created_at, NULL, NULL, NULL, NULL,
		r.printer, NULL, NULL, NULL::bigint
	FROM runs r CROSS JOIN LATERAL (
		SELECT 'lan' AS list, x.n FROM jsonb_array_elements(
			CASE WHEN jsonb_typeof(r.result->'lan_waiting') = 'array' THEN r.result->'lan_waiting' END) WITH ORDINALITY AS x(v, n)
		UNION ALL
		SELECT 'handed', x.n FROM jsonb_array_elements(
			CASE WHEN jsonb_typeof(r.result->'handed_waiting') = 'array' THEN r.result->'handed_waiting' END) WITH ORDINALITY AS x(v, n)
	) AS w
	WHERE $2 AND r.status <> 'failed' AND r.outcome IS NULL
		AND jsonb_typeof(r.result->'lan_stopped') IS DISTINCT FROM 'object'
)
SELECT c.id, c.archive_id, c.run_id, c.subject, c.status, c.at, c.started_at, c.ended_at, c.seconds, c.grams,
	COALESCE(c.printer, pb.id)::text, COALESCE(c.printer_id, p.bambuddy_printer_id), COALESCE(p.name, pb.name),
	out.output_id, COALESCE(out.slug, CASE WHEN c.subject LIKE 'model:%' THEN substr(c.subject, 7) END),
	lf_id.id, out.meta->>'name', lf.name, c.link_name, c.queue_item_id
FROM copies c
LEFT JOIN outputs out ON c.subject LIKE 'output:%' AND out.output_id = substr(c.subject, 8)
LEFT JOIN LATERAL (SELECT CASE WHEN c.subject ~ '^library:[0-9]{1,18}$' THEN substr(c.subject, 9)::bigint END AS id) lf_id ON true
LEFT JOIN library_files lf ON lf.id = lf_id.id
LEFT JOIN printers p ON p.id = c.printer
LEFT JOIN printers pb ON c.printer IS NULL AND pb.bambuddy_printer_id = c.printer_id
WHERE (c.subject NOT LIKE 'output:%' OR out.output_id IS NOT NULL)`

// readCopies is the copies the filters keep, newest first, at most max; capped is true
// when there were more.
func readCopies(ctx context.Context, q querier, f Filters, max int) (copies []Copy, capped bool, err error) {
	args := []any{OpenRunWindow.Seconds(), f.queued()}
	arg := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	var where strings.Builder
	where.WriteString(copiesSQL)
	if f.Slug != "" {
		p := arg(f.Slug)
		fmt.Fprintf(&where, " AND (out.slug = %s OR c.subject = 'model:' || %s)", p, p)
	}
	if f.LibraryFileID != 0 {
		fmt.Fprintf(&where, " AND c.subject = %s", arg("library:"+strconv.FormatInt(f.LibraryFileID, 10)))
	}
	if g := f.group; g != nil {
		switch g.key.Kind {
		case KindOutput:
			fmt.Fprintf(&where, " AND c.subject = %s", arg("output:"+g.key.ID))
		case KindLibrary:
			id, err := strconv.ParseInt(g.key.ID, 10, 64)
			if err != nil {
				return nil, false, err
			}
			fmt.Fprintf(&where, " AND lf_id.id = %s", arg(id))
		case KindPrint:
			id, err := strconv.ParseInt(g.key.ID, 10, 64)
			if err != nil {
				return nil, false, err
			}
			fmt.Fprintf(&where, " AND c.archive_id = %s", arg(id))
		case KindFamily:
			where.WriteString(" AND COALESCE(out.slug, CASE WHEN c.subject LIKE 'model:%' THEN substr(c.subject, 7) END) = ANY(" +
				arg(g.slugs) + ")")
		}
	}
	if f.Status != "" {
		fmt.Fprintf(&where, " AND c.status = %s", arg(f.Status))
	}
	if f.PrinterID != nil {
		fmt.Fprintf(&where, " AND COALESCE(c.printer_id, p.bambuddy_printer_id) = %s", arg(*f.PrinterID))
	}
	if f.Printer != "" {
		fmt.Fprintf(&where, " AND COALESCE(c.printer, pb.id) = %s::uuid", arg(f.Printer))
	}
	if f.From != nil {
		fmt.Fprintf(&where, " AND c.at >= %s", arg(*f.From))
	}
	if f.To != nil {
		fmt.Fprintf(&where, " AND c.at < %s", arg(*f.To))
	}
	if f.Q != "" {
		p := arg("%" + likeEscape(f.Q) + "%")
		fmt.Fprintf(&where, " AND (out.meta->>'name' ILIKE %[1]s OR out.slug ILIKE %[1]s OR out.params::text ILIKE %[1]s"+
			" OR c.link_name ILIKE %[1]s OR lf.name ILIKE %[1]s)", p)
	}
	if f.archived {
		where.WriteString(" AND c.archive_id IS NOT NULL")
	}
	if f.after != nil {
		at, err := time.Parse(time.RFC3339Nano, f.after.At)
		if err != nil {
			return nil, false, err
		}
		pAt, pID := arg(at), arg(f.after.ID)
		fmt.Fprintf(&where, " AND (c.at < %[1]s OR (c.at = %[1]s AND c.id > %[2]s))", pAt, pID)
	}
	fmt.Fprintf(&where, " ORDER BY c.at DESC, c.id LIMIT %s", arg(max+1))

	rows, err := q.Query(ctx, where.String(), args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var c Copy
		if err := rows.Scan(&c.ID, &c.ArchiveID, &c.RunID, &c.Subject, &c.Status, &c.At, &c.StartedAt, &c.EndedAt,
			&c.Seconds, &c.FilamentGrams, &c.Printer, &c.PrinterID, &c.PrinterName,
			&c.OutputID, &c.Slug, &c.LibraryFileID, &c.OutputName, &c.LibraryFileName, &c.LinkName,
			&c.QueueItemID); err != nil {
			return nil, false, err
		}
		if c.OutputID != nil {
			url := "/api/v1/outputs/" + *c.OutputID + "/thumbnail"
			c.Cover = &Cover{Kind: "thumbnail", URL: url, FullURL: url}
		}
		copies = append(copies, c)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if len(copies) > max {
		return copies[:max], true, nil
	}
	return copies, false, nil
}

// likeEscape makes s match itself in ILIKE, whose escape character is the backslash.
func likeEscape(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// Families are the template families of mine (templates with origin mine): each template's
// upstream, and the templates whose model.json Postgres could not store (meta null with a
// meta_error), each its own root here since its upstream is not in the row.
type Families struct {
	Roots      map[string]string
	Unreadable int
}

func readFamilies(ctx context.Context, q querier) (Families, error) {
	rows, err := q.Query(ctx, `SELECT template_id,
			CASE WHEN jsonb_typeof(meta->'upstream'->'id') = 'string' THEN meta->'upstream'->>'id' END,
			meta IS NULL AND meta_error IS NOT NULL
		FROM templates WHERE origin = 'mine'`)
	if err != nil {
		return Families{}, err
	}
	defer rows.Close()
	upstreams := map[string]string{}
	unreadable := 0
	for rows.Next() {
		var id string
		var up *string
		var bad bool
		if err := rows.Scan(&id, &up, &bad); err != nil {
			return Families{}, err
		}
		if bad {
			unreadable++
		}
		if up != nil && *up != "" {
			upstreams[id] = *up
		}
	}
	if err := rows.Err(); err != nil {
		return Families{}, err
	}
	return Families{Roots: Roots(upstreams), Unreadable: unreadable}, nil
}

// templateNames are the names of the templates ids names that have a row.
func templateNames(ctx context.Context, q querier, ids []string) (map[string]string, error) {
	names := map[string]string{}
	if len(ids) == 0 {
		return names, nil
	}
	rows, err := q.Query(ctx, `SELECT template_id, name FROM templates WHERE template_id = ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			return nil, err
		}
		names[id] = name
	}
	return names, rows.Err()
}
