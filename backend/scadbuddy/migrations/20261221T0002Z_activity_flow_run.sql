-- #11073: the flow run whose host call made the row (`X-ScadBuddy-Flow-Run`, believed as the
-- author headers beside it are: `core/authorship.py`, `auth/authorship_rule.py`). Set once with
-- the attribution, as `principal`, `session` and `via_tool` are, and never overwritten by a
-- status write. The header bell toasts no row that has one.
ALTER TABLE activity ADD COLUMN flow_run text;
