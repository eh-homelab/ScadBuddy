package printgroups

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strconv"
	"time"
)

// Group is one stack: the copies of one file or of one template family.
type Group struct {
	Key           string  `json:"key"`
	Level         Level   `json:"level"`
	Name          string  `json:"name"`
	Slug          *string `json:"slug"`
	OutputID      *string `json:"output_id"`
	LibraryFileID *int64  `json:"library_file_id"`
	// Cover is the newest copy's that has one.
	Cover           *Cover         `json:"cover"`
	NewestArchiveID *int64         `json:"newest_archive_id"`
	NewestAt        time.Time      `json:"newest_at"`
	Counts          Counts         `json:"counts"`
	Printers        []GroupPrinter `json:"printers"`
	// CountedAll is false when the read stopped at MaxCopies: the counts are then of the
	// newest copies only.
	CountedAll bool `json:"counted_all"`
}

// Counts are a group's copies by status, and what its copies report.
type Counts struct {
	Total     int `json:"total"`
	Done      int `json:"done"`
	Failed    int `json:"failed"`
	Cancelled int `json:"cancelled"`
	Printing  int `json:"printing"`
	Queued    int `json:"queued"`
	Unknown   int `json:"unknown"`
	// SuccessPercent is done / (done + failed + cancelled), to one decimal; unknown copies
	// are left out. Null with none of those.
	SuccessPercent *float64 `json:"success_percent"`
	// AverageSeconds is the mean of the done copies that report seconds.
	AverageSeconds *int64 `json:"average_seconds"`
	// FilamentGrams is the sum over the copies that report grams; null when none does.
	FilamentGrams *float64 `json:"filament_grams"`
}

// GroupPrinter is one printer's share of a group's copies (queued copies left out).
type GroupPrinter struct {
	Printer     *string `json:"printer"`
	PrinterID   *int64  `json:"printer_id"`
	PrinterName *string `json:"printer_name"`
	Done        int     `json:"done"`
	Failed      int     `json:"failed"`
	Printing    bool    `json:"printing"`
}

