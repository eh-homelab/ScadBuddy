package fleet

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// Fleet chat as the Fleet page (#11663) and a session's page (#11664) show it: a sender with the
// name its session has, also once that ended, a channel with its last message, and what concerns
// one session. The channels are for every person, as the fleet server's read of them is (chat.go);
// a session's direct messages are for who may read its transcript (readableSession). They read as
// no agent: no cursor moves.

const (
	chatDefault = 50
	chatMax     = 200
	// chatPreview is how many characters of a channel's last message its summary holds.
	chatPreview = 160
	// chatWords is how many words of `q` a read takes.
	chatWords = 16
)

// chatSender is who sent a message: a session, by its handle and what its newest row says of it, or
// a virtual sender (github, rotator), whose name is the handle and which has no session.
type chatSender struct {
	Handle    string  `json:"handle"`
	SessionID *string `json:"session_id"`
	Name      *string `json:"name"`
	GitRemote *string `json:"git_remote"`
	Cwd       *string `json:"cwd"`
}

type chatMessage struct {
	Seq    int64      `json:"seq"`
	From   chatSender `json:"from"`
	SentAt crud.Time  `json:"sent_at"`
	Text   string     `json:"text"`
	// Channel is null on a direct message, which has a To.
	Channel *string     `json:"channel"`
	To      *chatSender `json:"to"`
}

type chatChannel struct {
	Name    string `json:"name"`
	Members int64  `json:"members"`
	// Running is how many of the members run now.
	Running int64 `json:"running"`
	// Last is the channel's newest message, its text cut to chatPreview characters; null with none.
	Last *chatMessage `json:"last"`
	// Posts is how many of its messages the session sent, in a session's read of its channels.
	Posts *int64 `json:"posts,omitempty"`
}

type chatMember struct {
	chatSender
	Running bool `json:"running"`
}

// newestRow is the newest row of the session in column id, a running one first, as alias.
func newestRow(id, alias string) string {
	return fmt.Sprintf(`LEFT JOIN LATERAL (SELECT h.name, h.git_remote, h.cwd FROM fleet_session_hosts h
			WHERE h.session_id = %s ORDER BY h.live DESC, h.last_seen DESC LIMIT 1) %s ON true`, id, alias)
}

// runs says whether the session in column id runs: a machine reported it live within LiveFor.
func runs(id string) string {
	return fmt.Sprintf(`EXISTS (SELECT 1 FROM fleet_session_hosts h WHERE h.session_id = %s AND h.live
		AND h.last_seen > now() - interval '%d seconds')`, id, int64(LiveFor.Seconds()))
}

// chatChannels is every channel, the one with the newest message first.
func (f *Files) chatChannels(r *http.Request) (any, error) {
	if _, err := person(r.Context()); err != nil {
		return nil, err
	}
	list, err := f.channelsOf(r.Context(), "")
	return map[string]any{"channels": list}, err
}

// channelsOf is every channel, or the ones session is a member of or posted in, with its posts.
func (f *Files) channelsOf(ctx context.Context, session string) ([]chatChannel, error) {
	preview := chatPreview
	_, let := ctx.Value(letKey{}).([]string)
	if let {
		// A cut credential has no shape, so shownPreview needs the whole text.
		preview = math.MaxInt32
	}
	rows, err := f.Pool.Query(ctx, `SELECT c.name, mb.members, mb.running,
			CASE WHEN $1 <> '' THEN (SELECT count(*) FROM fleet_messages p WHERE p.channel = c.name AND p.from_session::text = $1) END,
			last.seq, last.sent_at, left(last.text, $2), coalesce(a.handle, last.from_sender), last.from_session::text, s.name, s.git_remote, s.cwd
		FROM fleet_channels c
		CROSS JOIN LATERAL (SELECT count(*) AS members, count(*) FILTER (WHERE `+runs("m.session_id")+`) AS running
			FROM fleet_members m WHERE m.channel = c.name) mb
		LEFT JOIN LATERAL (SELECT m.* FROM fleet_messages m
			WHERE m.channel = c.name ORDER BY m.seq DESC LIMIT 1) last ON true
		LEFT JOIN fleet_agents a ON a.session_id = last.from_session
		`+newestRow("last.from_session", "s")+`
		WHERE $1 = '' OR EXISTS (SELECT 1 FROM fleet_members m WHERE m.channel = c.name AND m.session_id::text = $1)
			OR EXISTS (SELECT 1 FROM fleet_messages m WHERE m.channel = c.name AND m.from_session::text = $1)
		ORDER BY last.seq DESC NULLS LAST, c.name`, session, preview)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chatChannel, error) {
		var (
			c      chatChannel
			m      chatMessage
			seq    *int64
			at     *crud.Time
			text   *string
			handle *string
		)
		err := row.Scan(&c.Name, &c.Members, &c.Running, &c.Posts, &seq, &at, &text,
			&handle, &m.From.SessionID, &m.From.Name, &m.From.GitRemote, &m.From.Cwd)
		if err == nil && seq != nil {
			m.Seq, m.SentAt, m.Text, m.From.Handle, m.Channel = *seq, *at, *text, *handle, &c.Name
			if let {
				m.Text = shownPreview(ctx, m.Text)
			}
			c.Last = &m
		}
		return c, err
	})
	if out == nil {
		out = []chatChannel{}
	}
	return out, err
}

