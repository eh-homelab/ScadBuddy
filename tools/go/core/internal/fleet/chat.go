package fleet

import (
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
)

// The person-level reads of fleet chat (#9465): every channel and a channel's messages, as
// the Fleet page shows them. They read as no agent: no cursor moves and no agent is touched.

type channelSummary struct {
	Name       string     `json:"name"`
	Members    []string   `json:"members"`
	LastSeq    *int64     `json:"last_seq"`
	LastSentAt *wire.Time `json:"last_sent_at"`
}

// allChannels is every channel, its members' handles, and its newest message's seq and time
// (null when it has none), the channel with the newest message first.
func (f *Fleet) allChannels(r *http.Request, _ crud.Params) (any, error) {
	rows, err := f.Pool.Query(r.Context(), `SELECT c.name,
			coalesce(array_agg(a.handle ORDER BY a.handle) FILTER (WHERE a.handle IS NOT NULL), '{}'),
			last.seq, last.sent_at
		FROM fleet_channels c
		LEFT JOIN fleet_members mb ON mb.channel = c.name
		LEFT JOIN fleet_agents a ON a.session_id = mb.session_id
		LEFT JOIN LATERAL (SELECT m.seq, m.sent_at FROM fleet_messages m
			WHERE m.channel = c.name ORDER BY m.seq DESC LIMIT 1) last ON true
		GROUP BY c.name, last.seq, last.sent_at
		ORDER BY last.seq DESC NULLS LAST, c.name`)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (channelSummary, error) {
		var c channelSummary
		return c, row.Scan(&c.Name, &c.Members, &c.LastSeq, &c.LastSentAt)
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []channelSummary{}
	}
	return map[string]any{"channels": out}, nil
}

// channelMessages is a page of the channel's messages below the query's before (all when
// absent), the newest first, and whether older ones remain. A page holds up to limit
// messages and stops before the one that would take its text past pageBytes, but always
// holds at least one. An unknown channel is a 404 (reason unknown-channel).
func (f *Fleet) channelMessages(r *http.Request, p crud.Params) (any, error) {
	channel, err := channelOf(p)
	if err != nil {
		return nil, err
	}
	limit, err := pageLimit(r)
	if err != nil {
		return nil, err
	}
	before, err := beforeSeq(r)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out []message
	more := false
	err = pgx.BeginTxFunc(ctx, f.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := channelExists(ctx, tx, channel); err != nil {
			return err
		}
		// As the inbox: the window runs over the next limit+1 rows only, and only the rows
		// that fit read their text.
		rows, err := tx.Query(ctx, `WITH page AS (
				SELECT m.seq, row_number() OVER w AS n, sum(octet_length(m.text)) OVER w AS bytes
				FROM (SELECT seq FROM fleet_messages
					WHERE channel = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3) x
				JOIN fleet_messages m USING (seq)
				WINDOW w AS (ORDER BY x.seq DESC))
			SELECT p.n = 1 OR p.bytes <= $4, m.seq, coalesce(f.handle, m.from_sender), m.channel,
				CASE WHEN p.n = 1 OR p.bytes <= $4 THEN m.text ELSE '' END, m.sent_at
			FROM page p
			JOIN fleet_messages m USING (seq)
			LEFT JOIN fleet_agents f ON f.session_id = m.from_session
			ORDER BY p.seq DESC`, channel, before, limit+1, pageBytes)
		if err != nil {
			return err
		}
		var fits []bool
		out, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (message, error) {
			var m message
			var fit bool
			err := row.Scan(&fit, &m.Seq, &m.From, &m.Channel, &m.Text, &m.SentAt)
			fits = append(fits, fit)
			return m, err
		})
		if err != nil {
			return err
		}
		n := 0
		for n < len(out) && int64(n) < limit && fits[n] {
			n++
		}
		out, more = out[:n], n < len(out)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []message{}
	}
	return map[string]any{"messages": out, "more": more}, nil
}

// beforeSeq is the query's before: absent is past every seq; it must be a whole number of 1
// or more.
func beforeSeq(r *http.Request) (int64, error) {
	values := r.URL.Query()["before"]
	if len(values) == 0 {
		return math.MaxInt64, nil
	}
	n, err := strconv.ParseInt(strings.TrimSpace(values[len(values)-1]), 10, 64)
	var numErr *strconv.NumError
	switch {
	case err == nil && n >= 1:
		return n, nil
	case err == nil || errors.As(err, &numErr) && numErr.Err == strconv.ErrRange:
		return 0, httpx.Invalid(httpx.Issue{
			Loc: []string{"query", "before"}, Msg: "Input should be a whole number of 1 or more",
		})
	}
	return 0, httpx.Invalid(httpx.Issue{
		Loc: []string{"query", "before"}, Msg: "Input should be a valid integer, unable to parse string as an integer",
	})
}
