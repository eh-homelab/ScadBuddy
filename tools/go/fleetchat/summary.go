package fleetchat

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// A session's summary: one or two sentences of what it works on, which the session sets
// itself with fleet_set_summary. The host keeps it; the views show it as data.

// MaxSummary is the most characters a summary holds, after it is trimmed.
const MaxSummary = 500

var (
	// ErrNoSummaries says that the host gave the Service no Summaries.
	ErrNoSummaries = errors.New("this fleet keeps no session summaries")
	// ErrBadSummary says that a summary is not plain text of at most MaxSummary characters.
	ErrBadSummary = fmt.Errorf("a summary is plain text of at most %d characters: no control character but a newline", MaxSummary)
)

// Summaries keeps each session's summary.
type Summaries interface {
	// SetSummary sets the session's summary, trimmed and checked; nil clears it.
	SetSummary(ctx context.Context, sessionID string, text *string) (SummaryInfo, error)
}

// SummaryInfo is a session's summary as the host keeps it: nil when it has none.
type SummaryInfo struct {
	SessionID        string     `json:"session_id"`
	Summary          *string    `json:"summary"`
	SummaryUpdatedAt *time.Time `json:"summary_updated_at"`
}

// WithSummaries gives the Service the session summaries, and so fleet_set_summary. Call it
// before NewServer or NewHandler.
func (s *Service) WithSummaries(m Summaries) *Service {
	s.summaries = m
	return s
}

// CleanSummary is text trimmed, nil when that leaves nothing, or ErrBadSummary: a control
// character other than a newline (C0, DEL or C1), or more than MaxSummary characters.
func CleanSummary(text string) (*string, error) {
	text = strings.TrimSpace(text)
	for _, c := range text {
		if (c < 0x20 && c != '\n') || (c >= 0x7f && c <= 0x9f) {
			return nil, ErrBadSummary
		}
	}
	if len([]rune(text)) > MaxSummary {
		return nil, ErrBadSummary
	}
	if text == "" {
		return nil, nil
	}
	return &text, nil
}

// SetSummary sets the calling session's own summary; an empty or blank text clears it. It
// records the caller as seen.
func (s *Service) SetSummary(ctx context.Context, sessionID, text string) (SummaryInfo, error) {
	if s.summaries == nil {
		return SummaryInfo{}, ErrNoSummaries
	}
	clean, err := CleanSummary(text)
	if err != nil {
		return SummaryInfo{}, err
	}
	if err := s.touch(ctx, sessionID); err != nil {
		return SummaryInfo{}, err
	}
	return s.summaries.SetSummary(ctx, sessionID, clean)
}
