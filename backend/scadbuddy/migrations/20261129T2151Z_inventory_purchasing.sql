-- Inventory K3 (#9006, epic #6949; plan docs/superpowers/plans/2026-11-29-inventory-k3-purchasing-go.md
-- Task 2, rulings R-K3-2 and R-K3-3; spec 2026-11-21-inventory-and-purchasing-design.md
-- §6.5, §6.7). One purchasing model for every kind. The filament purchasing tables get
-- their generic names and keep their ids. Each spool type gets an item of kind `filament`
-- with the type's id and number, and each spool of a type gets a unit. The products and
-- their price points move into `supplier_offers` and `offer_price_points` with their ids.
-- An invoice line gets the one line model. The old names stay as views for one release.
-- Each rule writes one row of `inventory_k3_report`. No rule stops the migration: a row
-- that a rule cannot place is named in its report row.
--
-- Python still writes spools and spool types (`filament/spools.py`, `types.py`,
-- `capture.py`, `bambuddy_pull.py`, `csv_import.py`) and may not write a stock table, so
-- triggers keep the back-fill's rules in the writer's transaction (R-K3-11, #9006). A new
-- spool type gets its item with the properties `rgba` and `diameter_mm` (R-K3-12), and a
-- change of its code, colour name, brand, archive, colour or diameter goes to the item, as
-- does a rename of its brand. A writer that sets `item_id` or `unit_id` itself (Go's
-- `filament.receive`) gets no second item or unit. A spool gets its unit when it is made
-- with a type or first gets one; a type change moves the unit and its moves to the new
-- item; an archive retires the unit and a restore puts a retired unit back in stock; a
-- cost, label weight or type change re-costs a unit that no invoice line bought; a spool
-- whose type is cleared, or that is deleted, loses its unit. A spool type's `item_id` is never null, and
-- a spool has a `unit_id` exactly when it has a type. K4 moves the spool writers to Go and
-- drops these triggers.

-- No purchasing, spool or stock write may commit while the rows move. A pod of the
-- previous build waits here.
LOCK TABLE filament_suppliers, filament_supplier_products, filament_invoices,
    filament_invoice_lines, filament_price_points, filament_shopping_items,
    filament_spool_types, filament_spools, items, stock_units, stock_moves, supplier_offers,
    offer_price_points IN EXCLUSIVE MODE;

-- 10. What this migration placed, one row per rule, as `inventory_k1_report`.
CREATE TABLE inventory_k3_report (
    rule text PRIMARY KEY,
    count int NOT NULL,
    detail jsonb NOT NULL DEFAULT '[]'
);

-- The shop's minor units in one major unit, for its currency (`orders_currency`, default
-- USD). The exponent is `orders/currency.py` `minor_exponent`: these codes are its
-- exceptions, and every other code has 2.
CREATE FUNCTION inventory_shop_minor_units() RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT 10::numeric ^ CASE
            WHEN c.currency IN (
                'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX',
                'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
                'XAG', 'XAU', 'XBA', 'XBB', 'XBC', 'XBD', 'XDR', 'XPD', 'XPT', 'XSU', 'XTS',
                'XUA', 'XXX'
            ) THEN 0
            WHEN c.currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND') THEN 3
            WHEN c.currency IN ('CLF', 'UYW') THEN 4
            ELSE 2
        END
    FROM (SELECT upper(coalesce(
        (SELECT value #>> '{}' FROM settings WHERE name = 'orders_currency'), 'USD')) AS currency) c
$$;

-- 1. The generic names (R-K3-2). Each index and constraint whose name starts with the old
-- table name gets the new one. Every foreign key follows the rename by itself.
DO $$
DECLARE
    pair record;
    r record;
BEGIN
    FOR pair IN SELECT * FROM (VALUES
        ('filament_suppliers', 'suppliers'),
        ('filament_invoices', 'invoices'),
        ('filament_invoice_lines', 'invoice_lines'),
        ('filament_shopping_items', 'shopping_items')
    ) AS p (old, new)
    LOOP
        EXECUTE format('ALTER TABLE %I RENAME TO %I', pair.old, pair.new);
        FOR r IN
            SELECT i.relname FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
            WHERE x.indrelid = pair.new::regclass
                AND left(i.relname, length(pair.old) + 1) = pair.old || '_'
        LOOP
            EXECUTE format('ALTER INDEX %I RENAME TO %I', r.relname,
                pair.new || substr(r.relname, length(pair.old) + 1));
        END LOOP;
        -- A primary key or unique constraint took its index's new name above.
        FOR r IN
            SELECT c.conname FROM pg_constraint c
            WHERE c.conrelid = pair.new::regclass
                AND left(c.conname, length(pair.old) + 1) = pair.old || '_'
        LOOP
            EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', pair.new, r.conname,
                pair.new || substr(r.conname, length(pair.old) + 1));
        END LOOP;
    END LOOP;
END
$$;

-- 2. types_made_items: each spool type becomes an item of kind `filament` with the type's
-- id and number (#7169 D3: a type's number is never an item's, so a printed label keeps
-- its code). Its name is the type's name as a code resolves it (`codes/resolve.py`
-- `NAME_SQL`): the code and the colour name. An unarchived item's name is unique in its
-- kind (`items_kind_name`), so a type whose name an older type or a filament item has
-- takes its code ` (T-<number>)` after the name, and `item_names_changed` names it. The
-- back-fill makes the items oldest type first, so an older type keeps the plain name. The
-- trigger `filament_spool_types_item` (below) uses the same functions.
ALTER TABLE filament_spool_types ADD COLUMN item_id uuid UNIQUE REFERENCES items (id);

-- A type's name before the clash rule: its code and colour name, else its code.
CREATE FUNCTION filament_type_item_display(t filament_spool_types) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(nullif(btrim(concat_ws(' ', t.code, t.colour_name)), ''), 'T-' || t.number)
$$;

-- The item's name: the display cut to 180 characters, with ` (T-<number>)` after it when
-- the type is unarchived and another unarchived filament item has that name. The type's own
-- item is `item_id`; a type whose item is not made yet (the back-fill, an insert) gets the
-- type's id.
CREATE FUNCTION filament_type_item_name(t filament_spool_types) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN t.archived_at IS NULL AND EXISTS (
            SELECT 1 FROM items i
            WHERE i.kind_id = 'filament' AND i.archived_at IS NULL
                AND i.id <> coalesce(t.item_id, t.id)
                AND lower(i.name) = lower(left(filament_type_item_display(t), 180))
        ) THEN left(filament_type_item_display(t), 180) || ' (T-' || t.number || ')'
        ELSE left(filament_type_item_display(t), 180)
    END
$$;

-- The item's manufacturer: the type's brand name, else ''.
CREATE FUNCTION filament_type_item_manufacturer(t filament_spool_types) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT b.name FROM filament_brands b WHERE b.id = t.brand_id), '')
$$;

