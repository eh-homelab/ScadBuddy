-- #9990: a fork of a filament preset (`filament/preset_forks.py`). A fork pins a base
-- preset at one of its versions and owns some keys; every other key of its document reads
-- through from the base at that version.
--
-- `base_id` is the base preset, `base_version` the base's version the fork follows, and
-- `own_keys` the keys the fork sets itself (a CHECK holds "name" in them; `ForkPin.of` sorts them). On a preset
-- that is no fork all three are NULL; on a fork all three are set. Each version row keeps
-- the pin it was written with, and the preset row's pin is its current version's.
-- `pulled` marks a version that a pull from the base wrote.
--
-- The foreign keys have no ON DELETE action, so neither a base with forks nor a base
-- version that a fork pins can be deleted.
ALTER TABLE filament_presets
    ADD COLUMN base_id bigint REFERENCES filament_presets (id),
    ADD COLUMN base_version integer,
    ADD COLUMN own_keys text[],
    ADD CONSTRAINT filament_presets_pin_whole CHECK (
        (base_id IS NULL) = (base_version IS NULL) AND (base_id IS NULL) = (own_keys IS NULL)
    ),
    ADD CONSTRAINT filament_presets_own_name CHECK ('name' = ANY (own_keys)),
    ADD CONSTRAINT filament_presets_pin_not_self CHECK (base_id <> id),
    ADD CONSTRAINT filament_presets_fork_manual CHECK (base_id IS NULL OR source = 'manual'),
    ADD CONSTRAINT filament_presets_pin_version FOREIGN KEY (base_id, base_version)
        REFERENCES filament_preset_versions (preset_id, version);

-- A base's forks.
CREATE INDEX filament_presets_forks ON filament_presets (base_id) WHERE base_id IS NOT NULL;

ALTER TABLE filament_preset_versions
    ADD COLUMN base_id bigint REFERENCES filament_presets (id),
    ADD COLUMN base_version integer,
    ADD COLUMN own_keys text[],
    ADD COLUMN pulled boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT filament_preset_versions_pin_whole CHECK (
        (base_id IS NULL) = (base_version IS NULL) AND (base_id IS NULL) = (own_keys IS NULL)
    ),
    ADD CONSTRAINT filament_preset_versions_own_name CHECK ('name' = ANY (own_keys)),
    ADD CONSTRAINT filament_preset_versions_pulled_fork CHECK (NOT pulled OR base_id IS NOT NULL),
    ADD CONSTRAINT filament_preset_versions_pin_version FOREIGN KEY (base_id, base_version)
        REFERENCES filament_preset_versions (preset_id, version);

-- The versions a fork's pin references: a delete of a version or a preset finds them here.
CREATE INDEX filament_preset_versions_pinned ON filament_preset_versions (base_id, base_version)
    WHERE base_id IS NOT NULL;
