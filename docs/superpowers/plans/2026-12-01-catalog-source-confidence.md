# A source and confidence level for each catalog value and colour (#8070)

## Goal

- A material value records its value, unit, test method and source.
- A catalog colour records how its hex is known. The UI shows an exact colour as a solid
  swatch and an approximate one as a dashed swatch. A maker's wrong hex stays beside the
  corrected one.

## Files

- `backend/scadbuddy/migrations/20261202T0412Z_catalog_value_basis.sql`: the new columns,
  the trigger that clears a stale detail, the colour back-fill and the `material` keys.
- `backend/scadbuddy/entities/properties.py`, `entities/registry.py`,
  `api/entity_properties.py`: the property detail.
- `backend/scadbuddy/filament/models.py`, `filament/catalog.py`,
  `filament/colour_catalog.py`: the colour basis and the maker's hex.
- `frontend/src/components/filament/RgbaSwatch.tsx`, `CatalogList.tsx`, `catalogs.ts`,
  `CatalogColourPick.tsx`; `frontend/src/components/entities/ValueSources.tsx`, `api.ts`;
  the msw mocks `frontend/src/mocks/features/entities.ts` and `mocks/features/filament/`.
- `agent/src/tools/entities.ts`: `entity_property_set` takes `detail`.
- `docs/features/spools-and-filament.md`, `docs/architecture/data.md`.

## Rulings

1. **Material values are entity properties.** A material is already an entity kind
   (`material`). Its values are number properties. No new table and no new route: the
   property store already has history, schemas, search and the agent tools.
2. **A property row gets an optional detail: `unit`, `method` and `basis`.** Three nullable
   columns on `entity_properties`. `basis` is `datasheet`, `measured` or `approximate`.
   The detail is generic, so any kind's value can carry it. The name `basis` keeps it apart
   from the row's `source`, which names the writer (`manual` or an import).
3. **Only `PATCH /entities/{ref}/properties` writes a detail**, in `detail` beside `set`.
   A detail needs a value after the patch. A patch may send `detail` alone. The row
   routes' `properties` and Go's item writes send values only.
4. **A new value clears its old detail.** A `BEFORE UPDATE` trigger clears the detail when
   the value changes and the write gives no new detail. So every writer (Python, Go, the
   row routes) follows the rule, and the shared upsert SQL does not change.
5. **The history keeps values only.** A detail-only write publishes no event. The current
   detail is on the property.
6. **The `material` schema gets the usual datasheet keys**: `tensile_strength` and
   `elongation_at_break` (ISO 527), `flexural_strength` and `flexural_modulus` (ISO 178),
   `heat_deflection_temp` (ISO 75) and `impact_strength` (ISO 179). Each is a number whose
   description gives the usual unit and test. The migration merges them; a key the schema
   already has keeps its own definition. #8071 can filter on these keys.
7. **A colour gets `rgba_basis`**: `official`, `measured`, `corrected` or `approximate`.
   The first three are exact. Default `approximate`.
8. **Back-fill by source.** A row a sync still owns (`synced_at` set) takes its source's
   basis: Bambu Studio's colour codes are `official` (the maker's own table);
   filamentcolors.xyz is `measured` ([its About page](https://filamentcolors.xyz/about/):
   "We use a colorimeter to find the LAB color of physical printed swatches"); Bambuddy's
   catalog and a person's row are `approximate`. Each sync writes its basis the same way.
9. **The maker's wrong hex is `vendor_rgba`**, a column beside `rgba`. A write that sets
   `rgba_basis` to `corrected` and a new `rgba`, and sends no `vendor_rgba`, keeps the old
   `rgba` as `vendor_rgba` when the row has none.
10. **A person's new hex with no basis is `approximate`**, as a person's insert weight is
    `person` (#7280). The catalog form always sends the basis with the hex.
11. **`rgba_basis` is a value a sync writes** (`_SYNCED_VALUES`), so a person's change of
    it keeps the syncs off the row. No sync writes `vendor_rgba`.
12. **UI**: `RgbaSwatch` takes `approximate`, which draws a dashed ring; an exact swatch
    keeps its solid ring. The colours catalog shows the basis in words and the maker's hex
    beside the colour. A material's edit area has a "Values and sources" panel: each number
    value with its unit, method and basis, edited in place. A datasheet or measured value
    has a solid badge, an approximate one a dashed badge, as the swatches. Why: one visual
    sign (solid is exact, dashed is a guess) for colours and values; the swatch is hidden
    from assistive tech, so the words beside it say the same.
13. **The colour form resets the basis on a new hex.** When the person changes the hex and
    has not picked a basis in this edit, the form sets "How the colour is known" to
    Approximate, and the save sends the basis shown with the hex. Why: a typed hex is a
    guess until the person says otherwise, and the form never saves a new hex with the old
    row's `official` or `measured`.
14. **The agent's `entity_property_set` takes `detail`.** Why: every property write the
    UI can do, the agent can do too.

## Checks

Local: ruff and mypy on the touched Python files; frontend typecheck, eslint on the touched
files and the touched vitest files one at a time; agent typecheck. The database tests run
in CI.