-- Make a type's item, with the type's id and number. It returns the item's id.
CREATE FUNCTION filament_type_make_item(t filament_spool_types) RETURNS uuid
LANGUAGE sql VOLATILE AS $$
    INSERT INTO items (id, kind_id, name, manufacturer, number, archived_at, created_at,
        updated_at)
    VALUES (t.id, 'filament', filament_type_item_name(t), filament_type_item_manufacturer(t),
        t.number, t.archived_at, t.created_at, t.updated_at)
    RETURNING id
$$;

-- The special type `filament_spool` needs the item properties `rgba` and `diameter_mm`
-- (#7950, R-K3-12). They mirror the type's columns on the entity `item:<id>`, as `actor`;
-- a value that is the same is not written again, so it publishes no history event.
CREATE FUNCTION filament_type_item_properties(t filament_spool_types, item uuid, actor jsonb)
RETURNS void
LANGUAGE sql VOLATILE AS $$
    INSERT INTO entities (kind, ref) VALUES ('item', item::text)
    ON CONFLICT (kind, ref) DO NOTHING;
    INSERT INTO entity_properties (entity_id, key, value, source, updated_by)
    SELECT e.id, p.key, p.value, 'spool_type', actor
    FROM entities e
    CROSS JOIN (VALUES ('rgba', to_jsonb(t.rgba)), ('diameter_mm', to_jsonb(t.diameter_mm)))
        AS p (key, value)
    WHERE e.kind = 'item' AND e.ref = item::text
    ON CONFLICT (entity_id, key) DO UPDATE
    SET value = EXCLUDED.value, source = EXCLUDED.source, updated_at = clock_timestamp(),
        updated_by = EXCLUDED.updated_by
    WHERE entity_properties.value IS DISTINCT FROM EXCLUDED.value;
$$;

CREATE TEMP TABLE inventory_k3_types ON COMMIT DROP AS
SELECT t.id, filament_type_item_display(t) AS display, NULL::text AS name
FROM filament_spool_types t;

-- One statement per type, so each type's clash check sees the items made before it.
DO $$
DECLARE
    t filament_spool_types;
BEGIN
    FOR t IN SELECT * FROM filament_spool_types ORDER BY created_at, id LOOP
        PERFORM filament_type_item_properties(t, filament_type_make_item(t),
            '{"kind": "provider", "principal": "inventory_k3_migration"}');
    END LOOP;
END
$$;

UPDATE filament_spool_types SET item_id = id;
ALTER TABLE filament_spool_types ALTER COLUMN item_id SET NOT NULL;

UPDATE inventory_k3_types k SET name = i.name FROM items i WHERE i.id = k.id;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'types_made_items', count(*), '[]' FROM inventory_k3_types;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'item_names_changed', count(*),
    coalesce(jsonb_agg(jsonb_build_object('item', id, 'type_name', display, 'name', name)
        ORDER BY id), '[]')
FROM inventory_k3_types WHERE name <> display;

-- 3. spools_made_units (R-K3-3): each spool of a type becomes a unit of the type's item.
-- The unit holds what was bought: the cost paid (the spool's own `cost_per_kg` for its
-- label grams, in the shop's minor units; the type's label grams when the spool has
-- none), the line and the day it came. With no `cost_per_kg` the cost is unknown. The spool stays the
-- source of grams, place and archive until K4, so the unit has no place; an archived
-- spool's unit is `retired`. One `receive` move per unit at that cost. The trigger
-- `filament_spools_unit` (below) uses the same function.
ALTER TABLE filament_spools ADD COLUMN unit_id uuid UNIQUE REFERENCES stock_units (id);

-- A typed spool's cost by the label weight rule: its `cost_per_kg` for its label grams
-- (the type's when the spool has none), in the shop's minor units. Null with no
-- `cost_per_kg` or no type.
CREATE FUNCTION filament_spool_rule_cost(s filament_spools) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT round(s.cost_per_kg * coalesce(s.label_weight_g, t.label_weight_g) / 1000
        * inventory_shop_minor_units(), 6)
    FROM filament_spool_types t WHERE t.id = s.type_id
$$;

-- Make a typed spool's unit and its receive move, as `actor`. It returns the unit's id.
CREATE FUNCTION filament_spool_make_unit(s filament_spools, actor jsonb) RETURNS uuid
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    item uuid;
    cost numeric := filament_spool_rule_cost(s);
    unit uuid := gen_random_uuid();
BEGIN
    SELECT t.item_id INTO item FROM filament_spool_types t WHERE t.id = s.type_id;
    -- The trigger runs before the row's foreign keys are checked: a missing type is the
    -- same refusal the foreign key gives.
    IF item IS NULL THEN
        RAISE foreign_key_violation USING
            MESSAGE = format('spool type %s does not exist', s.type_id),
            CONSTRAINT = 'filament_spools_type_id_fkey';
    END IF;
    INSERT INTO stock_units (id, item_id, status, cost_minor, cost_unknown, origin,
        invoice_line_id, retired_at, received_at, created_by)
    VALUES (unit, item,
        CASE WHEN s.archived_at IS NULL THEN 'in_stock' ELSE 'retired' END,
        coalesce(cost, 0), cost IS NULL,
        CASE WHEN s.invoice_line_id IS NULL THEN 'opening' ELSE 'invoice_line' END,
        s.invoice_line_id, s.archived_at, s.created_at, actor);
    INSERT INTO stock_moves (at, item_id, unit_id, kind, qty, unit_cost_minor, amount_minor,
        cost_unknown, reason, actor)
    VALUES (s.created_at, item, unit, 'receive', 1, coalesce(cost, 0), coalesce(cost, 0),
        cost IS NULL, 'inventory K3: a spool became a unit', actor);
    RETURN unit;
END
$$;

UPDATE filament_spools s
SET unit_id = filament_spool_make_unit(s,
    '{"kind": "provider", "principal": "inventory_k3_migration"}')
WHERE s.type_id IS NOT NULL;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_made_units', count(*), '[]' FROM filament_spools WHERE unit_id IS NOT NULL;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_with_no_cost', count(*),
    coalesce(jsonb_agg(jsonb_build_object('spool', s.id) ORDER BY s.id), '[]')
FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id
WHERE u.cost_unknown;

-- A spool with no type has no item, so it gets no unit.
INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_with_no_type', count(*),
    coalesce(jsonb_agg(jsonb_build_object('spool', id) ORDER BY id), '[]')
FROM filament_spools WHERE type_id IS NULL;

-- 4. products_made_offers: each product becomes an offer with the same id, for its type's
-- item. A URL that is not http(s) is never served as a link (R-K3-10): it goes to the
-- note, and `product_urls_to_note` names it. An offer's SKU has 1 to 100 characters: a
-- longer SKU is cut, an empty one gets `PRODUCT-` and the start of the id, and
-- `skus_changed` names each. Unarchived offers of one supplier and item whose SKUs are then
-- the same (`supplier_offers_sku`) keep the first one, an unchanged SKU first and then by id;
-- each other one gets ` (P-` and the start of its id `)`, with its SKU cut to fit 100.
CREATE TEMP TABLE inventory_k3_products ON COMMIT DROP AS
SELECT p.id, p.supplier_id, t.item_id, p.sku, p.pack_size, p.note, p.archived_at,
    p.created_at, p.updated_at, nullif(btrim(p.product_url), '') AS url,
    CASE WHEN btrim(p.sku) = '' THEN 'PRODUCT-' || left(p.id::text, 8)
        ELSE left(p.sku, 100) END AS new_sku
FROM filament_supplier_products p
JOIN filament_spool_types t ON t.id = p.type_id;

UPDATE inventory_k3_products p
SET new_sku = left(p.new_sku, 87) || ' (P-' || left(p.id::text, 8) || ')'
FROM (
    SELECT id, row_number() OVER (
            PARTITION BY supplier_id, item_id, upper(new_sku)
            ORDER BY new_sku <> sku, id) AS n
    FROM inventory_k3_products WHERE archived_at IS NULL
) r
WHERE r.id = p.id AND r.n > 1;

INSERT INTO supplier_offers (id, supplier_id, item_id, sku, url, pack_size, note,
    archived_at, created_at, updated_at)
SELECT id, supplier_id, item_id, new_sku,
    CASE WHEN url ~* '^https?://' THEN url END,
    pack_size,
    CASE WHEN url IS NULL OR url ~* '^https?://' THEN note
        ELSE concat_ws(E'\n', nullif(note, ''), url) END,
    archived_at, created_at, updated_at
FROM inventory_k3_products;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'products_made_offers', count(*), '[]' FROM inventory_k3_products;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'product_urls_to_note', count(*),
    coalesce(jsonb_agg(jsonb_build_object('offer', id, 'url', url) ORDER BY id), '[]')
FROM inventory_k3_products WHERE url IS NOT NULL AND url !~* '^https?://';

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'skus_changed', count(*),
    coalesce(jsonb_agg(jsonb_build_object('offer', id, 'sku', sku, 'new_sku', new_sku)
        ORDER BY id), '[]')
FROM inventory_k3_products WHERE new_sku <> sku;

-- Each price point keeps its id. An invoice price names its line once, as before.
INSERT INTO offer_price_points (id, offer_id, price, currency, on_date, source,
    invoice_line_id, created_at)
SELECT id, product_id, price, currency, on_date, source, invoice_line_id, created_at
FROM filament_price_points;
CREATE UNIQUE INDEX offer_price_points_line ON offer_price_points (invoice_line_id)
    WHERE invoice_line_id IS NOT NULL;

-- 5. The one line model (ruling 6, §6.7). `quantity` counts the packs billed; `pack_size`
-- is the offer's, else 1; `received_units` null means `quantity × pack_size`. A line
-- names an item or proposes one; `adopt_ids` are units the line fills in at confirm.
ALTER TABLE invoice_lines
    ADD COLUMN kind text NOT NULL DEFAULT 'stock' CHECK (kind IN ('stock', 'expense', 'asset')),
    ADD COLUMN item_id uuid REFERENCES items (id),
    ADD COLUMN offer_id uuid REFERENCES supplier_offers (id),
    ADD COLUMN pack_size numeric(20,6) NOT NULL DEFAULT 1 CHECK (pack_size > 0),
    ADD COLUMN received_units numeric(20,6) CHECK (received_units > 0),
    ADD COLUMN proposed_item jsonb,
    ADD COLUMN adopt_ids uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN received_at date;

UPDATE invoice_lines l SET
    item_id = t.item_id
FROM filament_spool_types t WHERE t.id = l.type_id;

UPDATE invoice_lines l SET
    offer_id = p.id,
    pack_size = p.pack_size
FROM filament_supplier_products p WHERE p.id = l.supplier_product_id;

UPDATE invoice_lines SET
    proposed_item = jsonb_build_object('kind', 'filament', 'spool_type', proposed_type)
WHERE proposed_type IS NOT NULL;

-- lines_missing_spools: a line's `update_spool_ids` that name no spool, or a spool with
-- no unit, are not adopted, and the rule names them.
CREATE TEMP TABLE inventory_k3_adopt ON COMMIT DROP AS
SELECT l.id AS line_id, o.n, o.spool_id, s.id AS found, s.unit_id
FROM invoice_lines l
CROSS JOIN LATERAL unnest(l.update_spool_ids) WITH ORDINALITY AS o (spool_id, n)
LEFT JOIN filament_spools s ON s.id = o.spool_id;

UPDATE invoice_lines l SET adopt_ids = a.units
FROM (
    SELECT line_id, array_agg(unit_id ORDER BY n) AS units
    FROM inventory_k3_adopt WHERE unit_id IS NOT NULL GROUP BY line_id
) a
WHERE a.line_id = l.id;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'lines_missing_spools', count(*),
    coalesce(jsonb_agg(jsonb_build_object('line', line_id, 'missing', missing,
        'no_unit', no_unit) ORDER BY line_id), '[]')
FROM (
    SELECT line_id,
        coalesce(jsonb_agg(spool_id ORDER BY n) FILTER (WHERE found IS NULL), '[]') AS missing,
        coalesce(jsonb_agg(spool_id ORDER BY n) FILTER (WHERE found IS NOT NULL
            AND unit_id IS NULL), '[]') AS no_unit
    FROM inventory_k3_adopt
    GROUP BY line_id
    HAVING bool_or(unit_id IS NULL)
) m;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'lines_back_filled', count(*), '[]'
FROM invoice_lines
WHERE item_id IS NOT NULL OR offer_id IS NOT NULL OR proposed_item IS NOT NULL
    OR cardinality(adopt_ids) > 0;

ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_update_ids;
ALTER TABLE invoice_lines
    DROP COLUMN type_id,
    DROP COLUMN supplier_product_id,
    DROP COLUMN proposed_type,
    DROP COLUMN update_spool_ids,
    ADD CONSTRAINT invoice_lines_adopt_ids CHECK (cardinality(adopt_ids) <= quantity * pack_size);
CREATE INDEX invoice_lines_item ON invoice_lines (item_id) WHERE item_id IS NOT NULL;
CREATE INDEX invoice_lines_offer ON invoice_lines (offer_id) WHERE offer_id IS NOT NULL;

-- The old product and price tables go; their rows are offers and offer prices now.
DROP TABLE filament_price_points;
DROP TABLE filament_supplier_products;

-- 6. A line's links to other entities (§6.7). `share` splits the line's cost between its
-- links. An expense line's link writes one consumer row, a maintenance event or an order
-- cost entry, which the link names (ruling 3).
CREATE TABLE invoice_line_links (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    line_id uuid NOT NULL REFERENCES invoice_lines (id) ON DELETE CASCADE,
    entity_id uuid NOT NULL REFERENCES entities (id),
    share numeric(20,6) CHECK (share > 0),
    maintenance_event_id uuid REFERENCES printer_maintenance_events (id) ON DELETE SET NULL,
    cost_entry_id text REFERENCES order_cost_entries (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    created_by jsonb NOT NULL,
    UNIQUE (line_id, entity_id)
);
-- The foreign key check when an entity row goes reads it.
CREATE INDEX invoice_line_links_entity ON invoice_line_links (entity_id);

-- 7. An order's purchase source names the invoice line it was bought on (§6.7).
ALTER TABLE order_item_sources ADD COLUMN invoice_line_id uuid REFERENCES invoice_lines (id);
CREATE INDEX order_item_sources_invoice_line ON order_item_sources (invoice_line_id)
    WHERE invoice_line_id IS NOT NULL;

-- 8. The shopping list for every item (§6.5). A row names an item (or free text), a
-- quantity in packs and an optional offer. `shopping_auto_add` is the per-item toggle of
-- the low-stock auto-add. A filament item keeps it off: the setting
-- `filament_shopping_auto_add_empty` stays the toggle of "a spool ran out".
ALTER TABLE shopping_items
    ADD COLUMN item_id uuid REFERENCES items (id),
    ADD COLUMN offer_id uuid REFERENCES supplier_offers (id);
UPDATE shopping_items s SET item_id = t.item_id
FROM filament_spool_types t WHERE t.id = s.type_id;
ALTER TABLE shopping_items RENAME COLUMN quantity_spools TO quantity_packs;
ALTER TABLE shopping_items
    RENAME CONSTRAINT shopping_items_quantity_spools_check TO shopping_items_quantity_packs_check;
ALTER TABLE shopping_items DROP COLUMN type_id;
CREATE INDEX shopping_items_pending_item ON shopping_items (item_id) WHERE status = 'pending';

ALTER TABLE items ADD COLUMN shopping_auto_add boolean NOT NULL DEFAULT false;

-- 9. The old names, for one release, so a pod of the previous build keeps working during
-- the roll (R-K3-2). The supplier, invoice and shopping views are automatically
-- updatable. The shopping view's `type_id` is the item's id, which is its type's id
-- (step 2). An old pod reads it as a spool type's id, so the view holds the free text rows
-- and the rows of a spool type's item only; an old pod's list and clear never see another
-- kind's row. The line, product and price views are read only: a write to them fails (the
-- K1 rollout note, #8439).
CREATE VIEW filament_suppliers AS SELECT * FROM suppliers;
CREATE VIEW filament_invoices AS SELECT * FROM invoices;
CREATE VIEW filament_shopping_items AS
SELECT id, item_id AS type_id, material, subtype, brand, colour_name,
    quantity_packs AS quantity_spools, note, status, purchased_at, created_at, updated_at,
    empty_spool_id
FROM shopping_items s
WHERE s.item_id IS NULL
    OR EXISTS (SELECT 1 FROM filament_spool_types t WHERE t.item_id = s.item_id);

CREATE VIEW filament_invoice_lines AS
SELECT l.id, l.invoice_id, l.position, l.description, l.sku, l.quantity, l.unit_price,
    l.line_subtotal, l.line_tax, l.line_total, l.allocated_cost, l.tax_basis, l.colour_code,
    t.id AS type_id, l.offer_id AS supplier_product_id,
    CASE WHEN l.proposed_item ->> 'kind' = 'filament' THEN l.proposed_item -> 'spool_type' END
        AS proposed_type,
    coalesce((
        SELECT array_agg(s.id ORDER BY a.n)
        FROM unnest(l.adopt_ids) WITH ORDINALITY AS a (unit_id, n)
        JOIN filament_spools s ON s.unit_id = a.unit_id
    ), '{}') AS update_spool_ids,
    l.created_at, l.updated_at
FROM invoice_lines l
LEFT JOIN filament_spool_types t ON t.item_id = l.item_id;

CREATE VIEW filament_supplier_products AS
SELECT o.id, o.supplier_id, t.id AS type_id, o.sku, o.url AS product_url,
    o.pack_size::integer AS pack_size, o.note, o.archived_at, o.created_at, o.updated_at
FROM supplier_offers o
JOIN filament_spool_types t ON t.item_id = o.item_id;

CREATE VIEW filament_price_points AS
SELECT p.id, p.offer_id AS product_id, p.price, p.currency, p.on_date, p.source,
    p.invoice_line_id, p.created_at, p.created_at AS updated_at
FROM offer_price_points p
JOIN supplier_offers o ON o.id = p.offer_id
JOIN filament_spool_types t ON t.item_id = o.item_id;

COMMENT ON VIEW filament_suppliers IS
    'Inventory K3 (#9006, R-K3-2): the old name of suppliers. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_invoices IS
    'Inventory K3 (#9006, R-K3-2): the old name of invoices. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_shopping_items IS
    'Inventory K3 (#9006, R-K3-2): the old shape of shopping_items, its free text and spool type rows. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_invoice_lines IS
    'Inventory K3 (#9006, R-K3-2): the old columns of invoice_lines, read only. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_supplier_products IS
    'Inventory K3 (#9006, R-K3-2): the filament offers in the old shape, read only. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_price_points IS
    'Inventory K3 (#9006, R-K3-2): the filament offer prices in the old shape, read only. Drop after K3''s release (#9011).';

-- 11. The spool writers keep the rules (R-K3-11). A spool has a unit exactly when it has a
-- type. The triggers come after the back-fill, so it fires none of them. No trigger
-- function writes the table its trigger is on: each sets its own row's `NEW`, or writes
-- `items`, the entity tables and the stock tables, so none fires another of these triggers.
ALTER TABLE filament_spools ADD CONSTRAINT filament_spools_unit_when_typed
    CHECK ((type_id IS NULL) = (unit_id IS NULL));

-- The actor of a trigger's stock rows: `scadbuddy.actor` when the writer set an object,
-- else the trigger's own provider actor.
CREATE FUNCTION filament_stock_trigger_actor() RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN jsonb_typeof(scadbuddy_actor()) = 'object' THEN scadbuddy_actor()
        ELSE '{"kind": "provider", "principal": "filament_stock_trigger"}'::jsonb END
$$;

-- A new spool type gets its item, unless the writer made it first and set `item_id` (Go's
-- `filament.receive` does that for a proposed type, and writes its properties). An edit of
-- its code, colour name, brand, archive, colour or diameter goes to the item and its
-- properties. The type stays the item's source until K5.
CREATE FUNCTION filament_spool_types_item() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.item_id := filament_type_make_item(NEW);
    ELSE
        UPDATE items SET name = filament_type_item_name(NEW),
            manufacturer = filament_type_item_manufacturer(NEW),
            archived_at = NEW.archived_at, updated_at = now()
        WHERE id = NEW.item_id;
    END IF;
    PERFORM filament_type_item_properties(NEW, NEW.item_id, filament_stock_trigger_actor());
    RETURN NEW;
END
$$;
CREATE TRIGGER filament_spool_types_item_insert
BEFORE INSERT ON filament_spool_types
FOR EACH ROW WHEN (NEW.item_id IS NULL)
EXECUTE FUNCTION filament_spool_types_item();
CREATE TRIGGER filament_spool_types_item_update
BEFORE UPDATE OF code, colour_name, brand_id, archived_at, rgba, diameter_mm
ON filament_spool_types
FOR EACH ROW
WHEN (OLD.code IS DISTINCT FROM NEW.code OR OLD.colour_name IS DISTINCT FROM NEW.colour_name
    OR OLD.brand_id IS DISTINCT FROM NEW.brand_id
    OR OLD.archived_at IS DISTINCT FROM NEW.archived_at
    OR OLD.rgba IS DISTINCT FROM NEW.rgba OR OLD.diameter_mm IS DISTINCT FROM NEW.diameter_mm)
EXECUTE FUNCTION filament_spool_types_item();

-- A brand's rename goes to the manufacturer of each of its types' items.
CREATE FUNCTION filament_brands_item_manufacturer() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE items i SET manufacturer = NEW.name, updated_at = now()
    FROM filament_spool_types t
    WHERE t.brand_id = NEW.id AND i.id = t.item_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER filament_brands_item_manufacturer
AFTER UPDATE OF name ON filament_brands
FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
EXECUTE FUNCTION filament_brands_item_manufacturer();

-- Refuse to drop a spool's unit that holds more than its receive move, or (`keep_bought`)
-- that an invoice line bought. A dropped unit leaves the lines that adopt it. A refusal
-- raises SQLSTATE `SB409` (class `SB`, ScadBuddy's own): `filament/spools.py` turns it into
-- `SpoolUnitLockedError`, and the spool routes answer that as a 409 `spool_unit_locked`.
CREATE FUNCTION filament_spool_unit_droppable(spool uuid, unit uuid, keep_bought boolean)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM stock_moves WHERE unit_id = unit AND kind <> 'receive') THEN
        RAISE EXCEPTION 'spool % has stock moves besides its receive, so it keeps its unit', spool
            USING ERRCODE = 'SB409';
    END IF;
    IF keep_bought AND EXISTS (
        SELECT 1 FROM stock_units WHERE id = unit AND invoice_line_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'spool % was bought on an invoice line, so its type cannot be cleared',
            spool USING ERRCODE = 'SB409';
    END IF;
END
$$;

CREATE FUNCTION filament_spool_drop_unit(unit uuid) RETURNS void
LANGUAGE sql AS $$
    UPDATE invoice_lines SET adopt_ids = array_remove(adopt_ids, unit)
    WHERE adopt_ids @> ARRAY[unit];
    DELETE FROM stock_moves WHERE unit_id = unit;
    DELETE FROM stock_units WHERE id = unit;
$$;

-- A spool made with a type, or first typed, gets its unit, unless the writer made it first
-- and set `unit_id` (Go's `filament.receive` does that). A type change moves the unit
-- and its moves to the new type's item. A cleared type drops the unit after the row
-- update (`filament_spools_unit_after`), when no row names it.
CREATE FUNCTION filament_spools_unit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    item uuid;
BEGIN
    IF NEW.type_id IS NULL THEN
        IF TG_OP = 'UPDATE' AND OLD.unit_id IS NOT NULL THEN
            PERFORM filament_spool_unit_droppable(OLD.id, OLD.unit_id, true);
            NEW.unit_id := NULL;
        END IF;
    ELSIF NEW.unit_id IS NULL THEN
        NEW.unit_id := filament_spool_make_unit(NEW, filament_stock_trigger_actor());
    ELSIF TG_OP = 'UPDATE' AND NEW.unit_id = OLD.unit_id THEN
        SELECT item_id INTO STRICT item FROM filament_spool_types WHERE id = NEW.type_id;
        UPDATE stock_units SET item_id = item WHERE id = OLD.unit_id;
        UPDATE stock_moves SET item_id = item WHERE unit_id = OLD.unit_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER filament_spools_unit_insert
BEFORE INSERT ON filament_spools
FOR EACH ROW WHEN (NEW.type_id IS NOT NULL AND NEW.unit_id IS NULL)
EXECUTE FUNCTION filament_spools_unit();
CREATE TRIGGER filament_spools_unit_update
BEFORE UPDATE OF type_id ON filament_spools
FOR EACH ROW WHEN (OLD.type_id IS DISTINCT FROM NEW.type_id)
EXECUTE FUNCTION filament_spools_unit();

-- A spool's archive retires its unit at the archive's time, and a restore puts a `retired`
-- unit back in stock: the back-fill's rule. A restore keeps any other status.
CREATE FUNCTION filament_spools_unit_archive() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.archived_at IS NULL THEN
        UPDATE stock_units SET status = 'in_stock', retired_at = NULL
        WHERE id = NEW.unit_id AND status = 'retired';
    ELSE
        UPDATE stock_units SET status = 'retired', retired_at = NEW.archived_at
        WHERE id = NEW.unit_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER filament_spools_unit_archive
BEFORE UPDATE OF archived_at ON filament_spools
FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at AND NEW.unit_id IS NOT NULL)
EXECUTE FUNCTION filament_spools_unit_archive();

-- A spool's `cost_per_kg`, `label_weight_g` or type change re-costs its unit and the unit's
-- receive move by the label weight rule (`filament_spool_rule_cost`), when the unit has no
-- invoice line and its cost is unknown or is the rule's cost before the change. A unit
-- bought on an invoice line keeps the price paid, and a cost another writer set stays.
-- The trigger's name sorts after `filament_spools_unit_update`, so a type change has moved
-- the unit to its new item first.
CREATE FUNCTION filament_spools_unit_cost() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    before numeric := filament_spool_rule_cost(OLD);
    cost numeric := filament_spool_rule_cost(NEW);
BEGIN
    UPDATE stock_units
    SET cost_minor = coalesce(cost, 0), cost_unknown = cost IS NULL
    WHERE id = NEW.unit_id AND invoice_line_id IS NULL
        AND (cost_unknown OR cost_minor = before);
    IF FOUND THEN
        UPDATE stock_moves
        SET unit_cost_minor = coalesce(cost, 0), amount_minor = round(qty * coalesce(cost, 0), 6),
            cost_unknown = cost IS NULL
        WHERE unit_id = NEW.unit_id AND kind = 'receive';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER filament_spools_unit_update_cost
BEFORE UPDATE OF cost_per_kg, label_weight_g, type_id ON filament_spools
FOR EACH ROW
WHEN ((OLD.cost_per_kg IS DISTINCT FROM NEW.cost_per_kg
        OR OLD.label_weight_g IS DISTINCT FROM NEW.label_weight_g
        OR OLD.type_id IS DISTINCT FROM NEW.type_id)
    AND NEW.unit_id IS NOT NULL AND OLD.unit_id = NEW.unit_id)
EXECUTE FUNCTION filament_spools_unit_cost();

-- Drop the unit of a spool whose type was cleared, or that was deleted. A deleted spool's
-- unit goes even when an invoice line bought it: the line keeps its own record.
CREATE FUNCTION filament_spools_unit_after() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        PERFORM filament_spool_unit_droppable(OLD.id, OLD.unit_id, false);
    END IF;
    PERFORM filament_spool_drop_unit(OLD.unit_id);
    RETURN NULL;
END
$$;
CREATE TRIGGER filament_spools_unit_cleared
AFTER UPDATE OF type_id ON filament_spools
FOR EACH ROW WHEN (OLD.unit_id IS NOT NULL AND NEW.unit_id IS NULL)
EXECUTE FUNCTION filament_spools_unit_after();
CREATE TRIGGER filament_spools_unit_deleted
AFTER DELETE ON filament_spools
FOR EACH ROW WHEN (OLD.unit_id IS NOT NULL)
EXECUTE FUNCTION filament_spools_unit_after();
