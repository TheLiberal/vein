ALTER TABLE cell_placement ADD COLUMN verified_txid text;
ALTER TABLE leases ADD COLUMN ready boolean NOT NULL DEFAULT false;
ALTER TABLE recovery ADD COLUMN verified_digest text, ADD COLUMN restored_txid text, ADD COLUMN replay_after bigint;
ALTER TABLE bootstraps ADD COLUMN session uuid;
ALTER TABLE leases ADD COLUMN pending_digest text;
