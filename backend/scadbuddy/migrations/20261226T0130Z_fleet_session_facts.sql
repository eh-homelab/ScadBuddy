-- What a fleet session's own transcript says of it (#11881, tools/go/core/internal/fleet/facts.go):
-- where it is on claude.ai and what it cost. Core reads each stored transcript chunk once, in order.
CREATE TABLE fleet_session_facts (
    session_id uuid PRIMARY KEY REFERENCES fleet_session_owners ON DELETE CASCADE,
    -- How far core has read: the transcript's generation and the first byte not read yet.
    generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
    read_bytes bigint NOT NULL DEFAULT 0 CHECK (read_bytes >= 0),
    -- The session on claude.ai, as its page's address names it, from the last `bridge-session` entry.
    claude_session text CHECK (claude_session ~ '^session_[A-Za-z0-9]{1,64}$'),
    -- What Claude Code counted, in US dollars at API prices, in the last `cost-state` entry.
    cost_usd double precision CHECK (cost_usd >= 0 AND cost_usd < 'Infinity')
);
