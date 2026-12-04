-- #8701: a customer the shop merged into another. The merge (core's area customer-merge,
-- tools/go/core/internal/customers) moves the orders, contacts, addresses and storefront
-- accounts to the customer it keeps, archives this one and names the kept one here, so a
-- merge sent again after a lost reply is told it already ran. An unarchive clears it.
ALTER TABLE customers ADD COLUMN merged_into text REFERENCES customers (id);
