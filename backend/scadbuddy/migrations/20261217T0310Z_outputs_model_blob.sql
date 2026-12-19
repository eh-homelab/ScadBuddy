-- #10726: the outputs that hold a model file are found by their model blob's key
-- (`store_blobs b JOIN outputs o ON o.model_blob = b.key`). Without this index each such
-- read scans every output: the mesh checks' older-analysis pass reads one file's
-- holders per file it lists (`render_checks/store.py` `RenderCheckStore.older_only`).
CREATE INDEX outputs_model_blob ON outputs (model_blob);
