-- #9414: the session page's index of what a fleet session touched and the issues and pull
-- requests it named. Core fills it from each transcript chunk it stores
-- (tools/go/core/internal/fleet/touches.go): no file bytes, only paths, names and times.

-- One row per session, path and tool: the path a Read, Edit, Write, MultiEdit or NotebookEdit
-- named, or a Bash command named without doubt. `sources` are the session's transcripts
-- (`transcript.jsonl`, `subagents/agent-<id>.jsonl`) whose tool calls named it, so the page reads
-- only those for an edit's diff.
CREATE TABLE fleet_session_touches (
    session_id uuid NOT NULL REFERENCES fleet_session_owners ON DELETE CASCADE,
    path text NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
    tool text NOT NULL CHECK (tool IN ('Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash')),
    count integer NOT NULL CHECK (count > 0),
    first_at timestamptz NOT NULL,
    last_at timestamptz NOT NULL,
    sources text[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (session_id, path, tool)
);

-- One row per session and `owner/repo#N` it named: in a person's message, the assistant's
-- text, a Bash command or a pull-request link entry.
CREATE TABLE fleet_session_refs (
    session_id uuid NOT NULL REFERENCES fleet_session_owners ON DELETE CASCADE,
    repo text NOT NULL CHECK (repo ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$'),
    number integer NOT NULL CHECK (number > 0),
    count integer NOT NULL CHECK (count > 0),
    first_at timestamptz NOT NULL,
    last_at timestamptz NOT NULL,
    PRIMARY KEY (session_id, repo, number)
);

-- The chunks already counted, by blob key, so a chunk is counted once: a commit and a read's
-- catch-up may both reach it, and a chunk sent again after its machine was forgotten has the
-- same key. Chunks stored before this migration have no row; the touches read counts them.
CREATE TABLE fleet_session_indexed_chunks (
    blob_key text PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES fleet_session_owners ON DELETE CASCADE,
    indexed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX fleet_session_indexed_chunks_session ON fleet_session_indexed_chunks (session_id);
