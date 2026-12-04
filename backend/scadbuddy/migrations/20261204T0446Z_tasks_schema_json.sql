-- #8522: a task's schema as `json`, which keeps the text as written. `jsonb` sorts an
-- object's keys (shorter first), so a form drew its fields out of the author's order.
-- A row stored before this keeps jsonb's order: the cast writes the sorted text.
ALTER TABLE tasks ALTER COLUMN schema TYPE json USING schema::json;
