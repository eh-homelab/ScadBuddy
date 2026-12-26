-- #11779: the order a person gave the native runs that wait on one printer
-- (`PrintRunStore.order_waiting`), 1 first. NULL is a run nobody moved: it comes after the
-- ordered ones, the oldest first.
ALTER TABLE print_runs ADD COLUMN IF NOT EXISTS lan_order integer;
