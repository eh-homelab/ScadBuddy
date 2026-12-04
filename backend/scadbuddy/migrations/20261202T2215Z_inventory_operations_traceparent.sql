-- #9489: the trace context of the span that started the operation, which its activity
-- row carries for the Activity page's trace link. NULL when core runs without traces or
-- the sampler dropped the span.
ALTER TABLE inventory_operations ADD COLUMN IF NOT EXISTS traceparent text;
