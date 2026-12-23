package find

// Request is what a client collected (the design's "The wire contract").
type Request struct {
	Definition string                    `json:"definition"`
	Overrides  map[string]map[string]any `json:"overrides"`
	// Query is typed text. With no code, read or tag, an empty one lists the asked kinds.
	Query string `json:"query"`
	Codes []Code `json:"codes"`
	Reads []Read `json:"reads"`
	// Context is what the question is about (its printer, slot or place). No handler of the
	// catalog reads it yet.
	Context map[string]string `json:"context"`
	// Sort is each kind's sort (Sorts), over the definition's default.
	Sort map[string]string `json:"sort"`
	// Group is one of Groupings, "" for the definition's.
	Group string `json:"group"`
	// Cursor is a reply's cursor, for the query's next page.
	Cursor *string `json:"cursor"`

	// TagUIDs are tags read with no JSON of their own: the task scan's. A tag's UID counts
	// only when no code names anything.
	TagUIDs []string `json:"-"`
}

// Code is one code a client read. Local marks one the client decoded itself.
type Code struct {
	Format string `json:"format"`
	Text   string `json:"text"`
	Source string `json:"source"`
	Local  bool   `json:"local"`
}

// Read is an upload to decode: its kind (scan_image) and its blob's key, never its bytes
// (#2479).
type Read struct {
	Kind string `json:"kind"`
	Blob string `json:"blob"`
}

// Reply is the hits, ready to draw.
type Reply struct {
	Groups []Group   `json:"groups"`
	Group  Offer     `json:"group"`
	Accept *Accepted `json:"accept"`
	Cursor *string   `json:"cursor"`
}

// Accepted is the one hit that answers the field by itself.
type Accepted struct {
	Ref string `json:"ref"`
	// Code is the hit's code, for a Go caller: a section's page may not hold the hit.
	Code string `json:"-"`
}

// CodeRef names the code a group is for.
type CodeRef struct {
	Format string `json:"format"`
	Text   string `json:"text"`
}

// Group is one code's hits; a nil Code is the typed text's, or every code's in one.
type Group struct {
	Code     *CodeRef  `json:"code"`
	Sections []Section `json:"sections"`
}

// Section is a group's hits of one kind. Count is all of them; Hits holds at most pageMax.
type Section struct {
	Kind     string `json:"kind"`
	Label    string `json:"label"`
	Count    int    `json:"count"`
	AskedFor bool   `json:"asked_for"`
	Folded   bool   `json:"folded"`
	Sort     Offer  `json:"sort"`
	Hits     []Hit  `json:"hits"`
}

// Offer is a menu: what is on, and what the data supports.
type Offer struct {
	Current string   `json:"current"`
	Offered []string `json:"offered"`
}

// Hit is one thing. Fits says whether the field takes its kind or code.
type Hit struct {
	Ref      string  `json:"ref"`
	Code     string  `json:"code"`
	Title    string  `json:"title"`
	Subtitle *string `json:"subtitle"`
	// Swatch is #RRGGBBAA, as the spool's rgba.
	Swatch   *string `json:"swatch"`
	Badges   []Badge `json:"badges"`
	Match    *Match  `json:"match"`
	Fits     bool    `json:"fits"`
	Archived bool    `json:"archived"`

	// Strength and Kind are for a Go caller; the reply's order and section say them.
	Strength Strength `json:"-"`
	Kind     string   `json:"-"`
}

// Badge is the signal that placed a hit.
type Badge struct {
	Signal string `json:"signal"`
	Text   string `json:"text"`
}

// Match is why a hit matched: the field, and the matched parts of its value as [start, end)
// in Unicode code points.
type Match struct {
	Field string   `json:"field"`
	Label string   `json:"label"`
	Value string   `json:"value"`
	Spans [][2]int `json:"spans"`
}
