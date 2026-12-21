-- A settings re-quote's price policy (#9090), set when it is accepted
-- (`orders/lifecycle.py` `_accept_quote`, setting `order_requote_price`). `absorb`: the
-- quote's `unit_price_minor` and `total_minor` are the agreed quote's, and
-- `absorbed_minor` is its slice's own total less that agreed total (the slice's total is
-- `total_minor + absorbed_minor`). `update_charge`: the quote's own price is the item's
-- charge, and `absorbed_minor` is null. Null on every other quote.
ALTER TABLE order_item_quotes
    ADD COLUMN price_policy text CHECK (price_policy IN ('absorb', 'update_charge')),
    ADD COLUMN absorbed_minor bigint,
    ADD CONSTRAINT order_item_quotes_absorbed_policy
        CHECK (absorbed_minor IS NULL OR price_policy = 'absorb');
