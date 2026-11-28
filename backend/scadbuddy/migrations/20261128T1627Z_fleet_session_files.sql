-- #8612 (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.3, §6.4): fleetd sends
-- every session on its machine, not only the live ones, and uploads each session's whole
-- transcript and its other files (pasted uploads, pastes, scratchpad and task outputs) to the
-- blob store, in plain text. Core keeps here where each file's upload stands; the bytes are blobs
-- of kinds `fleet_transcript` and `fleet_file` (`store_blobs`), never rows.

-- A row of a session whose process has ended (fleetd found it in `projects/*/*.jsonl` only)
-- has `live` false and may have no pid, procStart or cwd. A live row has all three.
ALTER TABLE fleet_session_hosts ADD COLUMN live boolean NOT NULL DEFAULT true;
ALTER TABLE fleet_session_hosts ALTER COLUMN pid DROP NOT NULL;
ALTER TABLE fleet_session_hosts ALTER COLUMN proc_start DROP NOT NULL;
ALTER TABLE fleet_session_hosts ALTER COLUMN cwd DROP NOT NULL;
ALTER TABLE fleet_session_hosts ADD CONSTRAINT fleet_session_hosts_live_process
    CHECK (NOT live OR (pid IS NOT NULL AND proc_start IS NOT NULL AND cwd IS NOT NULL));

-- The session this one continued in: a transcript entry
-- {"type":"continued-in","continuedInSessionId":…}, which Claude Code writes when a session is
-- archived in claude.ai (seen 2026-11-28). No foreign key: that session may have no row yet.
ALTER TABLE fleet_session_hosts ADD COLUMN continued_in_session_id uuid;

-- ScadBuddy's own archive mark: a person sets and clears it on core's person route. Claude
-- Code writes no archive flag on the machine, and fleetd neither sends nor reads it.
ALTER TABLE fleet_session_hosts ADD COLUMN archived_at timestamptz;
ALTER TABLE fleet_session_hosts ADD COLUMN archived_by text;

-- One row per file of a session. `path` is relative to the session: `transcript.jsonl` and
-- `subagents/agent-<id>.jsonl` are transcripts (kind `transcript`), which only grow, so a chunk
-- is the next bytes of the current generation; `uploads/…`, `paste-cache/…`, `scratchpad/…` and
-- `tasks/…` are whole files (kind `file`), stored as one object each, re-sent when their bytes
-- change. A transcript that shrank or was rewritten starts a new generation at 0; the old
-- chunks stay. The row is the session's, not a machine's: a session moves between machines,
-- and `machine_id` is the machine that wrote it last. The bytes are plain text in the bucket,
-- at readable keys, one prefix per session
-- (`fleet/sessions/<session>/transcript/<generation>/<offset>.jsonl`,
-- `fleet/sessions/<session>/subagents/agent-<id>/<generation>/<offset>.jsonl`,
-- `fleet/sessions/<session>/files/<path>`).
CREATE TABLE fleet_session_files (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id uuid NOT NULL REFERENCES fleet_agents ON DELETE CASCADE,
    machine_id text NOT NULL REFERENCES fleet_machines ON DELETE CASCADE,
    path text NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
    kind text NOT NULL CHECK (kind IN ('transcript', 'file')),
    media_type text NOT NULL,
    generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
    uploaded_bytes bigint NOT NULL DEFAULT 0 CHECK (uploaded_bytes >= 0),
    -- A file's bytes as core holds them: its SHA-256 and its blob's key.
    file_sha256 text CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    blob_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (session_id, path),
    CHECK (kind = 'file' OR (file_sha256 IS NULL AND blob_key IS NULL))
);

CREATE INDEX fleet_session_files_machine ON fleet_session_files (machine_id, id);
CREATE INDEX fleet_session_files_updated ON fleet_session_files (updated_at, id);

-- One row per uploaded transcript chunk: the bytes [byte_offset, byte_offset + size) of a
-- generation, whose SHA-256 is `sha256`, stored as the blob `blob_key`. Each chunk ends on a
-- line, so each object is JSONL of its own. A chunk is written once: the same chunk sent again
-- is the row as it is.
CREATE TABLE fleet_session_file_chunks (
    file_id bigint NOT NULL REFERENCES fleet_session_files ON DELETE CASCADE,
    generation integer NOT NULL CHECK (generation >= 0),
    byte_offset bigint NOT NULL CHECK (byte_offset >= 0),
    size bigint NOT NULL CHECK (size > 0),
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    blob_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (file_id, generation, byte_offset)
);

-- #8612: scope `transcripts` is a person's grant to read their machines' transcripts and
-- session files, and nothing else (core's fleet read routes). Like `fleet`, it never acts as
-- its person on another route.
ALTER TABLE personal_access_tokens DROP CONSTRAINT personal_access_tokens_scope_check;
ALTER TABLE personal_access_tokens
    ADD CONSTRAINT personal_access_tokens_scope_check CHECK (scope IN ('read', 'write', 'fleet', 'transcripts'));

-- A service a person lets read their machines' transcripts and session files (#8612): no
-- row, no read. A service credential of `caller` reads the files of the persons that granted
-- that caller here, and of no one else.
CREATE TABLE fleet_transcript_grants (
    principal text NOT NULL,
    caller text NOT NULL CHECK (caller ~ '^[a-z][a-z0-9-]{0,62}$'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (principal, caller)
);
