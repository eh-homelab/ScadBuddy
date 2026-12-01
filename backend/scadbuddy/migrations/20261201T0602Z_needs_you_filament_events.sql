-- #9258: the filament lists' `needs_you.changed` triggers, as `*_needs_you_flow_events.sql`
-- describes them (deferred to commit, one event per list per transaction).

-- The spools whose home dry box waits for an answer (`filament/spools.py` `_AWAITING_HOME`):
-- asked, in no place, and the home still a live dry box.
CREATE FUNCTION scadbuddy_needs_you_home() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_needs_you_changed('home_returns');
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_home_insert
AFTER INSERT ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.home_asked_at IS NOT NULL)
EXECUTE FUNCTION scadbuddy_needs_you_home();

CREATE CONSTRAINT TRIGGER needs_you_home_update
AFTER UPDATE ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN ((OLD.home_asked_at IS NOT NULL OR NEW.home_asked_at IS NOT NULL)
      AND (OLD.home_asked_at, OLD.location_id, OLD.home_location_id)
          IS DISTINCT FROM (NEW.home_asked_at, NEW.location_id, NEW.home_location_id))
EXECUTE FUNCTION scadbuddy_needs_you_home();

CREATE CONSTRAINT TRIGGER needs_you_home_delete
AFTER DELETE ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.home_asked_at IS NOT NULL)
EXECUTE FUNCTION scadbuddy_needs_you_home();

-- A home that stops or starts being a live dry box (`filament/dry_box.py` `BOX`).
CREATE FUNCTION scadbuddy_needs_you_home_place() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_spools s
             WHERE s.home_location_id = NEW.id AND s.home_asked_at IS NOT NULL) THEN
    PERFORM scadbuddy_needs_you_changed('home_returns');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_home_place
AFTER UPDATE ON filament_locations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN ((OLD.capacity, OLD.archived_at, OLD.printer_id, OLD.kind_id)
      IS DISTINCT FROM (NEW.capacity, NEW.archived_at, NEW.printer_id, NEW.kind_id))
EXECUTE FUNCTION scadbuddy_needs_you_home_place();

CREATE FUNCTION scadbuddy_needs_you_home_kind() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_spools s
             JOIN filament_locations l ON l.id = s.home_location_id
             WHERE l.kind_id = NEW.id AND s.home_asked_at IS NOT NULL) THEN
    PERFORM scadbuddy_needs_you_changed('home_returns');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_home_kind
AFTER UPDATE ON filament_location_kinds
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.dry_storage IS DISTINCT FROM NEW.dry_storage)
EXECUTE FUNCTION scadbuddy_needs_you_home_kind();

-- The unknown trays (`GET /filament/unknown-trays`): its rows, and its `made_from_tags`, the
-- unarchived spools capture made from an unknown RFID tag.
CREATE FUNCTION scadbuddy_needs_you_unknown() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_needs_you_changed('unknown_trays');
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_unknown_trays
AFTER INSERT OR UPDATE OR DELETE ON filament_unknown_trays
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION scadbuddy_needs_you_unknown();

CREATE CONSTRAINT TRIGGER needs_you_tag_made
AFTER INSERT ON filament_spool_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.kind = 'created' AND NEW.data->>'by' = 'rfid_capture')
EXECUTE FUNCTION scadbuddy_needs_you_unknown();

CREATE FUNCTION scadbuddy_needs_you_tag_made_archive() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_spool_events e WHERE e.spool_id = NEW.id
             AND e.kind = 'created' AND e.data->>'by' = 'rfid_capture') THEN
    PERFORM scadbuddy_needs_you_changed('unknown_trays');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_tag_made_archive
AFTER UPDATE OF archived_at ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
EXECUTE FUNCTION scadbuddy_needs_you_tag_made_archive();
