-- Keep management credentials out of the event-key routing index.
ALTER TABLE api_keys
  ADD COLUMN scoped_tenant uuid REFERENCES tenants,
  DROP CONSTRAINT api_keys_scope_check,
  ADD CONSTRAINT api_keys_scope_check CHECK (
    (scoped_tenant IS NULL AND (scope IS NULL OR scope IN ('admin','readonly','mcp','ingest')))
    OR (scoped_tenant IS NOT NULL AND scope IS NOT NULL AND scope IN ('read','write'))
  );