// chatChannelParam is the query's channel, which exists.
func (f *Files) chatChannelParam(r *http.Request) (string, error) {
	name := r.URL.Query().Get("channel")
	if !isChannel(name) {
		return "", httpx.Invalid(httpx.Issue{Loc: []string{"query", "channel"}, Msg: badChannel})
	}
	var ok bool
	if err := f.Pool.QueryRow(r.Context(), `SELECT EXISTS (SELECT 1 FROM fleet_channels WHERE name = $1)`, name).Scan(&ok); err != nil {
		return "", err
	}
	if !ok {
		return "", httpx.WithReason(http.StatusNotFound, "no channel has that name", "unknown-channel")
	}
	return name, nil
}

// chatMembers is who is in the channel, the ones that run first, then by name.
func (f *Files) chatMembers(r *http.Request) (any, error) {
	if _, err := person(r.Context()); err != nil {
		return nil, err
	}
	channel, err := f.chatChannelParam(r)
	if err != nil {
		return nil, err
	}
	rows, err := f.Pool.Query(r.Context(), `SELECT a.handle, a.session_id::text, s.name, s.git_remote, s.cwd, x.running
		FROM fleet_members m
		JOIN fleet_agents a ON a.session_id = m.session_id
		`+newestRow("m.session_id", "s")+`
		CROSS JOIN LATERAL (SELECT `+runs("m.session_id")+` AS running) x
		WHERE m.channel = $1 ORDER BY x.running DESC, lower(s.name) NULLS LAST, a.handle`, channel)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chatMember, error) {
		var m chatMember
		return m, row.Scan(&m.Handle, &m.SessionID, &m.Name, &m.GitRemote, &m.Cwd, &m.Running)
	})
	if out == nil {
		out = []chatMember{}
	}
	return map[string]any{"members": out}, err
}

// chatMessages is a page of a channel's messages: `from` keeps one session's, by its id.
func (f *Files) chatMessages(r *http.Request) (any, error) {
	if _, err := person(r.Context()); err != nil {
		return nil, err
	}
	channel, err := f.chatChannelParam(r)
	if err != nil {
		return nil, err
	}
	from := r.URL.Query().Get("from")
	if from != "" {
		if from, err = (crud.Params{"from": from}).UUID("from"); err != nil {
			return nil, err
		}
	}
	return f.chatPage(r, `m.channel = $5 AND ($6 = '' OR m.from_session::text = $6)`, channel, from)
}

// sessionChats is where the session chats: its channels, each with how many posts it sent there,
// and how many direct messages it sent or got.
func (f *Files) sessionChats(r *http.Request) (any, error) {
	session, err := f.readableSession(r)
	if err != nil {
		return nil, err
	}
	list, err := f.channelsOf(r.Context(), session)
	if err != nil {
		return nil, err
	}
	var direct int64
	err = f.Pool.QueryRow(r.Context(), `SELECT count(*) FROM fleet_messages
		WHERE channel IS NULL AND (from_session = $1 OR to_session = $1)`, session).Scan(&direct)
	return map[string]any{"channels": list, "direct": direct}, err
}

