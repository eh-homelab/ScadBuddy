-- Inventory K3 (#9006, R-K3-2) kept the purchasing tables' old names as views for one release,
-- so that an API pod of the build before K3 kept working while the roll ran. On 2026-12-20 every
-- prod pod ran a build after K3 (kubectl, the pods' images), and the views had no dependent
-- view or rule (pg_depend) (#9011).
DROP VIEW IF EXISTS filament_price_points;
DROP VIEW IF EXISTS filament_supplier_products;
DROP VIEW IF EXISTS filament_invoice_lines;
DROP VIEW IF EXISTS filament_shopping_items;
DROP VIEW IF EXISTS filament_invoices;
DROP VIEW IF EXISTS filament_suppliers;
