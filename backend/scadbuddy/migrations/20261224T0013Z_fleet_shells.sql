-- A machine's recorded shells (#11495, tools/go/core/internal/fleet/shell.go): a shell or a command
-- that a person opened on a fleet machine from the Fleet page, which fleetd runs in tmux and
-- records. The recording's bytes are blobs of kind fleet_shell at
-- fleet/shells/<id>/<offset>-<size>-<sha>.cast, never rows. machine_id has no foreign key: a machine a person
-- forgets leaves its recordings to the person who opened them and to the retention.
CREATE TABLE fleet_shells (
  id uuid PRIMARY KEY,
  machine_id text NOT NULL,
  hostname text NOT NULL,          -- the machine's name when the shell was opened
  opened_by text NOT NULL,         -- the person's principal
  dir text,                        -- null is the home directory
  command text,                    -- null is the person's login shell
  record_input boolean NOT NULL DEFAULT false,
  opened_at timestamptz NOT NULL,
  started_at timestamptz,          -- when fleetd's recorder took it, once
  seen_at timestamptz,             -- the recorder's last send
  stop_asked_at timestamptz,
  ended_at timestamptz,
  end_reason text,                 -- exited, stopped, closed, or lost (no send for shellLostAfter)
  exit_code integer,
  bytes bigint NOT NULL DEFAULT 0,         -- of the recording core holds
  missing_bytes bigint NOT NULL DEFAULT 0, -- of terminal output the recorder left out
  deleted_at timestamptz           -- a delete that began: its blobs go first, then the row
);
CREATE INDEX fleet_shells_opened ON fleet_shells (opened_at DESC, id);
CREATE INDEX fleet_shells_running ON fleet_shells (machine_id) WHERE ended_at IS NULL;
CREATE TABLE fleet_shell_chunks (
  shell_id uuid NOT NULL REFERENCES fleet_shells(id) ON DELETE CASCADE,
  byte_offset bigint NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  key text NOT NULL,               -- the blob's readable key (store_blobs.key)
  PRIMARY KEY (shell_id, byte_offset)
);
