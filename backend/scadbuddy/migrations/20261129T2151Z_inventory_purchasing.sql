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
-- `item_id` on a spool type and `unit_id` on a spool stay nullable. A spool with no type
-- has no item for its unit. The spool and type writers outside purchasing
-- (`filament/spools.py`, `types.py`, `capture.py`, `bambuddy_pull.py`) do not make an item
-- or a unit until K4 and K5.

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

-- The system actor of every row this migration writes.
CREATE TEMP TABLE inventory_k3_actor ON COMMIT DROP AS
SELECT '{"kind": "provider", "principal": "inventory_k3_migration"}'::jsonb AS actor;

-- The shop's currency (`orders_currency`, default USD) and its minor units in one major
-- unit. The exponent is `orders/currency.py` `minor_exponent`: these codes are its
-- exceptions, and every other code has 2.
CREATE TEMP TABLE inventory_k3_shop ON COMMIT DROP AS
SELECT c.currency, 10::numeric ^ CASE
        WHEN c.currency IN (
            'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX',
            'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
            'XAG', 'XAU', 'XBA', 'XBB', 'XBC', 'XBD', 'XDR', 'XPD', 'XPT', 'XSU', 'XTS',
            'XUA', 'XXX'
        ) THEN 0
        WHEN c.currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND') THEN 3
        WHEN c.currency IN ('CLF', 'UYW') THEN 4
        ELSE 2
    END AS minor
