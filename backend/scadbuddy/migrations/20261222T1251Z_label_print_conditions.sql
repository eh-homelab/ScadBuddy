-- #9037: the conditions of the label queues and printers a person must act on, as Go core's
-- poll (`tools/go/core/internal/labelprint`, `ReplaceConditions`) last read them from CUPS. The
-- current state, not a log: one row per server, queue and kind, replaced as a set per server.
-- `since` is when the condition began (a waiting job's creation time for `job_waiting`), and
-- `updated_at` the last poll that saw it.
CREATE TABLE label_print_conditions (
    server     text NOT NULL,
    queue      text NOT NULL,
    kind       text NOT NULL CHECK (kind IN ('queue_stopped', 'queue_not_accepting', 'paused',
                   'media_empty', 'media_needed', 'cover_open', 'door_open', 'printer_error',
                   'job_waiting')),
    detail     text NOT NULL DEFAULT '',
    since      timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (server, queue, kind)
);
CREATE INDEX label_print_conditions_since ON label_print_conditions (since);

-- "Needs you" lists these (`GET /api/v1/label-printing/conditions`): a row that comes, goes, or
-- changes what it shows publishes `needs_you.changed` of source `label_printers` at commit
-- (`20261201T0601Z_needs_you_flow_events.sql`). A poll that only moves `updated_at` publishes
-- nothing.
CREATE FUNCTION scadbuddy_needs_you_label_print() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_needs_you_changed('label_printers');
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_label_print_conditions
AFTER INSERT OR DELETE ON label_print_conditions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_needs_you_label_print();

CREATE CONSTRAINT TRIGGER needs_you_label_print_conditions_shown
AFTER UPDATE ON label_print_conditions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.detail IS DISTINCT FROM NEW.detail OR OLD.since IS DISTINCT FROM NEW.since)
EXECUTE FUNCTION scadbuddy_needs_you_label_print();
