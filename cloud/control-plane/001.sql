CREATE TABLE accounts (id text PRIMARY KEY, balance integer NOT NULL DEFAULT 0 );
CREATE TABLE tenants (
 id uuid PRIMARY KEY, owner text NOT NULL REFERENCES accounts, name text NOT NULL,
 operation uuid NOT NULL, credential_version integer NOT NULL DEFAULT 1,
 reservation text not null default 'held' check(reservation in ('held','captured','released')),
 reserved_at timestamptz not null default now(), UNIQUE(owner,operation)
);
CREATE UNIQUE INDEX tenant_name ON tenants(owner,name) WHERE reservation!='released';
CREATE TABLE api_keys (
 id uuid PRIMARY KEY, tenant uuid NOT NULL REFERENCES tenants, digest text UNIQUE NOT NULL,
 credential_version integer NOT NULL, revoked_at timestamptz
);
CREATE TABLE epochs (tenant uuid REFERENCES tenants, epoch integer CHECK(epoch>0), host text NOT NULL, PRIMARY KEY(tenant,epoch));
CREATE TABLE cell_placement (tenant uuid PRIMARY KEY, epoch integer NOT NULL, backup_at timestamptz,
 FOREIGN KEY(tenant,epoch) REFERENCES epochs);
CREATE TABLE leases (tenant uuid PRIMARY KEY, epoch integer NOT NULL, session uuid NOT NULL,
 expires timestamptz NOT NULL, FOREIGN KEY(tenant,epoch) REFERENCES epochs);
CREATE TABLE billing_ledger (
 reference text PRIMARY KEY, owner text NOT NULL REFERENCES accounts,
 cents integer NOT NULL, created_at timestamptz DEFAULT now()
);
CREATE TABLE checkout (id text UNIQUE, owner text NOT NULL REFERENCES accounts, cents integer NOT NULL,
 operation uuid NOT NULL, intent text UNIQUE, refunded integer NOT NULL DEFAULT 0,
 disputed integer NOT NULL DEFAULT 0, closed boolean NOT NULL DEFAULT false,
 PRIMARY KEY(owner,operation));
CREATE TABLE audit_log (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 owner text NOT NULL, action text NOT NULL, subject text NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE bootstraps (tenant uuid PRIMARY KEY REFERENCES tenants);
CREATE TABLE recovery (
 tenant uuid NOT NULL, epoch integer NOT NULL, destination text NOT NULL,
 retired_at timestamptz NOT NULL DEFAULT clock_timestamp(), staged_digest text,
 PRIMARY KEY(tenant,epoch), FOREIGN KEY(tenant,epoch) REFERENCES epochs
);
