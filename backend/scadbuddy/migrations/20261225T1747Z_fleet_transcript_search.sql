-- #8632: keyword search over the fleet's transcripts. Core fills both tables from the stored
-- transcript chunks (tools/go/core/internal/fleet/search.go). They are derived: delete the rows
-- of both and core builds them again from the chunks.
--
-- Neither refers to fleet_session_files: a foreign key's check locks the file's row, which a
-- chunk's commit takes FOR UPDATE, so indexing would hold live uploads back. The indexer deletes
-- the rows of a file that is gone, and a search joins the files, so it never answers one.

-- One row per text of a transcript line: a person's message, the assistant's text, a tool call's
-- input or a tool's result, redacted and cut. `words` are its distinct lower-case runs of
-- letters and digits, without positions: the index finds the candidates and `body` decides.
CREATE TABLE fleet_transcript_texts (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    file_id bigint NOT NULL,
    generation bigint NOT NULL,
    line_end bigint NOT NULL,
    uuid text,
    at timestamptz NOT NULL,
    kind text NOT NULL CHECK (kind IN ('person', 'assistant', 'tool_call', 'tool_result')),
    tool text,
    body text NOT NULL,
    words tsvector NOT NULL
);

CREATE INDEX fleet_transcript_texts_words ON fleet_transcript_texts USING gin (words);
-- A common word's newest matches are read in this order, a rare word's through the words.
CREATE INDEX fleet_transcript_texts_at ON fleet_transcript_texts (at DESC, id DESC);
CREATE INDEX fleet_transcript_texts_file ON fleet_transcript_texts (file_id, generation);

-- The chunks read into the table above. A chunk that could not be read has no `indexed_at` and
-- is tried again after `retry_at`, so it holds no other chunk back.
CREATE TABLE fleet_transcript_text_chunks (
    file_id bigint NOT NULL,
    generation bigint NOT NULL,
    byte_offset bigint NOT NULL,
    indexed_at timestamptz,
    retry_at timestamptz,
    PRIMARY KEY (file_id, generation, byte_offset)
);

-- Who a person lets search their sessions through the assistant: an assistant principal as the
-- agent names it (`user:<issuer>#<sub>`, `token:<id>`, `oidc:<issuer>#<sub>`). It gives the search alone, not
-- the transcripts (fleet_transcript_grants), and each person gives it for their own sessions.
CREATE TABLE fleet_search_readers (
    principal text NOT NULL,
    reader text NOT NULL CHECK (reader ~ '^(user|token|oidc):.' AND length(reader) <= 512),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (principal, reader)
);
