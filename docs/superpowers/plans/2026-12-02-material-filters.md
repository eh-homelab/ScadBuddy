# Material filters, compare and my collection (#8071)

## Goal

- Find a material by its catalog values: fibre-reinforced, flame retardant, ESD safe,
  soluble, flexible, food contact, UV resistant, a lowest heat deflection temperature and a
  lowest tensile strength. A use preset (outdoor, car interior, strong, flexible, food
  contact) sets the filters in one click.
- Compare two materials side by side. The better value of each row is marked.
- My collection: for one line (a brand, a material and a subtype), the catalog colours that
  a spool holds and the colours that no spool holds.

It builds on #8070 (PR #9508): material values are properties of the `material` entity, and
`20261202T0412Z_catalog_value_basis.sql` seeds the usual datasheet keys.

## Tasks

1. **The use keys.** A new migration `20261202T0832Z_material_use_keys.sql` adds boolean keys
   to the `material` schema, by the merge rule of #8070. Test: `backend/tests/entities/test_properties.py`
   `test_the_seeded_material_keys` (Postgres, CI only). The msw mock schema
   (`frontend/src/mocks/features/entities.ts`) gets the same keys.
2. **The filters and presets.** `frontend/src/components/filament/materialFilters.ts`:
   `MaterialFilters`, `EMPTY_FILTERS`, `USE_PRESETS`, `materialFacts`, `filterMaterials`
   (the matches, and the count left out for a missing value). Test `materialFilters.test.ts`.
3. **The compare.** `frontend/src/components/filament/materialCompare.ts`: `COMPARED`
   (each compared key, its words and which way is better), `compareRows` (each row with
   the two values and `better`: `a`, `b` or `null`). Test `materialCompare.test.ts`.
4. **My collection.** `frontend/src/components/filament/colourCollection.ts`: `catalogKey`
   (the backend's `catalog.py` `catalog_key`), `spoolLines`, `lineMaterial`, `inLine`,
   `collection` (owned, missing, and the line's spool colours that the catalog lacks).
   Test `colourCollection.test.ts`.
5. **The finder UI.** `frontend/src/components/filament/MaterialFinder.tsx`: the presets,
   the filters, the matches with a Compare pick each, and the compare table. Shown above
   the Materials catalog in the Catalog tab (`frontend/src/pages/filament/CatalogTab.tsx`).
   Test `MaterialFinder.test.tsx`.
6. **The collection UI.** `frontend/src/components/filament/ColourCollection.tsx`: a line
   picker, the owned and missing colours as swatches. Shown above the Colours catalog.
   Test `ColourCollection.test.tsx`.
7. **Docs.** `docs/features/spools-and-filament.md`, a section "Material filters, compare
   and my collection (#8071)".

## Interfaces

No new route. The UI reads:

- `GET /filament/catalog/materials`, `/brands` and `/colours`;
- `GET /entity-kinds/material/properties` and `GET /entity-kinds/material/property-schema`;
- `GET /entities/material:<id>/properties` (the two compared materials' units and sources);
- `GET /filament/spools`.

## Rulings

1. **No new route.** Ruling: every view reads the routes above, so no Python or Go route
   changes and no copy needs to move with it. Why: the repo prefers existing reads, and each
   read is one a page of the Catalog tab already makes.
2. **The use flags are boolean keys of the `material` schema**: `fibre_reinforced`,
   `flame_retardant`, `esd_safe`, `soluble`, `food_contact` and `uv_resistant`. Ruling: a
   migration merges them as #8070 merged its keys; a key the schema has already keeps its
   own definition. Why: `filament_materials` has no such columns, and properties already
   have history, search, sources and the agent tools (#8070 Ruling 1).
3. **Flexible is the catalog column** `filament_materials.flexible`, not a new key. Ruling:
   the filter reads the column. Why: the column exists and the material form edits it.
4. **A missing value never passes a filter.** Ruling: a ticked flag needs `true`; a lowest
   value needs a number at or above it. The list says how many materials were left out
   only for a missing value. Archived materials are not listed. Why: a filter that passes
   an unknown value would show a material that may not do the job.
5. **The presets set the filters, which the person can change after.** Ruling:
   - Outdoor: UV resistant, heat deflection at least 60 °C.
   - Car interior: heat deflection at least 90 °C.
   - Strong: tensile strength at least 60 MPa.
   - Flexible: flexible.
   - Food contact: food contact.

   The numbers are ScadBuddy's own starting points, not a standard. Why: a preset is a
   quick start; the filters stay visible and editable.
6. **Which value is better.** Ruling: higher is better for tensile strength, elongation at
   break, flexural strength, flexural modulus, heat deflection temperature, impact
   strength and the most hours outside dry storage. `true` is better for flame retardant,
   ESD safe, UV resistant and food contact. `false` is better for needs an enclosure,
   abrasive, hygroscopic and needs a hardened nozzle. Density, the temperature ranges, the
   drying values, fibre-reinforced, soluble and flexible get no mark: they describe a
   material and do not rank it. Equal values, a missing value, and two units that differ
   get no mark. A value with no unit in its detail is read in the key's usual unit (the
   schema description's). A flag `false` on both sides is not a row: the catalog columns are
   never empty, so it says nothing.
7. **Compare takes two materials.** Ruling: each match has a Compare toggle; a third pick
   drops the oldest. The table shows each compared key that either material has, with the
   unit and the source of each value (`ValueSources`' badge, #8070). Why: two columns stay
   readable on a phone.
8. **A line is a brand, a material and a subtype.** Ruling: the lines offered are those of
   the unarchived spools, by their effective ids, named "Brand Material Subtype". A spool
   with no brand or no material is in no line. The view opens on the line with the most
   spools. Why: a person asks about a line they buy.
9. **A catalog colour is in a line** when its maker's key (`catalog_key`) is the key of the
   brand's name or of one of its aliases, and either its `material_name` key is the key of
   "material subtype" (of the material alone when the line has no subtype), or it has no
   `material_name` and its `material_id` is the line's material. Archived colours are left
   out. Why: the colour syncs name the maker's line in `material_name` (Bambu's "PLA
   Basic"); a person's row often has only the material.
10. **The colour read is the whole catalog, once.** Ruling: the view asks
    `GET /filament/catalog/colours` once when it opens, and each line keeps its colours by
    Ruling 9. Why: `q` searches the text columns only, so a colour with no material name
    (matched by `material_id`) would be lost; the Colours list on the same page reads the
    whole catalog too.
11. **A colour is owned** when an unarchived spool of the line has the same colour name
    key, or the same hex with alpha ignored. Ruling: the line's spools whose colour matches
    no catalog colour are listed apart, as "Not in the catalog". Why: a name is the
    maker's identity of a colour; a hex catches a spool named another way.
12. **Where it lives.** Ruling: the Catalog tab. Materials shows "Find a material" above
    its list; Colours shows "My collection" above its list. Why: both views read catalog
    rows, and the Catalog tab is where people edit them; no new tab or page route.
13. **No agent tool.** Ruling: the agent already reads the same data
    (`filament_catalog_list`, `entity_property_list`, `filament_spool_list`). Why: the
    views are reads of existing data; a tool can follow if the agent needs it.

## Checks

Local: frontend typecheck, eslint on the touched files, and each touched vitest file one at
a time. The migration's test needs Postgres and runs in CI.
