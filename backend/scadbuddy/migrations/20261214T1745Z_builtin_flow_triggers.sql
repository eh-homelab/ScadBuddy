-- A built-in flow whose trigger its build has made once (#10489): the next start makes it
-- again only while this row is missing, so a trigger the shop deleted stays deleted, and a
-- start that failed between the flow's version and its trigger is made good by a later one.
CREATE TABLE builtin_flow_triggers (
    flow_name text PRIMARY KEY,
    made_at timestamptz NOT NULL DEFAULT now()
);
