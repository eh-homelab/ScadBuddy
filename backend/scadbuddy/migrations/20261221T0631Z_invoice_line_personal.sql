-- #9290: an invoice line of kind `personal` is a private purchase on a business receipt. It
-- counts in the invoice's total, so the invoice still reconciles, but it is out of spend,
-- the purchasing metrics and the spread of shipping, and it makes no stock, no asset and no
-- links (scadbuddy-core, tools/go/core/internal/inventory/store).
ALTER TABLE invoice_lines DROP CONSTRAINT invoice_lines_kind_check;
ALTER TABLE invoice_lines ADD CONSTRAINT invoice_lines_kind_check
    CHECK (kind IN ('stock', 'expense', 'asset', 'personal'));
