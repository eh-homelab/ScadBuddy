package sbfleet

import (
	"context"
	"net/http"
	"net/url"
	"strconv"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleetchat"
)

// ChatReader is r as fleetchat's ChatReader (#9465): core's GET …/crud/fleet/channels and
// GET …/crud/fleet/channels/{name}/messages, which read as no agent.
func ChatReader(r *Registry) fleetchat.ChatReader { return chatReader{r} }

type chatReader struct{ r *Registry }

func (c chatReader) AllChannels(ctx context.Context) ([]fleetchat.ChannelSummary, error) {
	var out fleetchat.ChannelsList
	err := c.r.c.do(ctx, http.MethodGet, "/channels", nil, &out)
	return out.Channels, err
}

// ChannelMessages puts the channel in the path as fleetchat.ChannelSegment, as a join does.
func (c chatReader) ChannelMessages(ctx context.Context, channel string, before int64, limit int) ([]fleetchat.Message, bool, error) {
	q := url.Values{"limit": {strconv.Itoa(limit)}}
	if before > 0 {
		q.Set("before", strconv.FormatInt(before, 10))
	}
	var out fleetchat.MessagesPage
	route := "/channels/" + url.PathEscape(fleetchat.ChannelSegment(channel)) + "/messages?" + q.Encode()
	if err := c.r.c.do(ctx, http.MethodGet, route, nil, &out); err != nil {
		return nil, false, err
	}
	return out.Messages, out.More, nil
}
