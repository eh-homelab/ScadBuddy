package fleet

// What the assistant may do with a remote desktop its person has open (#11901): look at it, type, press
// keys and click. Each is an action of assistantTable, so a person approves it and it runs as that
// person, on their own desktops only. No action opens a desktop: that takes a password, which only a
// person types.
//
// An approved look holds for desktopLookFor: until then its asker reads the desktop's picture as it is.
// It also shows the asker the desktop's id. A step on a desktop needs that its asker looked at it, so
// that the approval names the machine and not only an id.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	desktopLook    = "fleet_desktop_look"
	desktopLookFor = 10 * time.Minute
	// desktopStillMax is the largest picture the assistant gets.
	desktopStillMax = 4 << 20
	// desktopSending bounds one step on a desktop.
	desktopSending  = 20 * time.Second
	desktopSideMax  = 0xffff
	desktopStroke   = "Enter|Escape|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowLeft|ArrowUp|ArrowRight|ArrowDown|F[1-9]|F1[0-2]|Space|[!-~]"
	desktopModifier = "Control|Alt|Shift|Meta"
)

var (
	// desktopKeys is one key, with the keys held around it: "Control+l", "Alt+F4", "Enter".
	desktopKeys = regexp.MustCompile(`^((?:(?:` + desktopModifier + `)\+){0,3})(` + desktopStroke + `)$`)
	// desktopButtons are the pointer's buttons, as the service counts them.
	desktopButtons = map[string]int{"left": 1, "middle": 2, "right": 4}
)

func onDesktop(a actionInput) map[string]string {
	return map[string]string{"desktop_id": given(a.Desktop)}
}

var desktopActions = []assistantAction{
	{
		tool: desktopLook, takes: []string{"desktop_id"}, settings: []string{DesktopsSetting}, signedIn: true, own: true,
		line: func(a actionInput) string {
			what := "See your open remote desktops"
			if a.Desktop != nil {
				what = "See your open remote desktop"
			}
			return what + ", as they are, for the next " + strconv.Itoa(int(desktopLookFor.Minutes())) + " minutes"
		},
		request: func(a actionInput) (map[string]string, map[string]any) { return onDesktop(a), nil },
		run:     func(s *AssistantActions) func(*http.Request) (any, error) { return s.Desktops.look },
	},
	{
		tool: "fleet_desktop_type", needs: []string{"desktop_id", "text"}, textMax: sendTextMax,
		settings: []string{DesktopsSetting}, signedIn: true, own: true, line: says("Type a text on your open remote desktop"),
		request: func(a actionInput) (map[string]string, map[string]any) {
			return onDesktop(a), map[string]any{"text": *a.Text}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return s.Desktops.typeText },
	},
	{
		tool: "fleet_desktop_press", needs: []string{"desktop_id", "keys"},
		settings: []string{DesktopsSetting}, signedIn: true, own: true,
		line: func(a actionInput) string { return "Press " + *a.Keys + " on your open remote desktop" },
		request: func(a actionInput) (map[string]string, map[string]any) {
			return onDesktop(a), map[string]any{"keys": *a.Keys}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return s.Desktops.press },
	},
	{
		tool: "fleet_desktop_click", needs: []string{"desktop_id", "x", "y"}, takes: []string{"button", "clicks"},
		settings: []string{DesktopsSetting}, signedIn: true, own: true,
		line: func(a actionInput) string {
			button, clicks := clickOf(a)
			how := "Click"
			if clicks == 2 {
				how = "Double-click"
			}
			return fmt.Sprintf("%s the %s button at %d, %d (pixels from the left and the top) on your open remote desktop", how, button, *a.X, *a.Y)
		},
		request: func(a actionInput) (map[string]string, map[string]any) {
			button, clicks := clickOf(a)
			return onDesktop(a), map[string]any{"x": *a.X, "y": *a.Y, "button": button, "clicks": clicks}
		},
		run: func(s *AssistantActions) func(*http.Request) (any, error) { return s.Desktops.click },
	},
}

func clickOf(a actionInput) (button string, clicks int64) {
	button, clicks = "left", 1
	if a.Button != nil {
		button = *a.Button
	}
	if a.Clicks != nil {
		clicks = *a.Clicks
	}
	return button, clicks
}

// lookedAt is where the asker's desktop is, as a look of theirs showed it, or "".
func (a asked) lookedAt(ctx context.Context, q rowQuerier) (string, error) {
	var at string
	err := q.QueryRow(ctx, `SELECT d ->> 'at' FROM fleet_assistant_actions f JOIN ai_approvals p ON p.id = f.approval_id,
			LATERAL jsonb_array_elements(f.result -> 'desktops') d
		WHERE f.tool = $1 AND f.state = 'done' AND p.requested_by_kind = $2 AND p.requested_by_id = $3 AND d ->> 'id' = $4
		ORDER BY f.started_at DESC LIMIT 1`, desktopLook, a.by, a.id, *a.Desktop).Scan(&at)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return at, err
}

