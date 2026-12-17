-- #7329: print recordings for the prints before the report write kept them, so their
-- footage can be played back and the retention sweep (#7333) counts it in use. Only printers
-- with camera footage get any, and only prints that end (or, with no known end, start) at
-- most a day before the printer's first segment. Rows are `source` 'backfill'. A file run
-- again adds nothing: every insert skips a row that is there.
--
-- Sources, best first, each with the printer it ran on:
--   1. ScadBuddy's LAN starts (`print_runs.result.lan`): the start, its `ended_at`, else
--      the run's settle (`print_outcomes.settled_at`) for the run's last start.
--   2. The rack's settled prints (`rack_nozzle_prints`, one per archive or LAN job):
--      `settled_at - print_seconds` to `settled_at`; the printer from the LAN job's run, or
--      the Bambuddy printer `print_links` names for the archive.
--   3. The print watcher's records of jobs started elsewhere (`print_lan_imports`): a start.
-- Records of one printer whose starts lie within 15 minutes of the first one's are one
-- print. An end no record holds is the printer's next print's start, at most 24 hours after
-- the start, with `end_state` 'UNKNOWN'. The printer's last print stays open when its
-- stored report still runs that job.
DO $$
DECLARE
    c record;
    g record;
    cur_printer uuid;
    cur_start timestamptz;
    cur_end timestamptz;
    cur_sub text;
    cur_runs text[];
    cur_archives text[];
BEGIN
    CREATE TEMP TABLE backfill_cand ON COMMIT DROP AS
    WITH first_segment AS (
        SELECT p.id AS printer_id,
            (SELECT s.started_at FROM camera_segments s WHERE s.printer_id = p.id
             ORDER BY s.started_at LIMIT 1) AS first_at
        FROM printers p
    ),
    lan AS (
        SELECT r.printer AS printer_id, e.x->>'subtask_name' AS subtask,
            (e.x->>'started_at')::timestamptz AS started_at,
            COALESCE(
                CASE WHEN pg_input_is_valid(e.x->>'ended_at', 'timestamptz')
                    THEN (e.x->>'ended_at')::timestamptz END,
                CASE WHEN e.ord = jsonb_array_length(r.result->'lan') THEN o.settled_at END
            ) AS ended_at,
            r.id AS run_id, NULL::text AS archive_id, 1 AS rank
        FROM print_runs r
        LEFT JOIN print_outcomes o ON o.run_id = r.id
        CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(r.result->'lan') = 'array' THEN r.result->'lan' END)
            WITH ORDINALITY AS e(x, ord)
        WHERE r.printer IS NOT NULL
          AND pg_input_is_valid(e.x->>'started_at', 'timestamptz')
    ),
    rack AS (
        SELECT COALESCE(run.printer, bb.id) AS printer_id,
            COALESCE(k.lan_subtask, link.name, '') AS subtask,
            k.settled_at - make_interval(secs => k.print_seconds) AS started_at,
            k.settled_at AS ended_at,
            k.lan_run_id AS run_id, k.archive_id::text AS archive_id, 2 AS rank
        FROM (SELECT DISTINCT ON (archive_id, lan_run_id, lan_subtask)
                  archive_id, lan_run_id, lan_subtask, settled_at, print_seconds
              FROM rack_nozzle_prints
              WHERE print_seconds IS NOT NULL AND print_seconds >= 0
              ORDER BY archive_id, lan_run_id, lan_subtask, settled_at) AS k
        LEFT JOIN print_runs run ON run.id = k.lan_run_id
        LEFT JOIN LATERAL (SELECT l.printer_id, l.name FROM print_links l
                           WHERE l.archive_id = k.archive_id
                           ORDER BY l.first_seen LIMIT 1) AS link ON true
        LEFT JOIN printers bb ON bb.bambuddy_printer_id = link.printer_id
            AND bb.kind = 'physical'
    ),
    imports AS (
        SELECT printer AS printer_id, subtask_name AS subtask, started_at,
            NULL::timestamptz AS ended_at, NULL::text AS run_id, NULL::text AS archive_id,
            3 AS rank
        FROM print_lan_imports WHERE printer IS NOT NULL
    )
    SELECT a.* FROM (
        SELECT * FROM lan UNION ALL SELECT * FROM rack UNION ALL SELECT * FROM imports
    ) AS a
    JOIN first_segment f ON f.printer_id = a.printer_id AND f.first_at IS NOT NULL
    WHERE a.printer_id IS NOT NULL
      AND a.started_at <= now()
      AND COALESCE(a.ended_at, a.started_at) >= f.first_at - interval '1 day';

    CREATE TEMP TABLE backfill_group (
        printer_id uuid, started_at timestamptz, ended_at timestamptz, subtask text,
        runs text[], archives text[]
    ) ON COMMIT DROP;

    FOR c IN SELECT * FROM backfill_cand ORDER BY printer_id, started_at, rank LOOP
        IF cur_printer IS DISTINCT FROM c.printer_id
            OR c.started_at > cur_start + interval '15 minutes' THEN
            IF cur_printer IS NOT NULL THEN
                INSERT INTO backfill_group
                VALUES (cur_printer, cur_start, cur_end, cur_sub, cur_runs, cur_archives);
            END IF;
            cur_printer := c.printer_id;
            cur_start := c.started_at;
            cur_end := c.ended_at;
            cur_sub := c.subtask;
            cur_runs := '{}';
            cur_archives := '{}';
        ELSE
            cur_end := COALESCE(cur_end, c.ended_at);
            IF COALESCE(cur_sub, '') = '' THEN
                cur_sub := c.subtask;
            END IF;
        END IF;
        IF c.run_id IS NOT NULL AND NOT c.run_id = ANY (cur_runs) THEN
            cur_runs := cur_runs || c.run_id;
        END IF;
        IF c.archive_id IS NOT NULL AND NOT c.archive_id = ANY (cur_archives) THEN
            cur_archives := cur_archives || c.archive_id;
        END IF;
    END LOOP;
    IF cur_printer IS NOT NULL THEN
        INSERT INTO backfill_group
        VALUES (cur_printer, cur_start, cur_end, cur_sub, cur_runs, cur_archives);
    END IF;

    FOR g IN
        SELECT b.*,
            lead(b.started_at) OVER (PARTITION BY b.printer_id ORDER BY b.started_at) AS next_start,
            rep.running_subtask
        FROM backfill_group b
        LEFT JOIN printer_reports rep ON rep.printer_id = b.printer_id
    LOOP
        DECLARE
            rec_id uuid;
            known boolean := g.ended_at IS NOT NULL AND g.ended_at >= g.started_at;
            open_ boolean := g.ended_at IS NULL AND g.next_start IS NULL
                AND g.running_subtask IS NOT NULL AND g.running_subtask = g.subtask;
            ends timestamptz;
        BEGIN
            ends := CASE
                WHEN open_ THEN NULL
                WHEN known THEN g.ended_at
                ELSE LEAST(COALESCE(g.next_start, 'infinity'), g.started_at + interval '24 hours', now())
            END;
            IF ends IS NOT NULL AND ends < g.started_at THEN
                ends := g.started_at;
            END IF;
            INSERT INTO print_recordings
                (printer_id, started_at, ended_at, end_state, subtask_name, source)
            VALUES (g.printer_id, g.started_at, ends,
                CASE WHEN open_ THEN NULL WHEN known THEN 'BACKFILLED' ELSE 'UNKNOWN' END,
                left(COALESCE(g.subtask, ''), 500), 'backfill')
            ON CONFLICT DO NOTHING
            RETURNING id INTO rec_id;
            IF rec_id IS NOT NULL THEN
                INSERT INTO print_recording_links (recording_id, kind, ref)
                SELECT rec_id, 'print_run', r FROM unnest(g.runs) AS r
                UNION
                SELECT rec_id, 'archive', a FROM unnest(g.archives) AS a
                UNION
                SELECT rec_id, 'order_attempt', f.id FROM order_item_fulfilments f
                WHERE f.print_run_id = ANY (g.runs)
                UNION
                SELECT rec_id, 'archive', l.archive_id::text FROM lan_print_archives l
                WHERE l.run_id = ANY (g.runs) AND l.subtask_name = g.subtask
                ON CONFLICT DO NOTHING;
            END IF;
        END;
    END LOOP;
END
$$;