FROM (SELECT upper(coalesce(
    (SELECT value #>> '{}' FROM settings WHERE name = 'orders_currency'), 'USD')) AS currency) c;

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
-- takes its code ` (T-<number>)` after the name, and `item_names_changed` names it.
ALTER TABLE filament_spool_types ADD COLUMN item_id uuid UNIQUE REFERENCES items (id);

CREATE TEMP TABLE inventory_k3_types ON COMMIT DROP AS
SELECT t.id, t.number, t.archived_at, t.created_at, t.updated_at,
    coalesce(b.name, '') AS manufacturer,
    coalesce(nullif(btrim(concat_ws(' ', t.code, t.colour_name)), ''), 'T-' || t.number) AS display,
    NULL::text AS name
FROM filament_spool_types t
LEFT JOIN filament_brands b ON b.id = t.brand_id;

UPDATE inventory_k3_types k SET name = CASE
    WHEN k.archived_at IS NULL AND (
        EXISTS (
            SELECT 1 FROM inventory_k3_types o
            WHERE o.archived_at IS NULL AND lower(left(o.display, 180)) = lower(left(k.display, 180))
                AND (o.created_at, o.id) < (k.created_at, k.id)
        )
        OR EXISTS (
            SELECT 1 FROM items i
            WHERE i.kind_id = 'filament' AND i.archived_at IS NULL
                AND lower(i.name) = lower(left(k.display, 180))
        )
    ) THEN left(k.display, 180) || ' (T-' || k.number || ')'
    ELSE left(k.display, 180)
END;

INSERT INTO items (id, kind_id, name, manufacturer, number, archived_at, created_at, updated_at)
SELECT id, 'filament', name, manufacturer, number, archived_at, created_at, updated_at
FROM inventory_k3_types;

UPDATE filament_spool_types t SET item_id = t.id
FROM inventory_k3_types k WHERE k.id = t.id;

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
-- spool's unit is `retired`. One `receive` move per unit at that cost.
ALTER TABLE filament_spools ADD COLUMN unit_id uuid UNIQUE REFERENCES stock_units (id);

CREATE TEMP TABLE inventory_k3_spools ON COMMIT DROP AS
SELECT s.id AS spool_id, gen_random_uuid() AS unit_id, t.item_id, s.invoice_line_id,
    s.created_at, s.archived_at,
    round(s.cost_per_kg * coalesce(s.label_weight_g, t.label_weight_g) / 1000 * c.minor, 6)
        AS cost_minor
FROM filament_spools s
JOIN filament_spool_types t ON t.id = s.type_id
CROSS JOIN inventory_k3_shop c;

INSERT INTO stock_units (id, item_id, status, cost_minor, cost_unknown, origin,
    invoice_line_id, retired_at, received_at, created_by)
SELECT k.unit_id, k.item_id,
    CASE WHEN k.archived_at IS NULL THEN 'in_stock' ELSE 'retired' END,
    coalesce(k.cost_minor, 0), k.cost_minor IS NULL,
    CASE WHEN k.invoice_line_id IS NULL THEN 'opening' ELSE 'invoice_line' END,
    k.invoice_line_id, k.archived_at, k.created_at, a.actor
FROM inventory_k3_spools k CROSS JOIN inventory_k3_actor a;

INSERT INTO stock_moves (at, item_id, unit_id, kind, qty, unit_cost_minor, amount_minor,
    cost_unknown, reason, actor)
SELECT k.created_at, k.item_id, k.unit_id, 'receive', 1, coalesce(k.cost_minor, 0),
    coalesce(k.cost_minor, 0), k.cost_minor IS NULL,
    'inventory K3: a spool became a unit', a.actor
FROM inventory_k3_spools k CROSS JOIN inventory_k3_actor a;

UPDATE filament_spools s SET unit_id = k.unit_id
FROM inventory_k3_spools k WHERE k.spool_id = s.id;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_made_units', count(*), '[]' FROM inventory_k3_spools;

INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_with_no_cost', count(*),
    coalesce(jsonb_agg(jsonb_build_object('spool', spool_id) ORDER BY spool_id), '[]')
FROM inventory_k3_spools WHERE cost_minor IS NULL;

-- A spool with no type has no item, so it gets no unit.
INSERT INTO inventory_k3_report (rule, count, detail)
SELECT 'spools_with_no_type', count(*),
    coalesce(jsonb_agg(jsonb_build_object('spool', id) ORDER BY id), '[]')
FROM filament_spools WHERE type_id IS NULL;

-- 4. products_made_offers: each product becomes an offer with the same id, for its type's
-- item. A URL that is not http(s) is never served as a link (R-K3-10): it goes to the
-- note, and `product_urls_to_note` names it. An offer's SKU has 1 to 100 characters: a
-- longer SKU is cut, an empty one gets `PRODUCT-` and the start of the id, and
-- `skus_changed` names each.
CREATE TEMP TABLE inventory_k3_products ON COMMIT DROP AS
SELECT p.id, p.supplier_id, t.item_id, p.sku, p.pack_size, p.note, p.archived_at,
    p.created_at, p.updated_at, nullif(btrim(p.product_url), '') AS url,
    CASE WHEN btrim(p.sku) = '' THEN 'PRODUCT-' || left(p.id::text, 8)
        ELSE left(p.sku, 100) END AS new_sku
FROM filament_supplier_products p
JOIN filament_spool_types t ON t.id = p.type_id;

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
-- (step 2). The line, product and price views are read only: a write to them fails (the
-- K1 rollout note, #8439).
CREATE VIEW filament_suppliers AS SELECT * FROM suppliers;
CREATE VIEW filament_invoices AS SELECT * FROM invoices;
CREATE VIEW filament_shopping_items AS
SELECT id, item_id AS type_id, material, subtype, brand, colour_name,
    quantity_packs AS quantity_spools, note, status, purchased_at, created_at, updated_at,
    empty_spool_id
FROM shopping_items;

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
    'Inventory K3 (#9006, R-K3-2): the old shape of shopping_items. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_invoice_lines IS
    'Inventory K3 (#9006, R-K3-2): the old columns of invoice_lines, read only. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_supplier_products IS
    'Inventory K3 (#9006, R-K3-2): the filament offers in the old shape, read only. Drop after K3''s release (#9011).';
COMMENT ON VIEW filament_price_points IS
    'Inventory K3 (#9006, R-K3-2): the filament offer prices in the old shape, read only. Drop after K3''s release (#9011).';
