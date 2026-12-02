-- #9405: two more writes that change the unknown trays (`GET /filament/unknown-trays`, Go
-- `internal/unknowntrays` `List`) publish `needs_you.changed` for that list, as
-- `*_needs_you_flow_events.sql` describes (deferred to commit, one event per list per
-- transaction).

-- A spool that can fill a tray moves to another place while an unknown tray waits. The list
-- shows its place name, and `rank.go` sorts placed spools apart from unplaced ones.
CREATE CONSTRAINT TRIGGER needs_you_unknown_candidate_move
AFTER UPDATE OF location_id ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.location_id IS DISTINCT FROM NEW.location_id AND NEW.archived_at IS NULL)
EXECUTE FUNCTION scadbuddy_needs_you_unknown_candidate();

-- A new tray place for a tray that is unknown already. The list shows the tray place's name
-- (`list.go` `readRows`).
CREATE FUNCTION scadbuddy_needs_you_unknown_place_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_unknown_trays u
             WHERE u.printer_id = NEW.printer_id AND u.ams_id = NEW.ams_id
               AND u.tray_id = NEW.tray_id) THEN
    PERFORM scadbuddy_needs_you_changed('unknown_trays');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_unknown_place_insert
AFTER INSERT ON filament_locations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.tray_id IS NOT NULL AND NEW.archived_at IS NULL)
EXECUTE FUNCTION scadbuddy_needs_you_unknown_place_insert();