// seenDesktop is an open desktop as a look shows it.
type seenDesktop struct {
	ID       string `json:"id"`
	Protocol string `json:"protocol"`
	At       string `json:"at"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
}

// look answers the person's open desktops, or the one of the path, and until when their pictures may be
// read (picture).
func (d *Desktops) look(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	if err := d.mayUse(ctx, d.Pool); err != nil {
		return nil, err
	}
	if len(d.Pods) == 0 {
		return nil, desktopsUnset()
	}
	open, all := d.openOnes(ctx, owner)
	one := r.PathValue("desktop_id")
	seen, ids := []seenDesktop{}, []string{}
	for _, o := range open {
		if one == "" || o.ID == one {
			seen = append(seen, seenDesktop{o.ID, o.Protocol, net.JoinHostPort(o.Host, strconv.Itoa(o.Port)), o.Width, o.Height})
			ids = append(ids, o.ID)
		}
	}
	switch {
	case len(seen) > 0:
	case !all:
		return nil, desktopsUnreachable()
	case one != "":
		return nil, unknownDesktop()
	default:
		return nil, httpx.WithReason(http.StatusConflict, "you have no remote desktop open", "no-desktop-open")
	}
	if err := d.audited(ctx, owner, "fleet.desktop-look", map[string]any{"desktop_ids": ids}); err != nil {
		return nil, err
	}
	return map[string]any{"desktops": seen, "until": crud.Time(time.Now().Add(desktopLookFor))}, nil
}

// desktopSeenHeader is what a picture shows, beside its bytes: seenDesktop's fields and the look's until, as
// a query string.
const desktopSeenHeader = "X-ScadBuddy-Desktop"

// desktopPicture is a desktop as it is now, a JPEG, for the asker of a look that still holds. With no
// desktop_id it is the look's only one.
func (s *AssistantActions) desktopPicture(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	kind, err := crud.QueryText(r, "asked_by_kind", askerMax)
	if err != nil {
		return nil, err
	}
	asker, err := crud.QueryText(r, "asked_by_id", askerMax)
	if err != nil {
		return nil, err
	}
	one, err := crud.QueryOptMatch(r, "desktop_id", desktopID)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	if err := ready(ctx, s.Pool); err != nil {
		return nil, err
	}
	if _, err := assistantMay(ctx, s.Pool); err != nil {
		return nil, err
	}
	if err := s.Desktops.mayUse(ctx, s.Pool); err != nil {
		return nil, err
	}
	var owner string
	var raw []byte
	err = s.Pool.QueryRow(ctx, `SELECT f.acted_as, f.result FROM fleet_assistant_actions f JOIN ai_approvals p ON p.id = f.approval_id
		WHERE f.approval_id = $1::uuid AND f.tool = $2 AND f.state = 'done' AND p.requested_by_kind = $3 AND p.requested_by_id = $4
			AND (f.result ->> 'until')::timestamptz > now()`, id, desktopLook, kind, asker).Scan(&owner, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpx.WithReason(http.StatusConflict, "no approved look of yours holds: ask for a new one", "look-over")
	}
	if err != nil {
		return nil, err
	}
	var look struct {
		Desktops []seenDesktop `json:"desktops"`
		Until    string        `json:"until"`
	}
	if err := json.Unmarshal(raw, &look); err != nil {
		return nil, err
	}
	if one == nil && len(look.Desktops) == 1 {
		one = &look.Desktops[0].ID
	}
	if one == nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "desktop_id"}, Msg: "Value error, the look shows more than one desktop: name one"})
	}
	i := slices.IndexFunc(look.Desktops, func(d seenDesktop) bool { return d.ID == *one })
	if i < 0 {
		return nil, unknownDesktop()
	}
	pod, service, err := s.Desktops.placeOf(*one)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, desktopSending)
	defer cancel()
	jpeg, err := s.Desktops.frame(ctx, pod, owner, service)
	if err != nil {
		return nil, err
	}
	if len(jpeg) > desktopStillMax {
		return nil, httpx.WithReason(http.StatusConflict, "the picture is too large: choose the picture quality Light on the desktop's page", "picture-too-large")
	}
	seen := look.Desktops[i]
	about := url.Values{"id": {seen.ID}, "protocol": {seen.Protocol}, "at": {seen.At}, "until": {look.Until},
		"width": {strconv.Itoa(seen.Width)}, "height": {strconv.Itoa(seen.Height)}}
	return &crud.Reply{Status: http.StatusOK, MediaType: "image/jpeg", Headers: map[string]string{desktopSeenHeader: about.Encode()}, Body: jpeg}, nil
}

func (d *Desktops) typeText(r *http.Request) (any, error) {
	b, err := crud.ReadBody(r, "text")
	if err != nil {
		return nil, err
	}
	text := b.Text("text", 1, sendTextMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	length, digest := textFacts(text)
	return d.step(r, map[string]any{"does": "type", "text_length": length, "text_sha256": digest},
		func(int, int) ([]any, error) { return []any{map[string]any{"type": "text", "text": text}}, nil })
}

func (d *Desktops) press(r *http.Request) (any, error) {
	b, err := crud.ReadBody(r, "keys")
	if err != nil {
		return nil, err
	}
	keys := b.Match("keys", 1, 40, desktopKeys)
	if err := b.Err(); err != nil {
		return nil, err
	}
	m := desktopKeys.FindStringSubmatch(keys)
	held := strings.FieldsFunc(m[1], func(c rune) bool { return c == '+' })
	key := m[2]
	if key == "Space" {
		key = " "
	}
	var events []any
	stroke := func(key string, down bool) {
		events = append(events, map[string]any{"type": "key", "key": key, "down": down})
	}
	for _, k := range held {
		stroke(k, true)
	}
	stroke(key, true)
	stroke(key, false)
	for _, k := range slices.Backward(held) {
		stroke(k, false)
	}
	return d.step(r, map[string]any{"does": "press", "keys": keys}, func(int, int) ([]any, error) { return events, nil })
}

func (d *Desktops) click(r *http.Request) (any, error) {
	b, err := crud.ReadBody(r, "x", "y", "button", "clicks")
	if err != nil {
		return nil, err
	}
	x, y := b.IntRange("x", 0, desktopSideMax), b.IntRange("y", 0, desktopSideMax)
	button, clicks := b.Choice("button", "left", "middle", "right"), b.IntRange("clicks", 1, 2)
	if err := b.Err(); err != nil {
		return nil, err
	}
	at := func(buttons int) any { return map[string]any{"type": "pointer", "x": x, "y": y, "buttons": buttons} }
	return d.step(r, map[string]any{"does": "click", "x": x, "y": y, "button": button, "clicks": clicks},
		func(width, height int) ([]any, error) {
			if x >= int64(width) || y >= int64(height) {
				return nil, httpx.WithReason(http.StatusConflict, fmt.Sprintf("the desktop is %d by %d pixels", width, height), "outside-desktop")
			}
			events := []any{at(0)}
			for range clicks {
				events = append(events, at(desktopButtons[button]), at(0))
			}
			return events, nil
		})
}

// step does one thing on the path's desktop, as the caller: what events makes of the desktop's size. A
// refusal (an httpx.Problem) did nothing there.
func (d *Desktops) step(r *http.Request, fields map[string]any, events func(width, height int) ([]any, error)) (any, error) {
	ctx, cancel := context.WithTimeout(r.Context(), desktopSending)
	defer cancel()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	if err := d.mayUse(ctx, d.Pool); err != nil {
		return nil, err
	}
	pod, id, err := d.place(r)
	if err != nil {
		return nil, err
	}
	conn, err := d.dialInput(ctx, pod, owner, id)
	if err != nil {
		return nil, err
	}
	// The service lets go of every key and button as the socket ends.
	defer conn.CloseNow()
	first, err := readDesktop(ctx, conn)
	if err != nil {
		return nil, desktopsUnreachable()
	}
	if first.State != "open" {
		return nil, unknownDesktop()
	}
	list, err := events(first.Width, first.Height)
	if err != nil {
		return nil, err
	}
	whole := r.PathValue("desktop_id")
	fields["desktop_id"] = whole
	if err := d.audited(ctx, owner, "fleet.desktop-input", fields); err != nil {
		return nil, err
	}
	missing := make(chan int, 1)
	go func() {
		for {
			said, err := readDesktop(ctx, conn)
			if err != nil {
				return
			}
			if said.Type == "text-refused" {
				select {
				case missing <- said.Missing:
				default:
				}
			}
		}
	}()
	for _, e := range list {
		data, err := json.Marshal(e)
		if err != nil {
			return nil, err
		}
		if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
			return nil, fmt.Errorf("the desktop's socket broke off: %w", err)
		}
	}
	// The service reads in order, so its pong says that it has taken every event.
	err = conn.Ping(ctx)
	select {
	case n := <-missing:
		return nil, httpx.WithReason(http.StatusConflict,
			fmt.Sprintf("nothing was typed: the machine's keyboard has no key for %d of the characters", n), "text-refused")
	default:
	}
	if err != nil {
		return nil, fmt.Errorf("the desktop did not say that it took it: %w", err)
	}
	return map[string]any{"desktop_id": whole}, nil
}

// desktopSaid is one message of the service's input socket.
type desktopSaid struct {
	Type    string `json:"type"`
	State   string `json:"state"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Missing int    `json:"missing"`
}

func readDesktop(ctx context.Context, conn *websocket.Conn) (said desktopSaid, err error) {
	_, data, err := conn.Read(ctx)
	if err != nil {
		return said, err
	}
	return said, json.Unmarshal(data, &said)
}
