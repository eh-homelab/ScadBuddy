-- #9520: what a batch file's step remembers for the file (the print dialog's
-- ModelPrintChoices). Queue all saves it once the file's run starts.
ALTER TABLE print_batch_items ADD COLUMN remember jsonb;
