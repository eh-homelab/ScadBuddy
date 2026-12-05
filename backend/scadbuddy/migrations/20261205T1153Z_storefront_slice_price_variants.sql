-- #9436: the variants a storefront slice price is the price of. A price key holds what the
-- slicer gets (KEY_VERSION 5): each slot's material, colour and preset, never its price book
-- row or the listing. So two variants (two book rows of one material and colour, or two
-- listings of one design) share one `storefront_slice_prices` row, which recorded only the
-- first one's `variant_key`, listing and slot filaments. Each variant that reads the row now
-- has a row here, which the instant read and the cart add find it by
-- (orders/storefront/slice_price.py `SlicePrices.variant_row`), with its own listing and
-- slot filaments.
CREATE TABLE storefront_slice_price_variants (
  variant_key text NOT NULL,
  price_key text NOT NULL REFERENCES storefront_slice_prices (price_key)
    ON DELETE CASCADE ON UPDATE CASCADE,
  listing_id text NOT NULL,
  slot_filaments jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (variant_key, price_key)
);

CREATE INDEX storefront_slice_price_variants_price ON storefront_slice_price_variants (price_key);

-- The variant each row recorded itself.
INSERT INTO storefront_slice_price_variants (variant_key, price_key, listing_id, slot_filaments)
SELECT variant_key, price_key, listing_id, slot_filaments FROM storefront_slice_prices
WHERE variant_key IS NOT NULL AND listing_id IS NOT NULL AND slot_filaments IS NOT NULL;
