-- #11553, docs/superpowers/specs/2026-12-24-event-matching-design.md: what core's event rules
-- (`tools/go/core/internal/eventrules`) matched, and their subscriber's place in the log.
-- An offer is a suggestion for a person. It changes nothing by itself.
CREATE TABLE event_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule text NOT NULL CHECK (rule ~ '^[a-z][a-z0-9_]{0,39}$'),
  -- What the rule offers, and what it offers it for: a person who says no to one says no to
  -- every offer of the rule with that kind and subject.
  kind text NOT NULL,
  subject text NOT NULL,
  -- The match itself: the same events give the same key, so a match is saved once.
  key text NOT NULL,
  data jsonb NOT NULL,
  at timestamptz NOT NULL,
  -- Whether the last look showed it. The pages' reads decide it again; this says when to
  -- publish `needs_you.changed`.
  shown boolean NOT NULL DEFAULT false,
  made_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dismissed_at timestamptz,
  dismissed_by text,
  UNIQUE (rule, key)
);

-- The subscriber starts at the end of the log. The lock keeps another publisher out until
-- this commits.
SELECT pg_advisory_xact_lock(5999710890064498260);
INSERT INTO event_subscribers (name, seq) SELECT 'event_rules', coalesce(max(seq), 0) FROM events;
