package camerafootage

import (
	"context"
	"log/slog"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
)

// OrphanAge is how old an object with no index row must be, by its start and by its last
// write, before the orphan pass deletes it: a recorder uploads a segment before it indexes it
// (spec §6.3), and an upload's index follows within seconds while the API answers.
const OrphanAge = 24 * time.Hour

// segmentTail is the end of a segment key, uploads.object_key's
// camera/<printer>/<yyyy>/<mm>/<dd>/<HHMMSS.ffffff>.mp4, whatever the prefix before it.
var segmentTail = regexp.MustCompile(`(?:^|/)camera/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/` +
	`(\d{4}/\d{2}/\d{2}/\d{6}\.\d{6})\.mp4$`)

// segmentStart is a segment key's start as the key says it.
func segmentStart(key string) (time.Time, bool) {
	m := segmentTail.FindStringSubmatch(key)
	if m == nil {
		return time.Time{}, false
	}
	at, err := time.ParseInLocation("2006/01/02/150405.000000", m[1], time.UTC)
	return at, err == nil
}

// Orphans is one orphan pass: the recorder lists the camera folder a page at a time, and each
// segment object that started and was last written more than OrphanAge ago and has no index
// row is deleted (spec §6.3, §6.6). Such an object is a recorder's upload whose index never
// came (it died between the two), or a segment of a deleted printer, whose rows went with it.
func (s *Sweep) Orphans(ctx context.Context) (Orphans, error) {
	var out Orphans
	now := s.now()
	stop := now.Add(s.budget())
	// clockMargin, as the footage pass keeps it: the recorder refuses the whole batch if one key
	// is younger than its own MIN_AGE_S, by a clock that may run a little ahead of core's.
	old := now.Add(-OrphanAge - clockMargin)
	m := s.instruments()
	after := ""
	for s.now().Before(stop) {
		heartbeat(ctx, out)
		page, err := s.Recorder.List(ctx, after)
		if err != nil {
			return out, err
		}
		out.Listed += int64(len(page.Objects))
		var candidates []string
		sizes := map[string]int64{}
		for _, o := range page.Objects {
			start, ok := segmentStart(o.Key)
			if ok && start.Before(old) && o.Modified.Before(old) {
				candidates = append(candidates, o.Key)
				sizes[o.Key] = o.Bytes
			}
		}
		if len(candidates) > 0 {
			rows, err := s.Pool.Query(ctx, `SELECT object_key FROM camera_segments WHERE object_key = ANY($1)`, candidates)
			if err != nil {
				return out, err
			}
			indexed, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				return out, err
			}
			known := make(map[string]bool, len(indexed))
			for _, k := range indexed {
				known[k] = true
			}
			var orphans []string
			for _, k := range candidates {
				if !known[k] {
					orphans = append(orphans, k)
				}
			}
			out.Found += int64(len(orphans))
			add(ctx, m.found, int64(len(orphans)))
			if len(orphans) > 0 {
				// Each recorder call may take callTries times callTimeout, so the pass beats
				// before each one, not once a page.
				heartbeat(ctx, out)
				answer, err := s.Recorder.Delete(ctx, orphans)
				if err != nil {
					return out, err
				}
				var bytes int64
				for _, k := range answer.Deleted {
					bytes += sizes[k]
				}
				out.Deleted += int64(len(answer.Deleted))
				out.Bytes += bytes
				add(ctx, m.orphans, int64(len(answer.Deleted)))
				add(ctx, m.orphanBytes, bytes)
			}
		}
		if page.Next == nil {
			break
		}
		after = *page.Next
	}
	if out.Found > 0 {
		slog.InfoContext(ctx, "camera orphans deleted", "listed", out.Listed, "found", out.Found,
			"deleted", out.Deleted, "bytes", out.Bytes)
	}
	return out, nil
}
