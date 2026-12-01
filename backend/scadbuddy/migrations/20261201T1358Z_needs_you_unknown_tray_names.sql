-- #9389: the unknown trays (`GET /filament/unknown-trays`, Go `internal/unknowntrays`
-- `List`) also show printer and place names and the spools that can fill a tray. These
-- triggers publish `needs_you.changed` for that list when one of them changes, as
-- `*_needs_you_flow_events.sql` describes (deferred to commit, one event per list per
-- transaction). A tag-made spool that ages out of `made_from_tags` changes no row, so the
-- page's slow read shows it (`frontend/src/lib/followedRead.ts`).

-- A printer rename, when an unknown tray or a spool made from a tag names the printer.
-- The window is `made_from_tags`' own (`list.go` `madeWindow`).
CREATE FUNCTION scadbuddy_needs_you_unknown_printer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_unknown_trays u WHERE u.printer_id = NEW.id)
     OR EXISTS (SELECT 1 FROM filament_spool_events e
                JOIN filament_spools s ON s.id = e.spool_id
                WHERE e.printer_id = NEW.id AND e.kind = 'created'
                  AND e.data->>'by' = 'rfid_capture' AND s.archived_at IS NULL
                  AND e.at > now() - interval '24 hours') THEN
    PERFORM scadbuddy_needs_you_changed('unknown_trays');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_unknown_printer
AFTER UPDATE OF name ON printers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.name IS DISTINCT FROM NEW.name)
EXECUTE FUNCTION scadbuddy_needs_you_unknown_printer();

-- A place change the list shows: the tray place of an unknown tray (its name, or which
-- tray it is), or the place of a spool that can fill one.
CREATE FUNCTION scadbuddy_needs_you_unknown_place() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_unknown_trays u
             WHERE (u.printer_id = OLD.printer_id AND u.ams_id = OLD.ams_id
                    AND u.tray_id = OLD.tray_id)
                OR (u.printer_id = NEW.printer_id AND u.ams_id = NEW.ams_id
                    AND u.tray_id = NEW.tray_id))
     OR (EXISTS (SELECT 1 FROM filament_unknown_trays)
         AND EXISTS (SELECT 1 FROM filament_spools s
                     WHERE s.location_id = NEW.id AND s.archived_at IS NULL)) THEN
    PERFORM scadbuddy_needs_you_changed('unknown_trays');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_unknown_place
AFTER UPDATE ON filament_locations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN ((OLD.name, OLD.archived_at, OLD.printer_id, OLD.ams_id, OLD.tray_id)
      IS DISTINCT FROM (NEW.name, NEW.archived_at, NEW.printer_id, NEW.ams_id, NEW.tray_id))
EXECUTE FUNCTION scadbuddy_needs_you_unknown_place();

-- A spool that starts or stops being a candidate (made, archived or restored) while an
-- unknown tray waits.
CREATE FUNCTION scadbuddy_needs_you_unknown_candidate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM filament_unknown_trays) THEN
    PERFORM scadbuddy_needs_you_changed('unknown_trays');
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER needs_you_unknown_candidate_insert
AFTER INSERT ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.archived_at IS NULL)
EXECUTE FUNCTION scadbuddy_needs_you_unknown_candidate();

CREATE CONSTRAINT TRIGGER needs_you_unknown_candidate_archive
AFTER UPDATE OF archived_at ON filament_spools
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
EXECUTE FUNCTION scadbuddy_needs_you_unknown_candidate();
