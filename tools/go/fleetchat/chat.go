package fleetchat

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"
)

// A person's read of fleet chat (#9465): every channel, and a channel's messages paged back
// by seq. It reads as no agent: no cursor moves and no agent is touched. The host supplies
// the ChatReader; direct messages have no read here.

// ErrNoChatReader says that the host gave the Service no ChatReader.
var ErrNoChatReader = errors.New("this fleet has no chat reader")

// ChannelSummary is one channel as a person sees it: its members' handles, and its newest
// message's seq and time, nil when it has none.
type ChannelSummary struct {
	Name       string     `json:"name"`
	Members    []string   `json:"members"`
	LastSeq    *int64     `json:"last_seq"`
	LastSentAt *time.Time `json:"last_sent_at"`
}

// ChannelsList is every channel.
type ChannelsList struct {
	Channels []ChannelSummary `json:"channels"`
}

// MessagesPage is a page of a channel's messages, the newest first, and whether older ones
// remain.
type MessagesPage struct {
	Messages []Message `json:"messages"`
	More     bool      `json:"more"`
}

// ChatReader reads fleet chat as a person.
type ChatReader interface {
	// AllChannels is every channel, the one with the newest message first.
	AllChannels(ctx context.Context) ([]ChannelSummary, error)
	// ChannelMessages is up to limit of the channel's messages with a seq below before (every
	// seq when before is 0), the newest first, and whether older ones remain. It returns
	// ErrUnknownChannel when no channel has the name.
	ChannelMessages(ctx context.Context, channel string, before int64, limit int) ([]Message, bool, error)
}

// WithChatReader gives the Service a person's read of fleet chat, and so
// NewChannelsHandler and NewChannelMessagesHandler.
func (s *Service) WithChatReader(r ChatReader) *Service {
	s.chat = r
	return s
}

// ListChannels is every channel.
func (s *Service) ListChannels(ctx context.Context) (ChannelsList, error) {
	if s.chat == nil {
		return ChannelsList{}, ErrNoChatReader
	}
	list, err := s.chat.AllChannels(ctx)
	if list == nil {
		list = []ChannelSummary{}
	}
	return ChannelsList{Channels: list}, err
}

// ChannelMessages is a page of the channel's messages below before (0 is every seq), the
// newest first. A limit of 0 or less is the page size; a larger one is capped at the largest
// page.
func (s *Service) ChannelMessages(ctx context.Context, channel string, before int64, limit int) (MessagesPage, error) {
	if s.chat == nil {
		return MessagesPage{}, ErrNoChatReader
	}
	if err := checkChannel(channel); err != nil {
		return MessagesPage{}, err
	}
	if before < 0 {
		return MessagesPage{}, ErrBadSeq
	}
	if limit <= 0 {
		limit = s.cfg.PageSize
	}
	limit = min(limit, s.cfg.MaxPageSize)
	msgs, more, err := s.chat.ChannelMessages(ctx, channel, before, limit)
	if msgs == nil {
		msgs = []Message{}
	}
	return MessagesPage{Messages: msgs, More: more}, err
}

// NewChannelsHandler serves GET (and HEAD) of ListChannels as JSON. It takes no query
// parameter (any is a 400), and any other method is a 405. A reader error is a 502 that names
// no detail (it is logged).
func NewChannelsHandler(svc *Service) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !chatGet(w, r, "the channels") {
			return
		}
		if len(r.URL.Query()) > 0 {
			problem(w, http.StatusBadRequest, "the channels take no query parameter")
			return
		}
		list, err := svc.ListChannels(r.Context())
		if chatFailed(w, r, err) {
			return
		}
		chatJSON(w, list)
	})
}

// NewChannelMessagesHandler serves GET (and HEAD) of ChannelMessages as JSON. It takes the
// query parameters channel (required: the name itself, so a browser percent-encodes a
// reference's "/" and "#" with no base64), before (a seq of 1 or more) and limit (1 to the
// largest page), each at most once; any other is a 400. A bad channel is a 400, an unknown one
// a 404.
func NewChannelMessagesHandler(svc *Service) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !chatGet(w, r, "a channel's messages") {
			return
		}
		var channel string
		var before int64
		limit := 0
		for k, v := range r.URL.Query() {
			if len(v) != 1 {
				problem(w, http.StatusBadRequest, "give each query parameter at most once")
				return
			}
			switch k {
			case "channel":
				if err := checkChannel(v[0]); err != nil {
					problem(w, http.StatusBadRequest, err.Error())
					return
				}
				channel = v[0]
			case "before":
				n, err := strconv.ParseInt(v[0], 10, 64)
				if err != nil || n < 1 {
					problem(w, http.StatusBadRequest, "before must be a seq of 1 or more")
					return
				}
				before = n
			case "limit":
				n, err := strconv.Atoi(v[0])
				if err != nil || n < 1 || n > svc.cfg.MaxPageSize {
					problem(w, http.StatusBadRequest, "limit must be a whole number from 1 to "+strconv.Itoa(svc.cfg.MaxPageSize))
					return
				}
				limit = n
			default:
				problem(w, http.StatusBadRequest, "the only query parameters are channel, before and limit")
				return
			}
		}
		if channel == "" {
			problem(w, http.StatusBadRequest, "give the channel")
			return
		}
		page, err := svc.ChannelMessages(r.Context(), channel, before, limit)
		if errors.Is(err, ErrUnknownChannel) {
			problem(w, http.StatusNotFound, "no channel has that name")
			return
		}
		if chatFailed(w, r, err) {
			return
		}
		chatJSON(w, page)
	})
}

// chatGet refuses a method other than GET and HEAD with a 405.
func chatGet(w http.ResponseWriter, r *http.Request, what string) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	w.Header().Set("Allow", "GET, HEAD")
	problem(w, http.StatusMethodNotAllowed, "only GET reads "+what)
	return false
}

// chatFailed answers err: 503 with no reader, else a 502 that names no detail.
func chatFailed(w http.ResponseWriter, r *http.Request, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, ErrNoChatReader):
		problem(w, http.StatusServiceUnavailable, err.Error())
	default:
		slog.WarnContext(r.Context(), "fleetchat: the chat read failed", "err", err)
		problem(w, http.StatusBadGateway, "fleet chat could not be read")
	}
	return true
}

func chatJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}