// sessionChat is a page of what concerns the session: what it sent, the direct messages to it, and
// the posts that name its handle. With ?direct=true its direct messages alone. A direct message
// between two other sessions never shows, whatever it names.
func (f *Files) sessionChat(r *http.Request) (any, error) {
	session, err := f.readableSession(r)
	if err != nil {
		return nil, err
	}
	direct, err := queryBool(r, "direct")
	if err != nil {
		return nil, err
	}
	return f.chatPage(r, `CASE WHEN m.channel IS NULL THEN $5::uuid IN (m.from_session, m.to_session)
		ELSE NOT $6 AND (m.from_session = $5::uuid
			OR m.text ~ ('\m' || (SELECT handle FROM fleet_agents WHERE session_id = $5::uuid) || '\M')) END`, session, direct)
}

// chatPage is up to `limit` of the messages that keep (over m, its arguments from $5 on) keeps and
// that hold every word of `q`, below `before`, the newest first, and whether older ones remain. As
// channelMessages, it stops before the message that would take its text past pageBytes.
func (f *Files) chatPage(r *http.Request, keep string, args ...any) (any, error) {
	limit, err := intParam(r, "limit", chatDefault, 1, chatMax)
	if err != nil {
		return nil, err
	}
	before, err := intParam(r, "before", math.MaxInt64, 1, math.MaxInt64)
	if err != nil {
		return nil, err
	}
	text := r.URL.Query().Get("q")
	if !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"}, Msg: "Input should be text"})
	}
	words := strings.Fields(strings.ToLower(text))
	if len(words) > chatWords {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "q"}, Msg: fmt.Sprintf("Input should have at most %d words", chatWords)})
	}
	rows, err := f.Pool.Query(r.Context(), `WITH page AS (
			SELECT m.seq, row_number() OVER w AS n, sum(octet_length(m.text)) OVER w AS bytes
			FROM (SELECT m.seq FROM fleet_messages m
				WHERE m.seq < $1 AND `+keep+`
					AND NOT EXISTS (SELECT 1 FROM unnest($3::text[]) word WHERE position(word IN lower(m.text)) = 0)
				ORDER BY m.seq DESC LIMIT $2) x
			JOIN fleet_messages m USING (seq)
			WINDOW w AS (ORDER BY x.seq DESC))
		SELECT p.n = 1 OR p.bytes <= $4, m.seq, CASE WHEN p.n = 1 OR p.bytes <= $4 THEN m.text ELSE '' END, m.sent_at, m.channel,
			coalesce(a.handle, m.from_sender), m.from_session::text, s.name, s.git_remote, s.cwd,
			b.handle, m.to_session::text, t.name, t.git_remote, t.cwd
		FROM page p
		JOIN fleet_messages m USING (seq)
		LEFT JOIN fleet_agents a ON a.session_id = m.from_session
		LEFT JOIN fleet_agents b ON b.session_id = m.to_session
		`+newestRow("m.from_session", "s")+`
		`+newestRow("m.to_session", "t")+`
		ORDER BY p.seq DESC`, append([]any{before, limit + 1, words, pageBytes}, args...)...)
	if err != nil {
		return nil, err
	}
	fits := 0
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (chatMessage, error) {
		var (
			m   chatMessage
			to  chatSender
			tag *string
			fit bool
		)
		err := row.Scan(&fit, &m.Seq, &m.Text, &m.SentAt, &m.Channel,
			&m.From.Handle, &m.From.SessionID, &m.From.Name, &m.From.GitRemote, &m.From.Cwd,
			&tag, &to.SessionID, &to.Name, &to.GitRemote, &to.Cwd)
		if tag != nil {
			to.Handle, m.To = *tag, &to
		}
		if fit {
			fits++
		}
		return m, err
	})
	if err != nil {
		return nil, err
	}
	n := min(fits, int(limit))
	if out == nil {
		out = []chatMessage{}
	}
	return map[string]any{"messages": out[:n], "more": n < len(out)}, nil
}
