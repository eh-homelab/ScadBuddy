-- A reprint that queues an earlier native slice reads that slice's warnings by its blob
-- (`bambuddy/uploads.py` `_slices_of`, #10167): one index lookup per recorded slice.
CREATE INDEX native_slices_sliced_blob ON native_slices (sliced_blob_key)
  WHERE sliced_blob_key IS NOT NULL;