// Page is a page of groups, or of a group's copies.
type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"next_cursor"`
}

type bucket struct {
	key    Key
	copies []Copy // newest first
}

// sortCopies orders copies newest first, then by ID.
func sortCopies(copies []Copy) {
	slices.SortStableFunc(copies, func(a, b Copy) int {
		if c := b.At.Compare(a.At); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
}

// groupCopies gathers copies into groups by KeyOf, each group's copies newest first, the
// groups by their newest copy, newest first, then by key. A copy in no group is left out.
func groupCopies(copies []Copy, by Level, roots map[string]string) []*bucket {
	sorted := slices.Clone(copies)
	sortCopies(sorted)
	found := map[string]*bucket{}
	var out []*bucket
	for _, c := range sorted {
		raw := KeyOf(by, c.subject(), c.archive(), roots)
		if raw == "" {
			continue
		}
		b := found[raw]
		if b == nil {
			key, err := ParseKey(raw)
			if err != nil {
				continue
			}
			b = &bucket{key: key}
			found[raw] = b
			out = append(out, b)
		}
		b.copies = append(b.copies, c)
	}
	slices.SortStableFunc(out, func(a, b *bucket) int {
		if c := b.copies[0].At.Compare(a.copies[0].At); c != 0 {
			return c
		}
		return cmp.Compare(a.key.String(), b.key.String())
	})
	return out
}

// buildGroup is a bucket's row. names are the family roots' template names; a root with
// none is named by its id.
func buildGroup(b *bucket, by Level, names map[string]string, countedAll bool) Group {
	g := Group{
		Key:        b.key.String(),
		Level:      by,
		NewestAt:   b.copies[0].At,
		CountedAll: countedAll,
		Printers:   []GroupPrinter{},
	}
	first := func(pick func(*Copy) *string) *string {
		for i := range b.copies {
			if v := pick(&b.copies[i]); v != nil && *v != "" {
				return v
			}
		}
		return nil
	}
	var name *string
	switch b.key.Kind {
	case KindFamily:
		g.Slug = ptrTo(b.key.ID)
		if n, ok := names[b.key.ID]; ok && n != "" {
			name = &n
		} else {
			name = ptrTo(b.key.ID)
		}
	case KindLibrary:
		id, _ := strconv.ParseInt(b.key.ID, 10, 64)
		g.LibraryFileID = &id
		name = first(func(c *Copy) *string { return c.LibraryFileName })
	case KindOutput:
		g.OutputID = ptrTo(b.key.ID)
		g.Slug = first(func(c *Copy) *string { return c.Slug })
		name = first(func(c *Copy) *string { return c.OutputName })
	case KindPrint:
		g.Slug = first(func(c *Copy) *string { return c.Slug })
		name = first(func(c *Copy) *string { return c.LinkName })
	}
	g.Name = b.key.String()
	if name != nil {
		g.Name = *name
	}
	for i := range b.copies {
		c := &b.copies[i]
		if g.Cover == nil && c.Cover != nil {
			g.Cover = c.Cover
		}
		if g.NewestArchiveID == nil && c.ArchiveID != nil {
			g.NewestArchiveID = c.ArchiveID
		}
	}
	g.Counts = countCopies(b.copies)
	g.Printers = printersOf(b.copies)
	return g
}

func ptrTo[T any](v T) *T { return &v }

func countCopies(copies []Copy) Counts {
	var n Counts
	var seconds, timed int64
	var grams float64
	reported := false
	for i := range copies {
		c := &copies[i]
		n.Total++
		switch c.Status {
		case StatusCompleted:
			n.Done++
			if c.Seconds != nil {
				seconds += *c.Seconds
				timed++
			}
		case StatusFailed:
			n.Failed++
		case StatusCancelled:
			n.Cancelled++
		case StatusPrinting:
			n.Printing++
		case StatusQueued:
			n.Queued++
		default:
			n.Unknown++
		}
		if c.FilamentGrams != nil {
			grams += *c.FilamentGrams
			reported = true
		}
	}
	if finished := n.Done + n.Failed + n.Cancelled; finished > 0 {
		n.SuccessPercent = ptrTo(math.Round(1000*float64(n.Done)/float64(finished)) / 10)
	}
	if timed > 0 {
		n.AverageSeconds = ptrTo(int64(math.Round(float64(seconds) / float64(timed))))
	}
	if reported {
		n.FilamentGrams = &grams
	}
	return n
}

// printersOf is each printer's done and failed copies and whether one is printing on it,
// a printer named by its registry uuid, else by its Bambuddy id; ordered by name, then
// uuid, then Bambuddy id. A copy with neither, and a queued copy, is left out.
func printersOf(copies []Copy) []GroupPrinter {
	found := map[string]*GroupPrinter{}
	var out []*GroupPrinter
	for i := range copies {
		c := &copies[i]
		if c.Status == StatusQueued {
			continue
		}
		var key string
		switch {
		case c.Printer != nil:
			key = "uuid:" + *c.Printer
		case c.PrinterID != nil:
			key = "bb:" + strconv.FormatInt(*c.PrinterID, 10)
		default:
			continue
		}
		p := found[key]
		if p == nil {
			p = &GroupPrinter{Printer: c.Printer, PrinterID: c.PrinterID, PrinterName: c.PrinterName}
			found[key] = p
			out = append(out, p)
		}
		if p.PrinterID == nil {
			p.PrinterID = c.PrinterID
		}
		if p.PrinterName == nil {
			p.PrinterName = c.PrinterName
		}
		switch c.Status {
		case StatusCompleted:
			p.Done++
		case StatusFailed:
			p.Failed++
		case StatusPrinting:
			p.Printing = true
		}
	}
	text := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	number := func(n *int64) int64 {
		if n == nil {
			return 0
		}
		return *n
	}
	slices.SortStableFunc(out, func(a, b *GroupPrinter) int {
		return cmp.Or(cmp.Compare(text(a.PrinterName), text(b.PrinterName)),
			cmp.Compare(text(a.Printer), text(b.Printer)), cmp.Compare(number(a.PrinterID), number(b.PrinterID)))
	})
	list := make([]GroupPrinter, len(out))
	for i, p := range out {
		list[i] = *p
	}
	return list
}

// cursorAt is a page's last row: its time and its key (a group) or ID (a copy).
type cursorAt struct {
	At string `json:"at"`
	ID string `json:"id"`
}

var errBadCursor = errors.New("not a cursor")

func encodeCursor(c cursorAt) string {
	by, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(by)
}

func decodeCursor(raw string) (time.Time, string, error) {
	by, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return time.Time{}, "", errBadCursor
	}
	var c cursorAt
	if err := json.Unmarshal(by, &c); err != nil || c.ID == "" {
		return time.Time{}, "", errBadCursor
	}
	at, err := time.Parse(time.RFC3339Nano, c.At)
	if err != nil {
		return time.Time{}, "", errBadCursor
	}
	return at, c.ID, nil
}

// after is whether the row (at, id) comes after the cursor's row in newest-first order.
func after(at time.Time, id string, cAt time.Time, cID string) bool {
	if c := at.Compare(cAt); c != 0 {
		return c < 0
	}
	return id > cID
}

// pageGroups is the page of groups (already in order) after cursor, at most limit long.
func pageGroups(groups []Group, cursor string, limit int) ([]Group, *string, error) {
	return page(groups, cursor, limit, func(g *Group) (time.Time, string) { return g.NewestAt, g.Key })
}

// pageCopies is the page of copies (already in sortCopies order) after cursor.
func pageCopies(copies []Copy, cursor string, limit int) ([]Copy, *string, error) {
	return page(copies, cursor, limit, func(c *Copy) (time.Time, string) { return c.At, c.ID })
}

func page[T any](rows []T, cursor string, limit int, of func(*T) (time.Time, string)) ([]T, *string, error) {
	start := 0
	if cursor != "" {
		cAt, cID, err := decodeCursor(cursor)
		if err != nil {
			return nil, nil, err
		}
		start = len(rows)
		for i := range rows {
			if at, id := of(&rows[i]); after(at, id, cAt, cID) {
				start = i
				break
			}
		}
	}
	end := min(start+limit, len(rows))
	items := slices.Clone(rows[start:end])
	if items == nil {
		items = []T{}
	}
	if end == len(rows) {
		return items, nil, nil
	}
	at, id := of(&rows[end-1])
	next := encodeCursor(cursorAt{At: at.UTC().Format(time.RFC3339Nano), ID: id})
	return items, &next, nil
}
