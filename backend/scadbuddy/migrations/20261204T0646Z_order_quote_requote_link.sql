-- A settings re-quote (#9091, PR #9818's security review): a `slice` quote of an accepted
-- item names the quote that was accepted when it was recorded (`requotes_quote_id`), and a
-- library file item's slice quote names the library file it priced (`library_file_id`). It
-- is accepted only while that quote is still the accepted one and the item still names that
-- file (`orders/lifecycle.py` `_settings_requote`). Null on every other quote.
ALTER TABLE order_item_quotes
    ADD COLUMN requotes_quote_id text REFERENCES order_item_quotes (id) ON DELETE SET NULL,
    ADD COLUMN library_file_id bigint;
