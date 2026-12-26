BEGIN;
CREATE TABLE orgs (id text PRIMARY KEY REFERENCES accounts, approved boolean NOT NULL DEFAULT true, enterprise boolean NOT NULL DEFAULT false);
INSERT INTO orgs(id) SELECT id FROM accounts;
CREATE FUNCTION create_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO orgs(id) VALUES(NEW.id); RETURN NEW; END $$;
CREATE TRIGGER account_org AFTER INSERT ON accounts FOR EACH ROW EXECUTE FUNCTION create_org();

CREATE TABLE users (id uuid PRIMARY KEY, email text UNIQUE NOT NULL, home text NOT NULL REFERENCES orgs);
CREATE TYPE member_role AS ENUM ('owner','admin','developer','readonly');
CREATE TABLE memberships (
 org text REFERENCES orgs, member uuid REFERENCES users, role member_role NOT NULL,
 PRIMARY KEY(org,member)
);
CREATE TABLE sessions (
 id uuid PRIMARY KEY, member uuid NOT NULL REFERENCES users,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '12 hours'
);
CREATE TABLE challenges (
 digest text PRIMARY KEY, kind text NOT NULL, binding text NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes'
);
CREATE INDEX challenge_expiry ON challenges(expires_at);
CREATE TABLE passkeys (
 id text PRIMARY KEY, member uuid NOT NULL REFERENCES users, public_key text NOT NULL, counter bigint NOT NULL
);
CREATE TABLE oauth_identities (
 provider text, subject text, member uuid NOT NULL REFERENCES users,
 PRIMARY KEY(provider,subject), UNIQUE(provider,member)
);
CREATE TABLE auth_limits (bucket text PRIMARY KEY, hits integer NOT NULL, expires_at timestamptz NOT NULL);
CREATE INDEX auth_limit_expiry ON auth_limits(expires_at);
CREATE INDEX session_expiry ON sessions(expires_at);
CREATE TABLE invitations (
 inviter text NOT NULL,
 digest text PRIMARY KEY, org text NOT NULL REFERENCES orgs, email text NOT NULL, role member_role NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days', UNIQUE(org,email)
);
ALTER TABLE api_keys ALTER COLUMN tenant DROP NOT NULL, ALTER COLUMN credential_version DROP NOT NULL,
 ADD COLUMN issuer text, ADD COLUMN org text REFERENCES orgs, ADD COLUMN prefix text, ADD COLUMN expires_at timestamptz,
 ADD COLUMN scope text CHECK(scope IN ('admin','readonly','mcp','ingest')),
 ADD CONSTRAINT key_kind CHECK (
 (tenant IS NOT NULL AND credential_version IS NOT NULL AND org IS NULL AND scope IS NULL)
 OR (tenant IS NULL AND credential_version IS NULL AND org IS NOT NULL AND scope IS NOT NULL AND prefix IS NOT NULL)
 );
CREATE INDEX org_keys ON api_keys(org);
CREATE TABLE ip_allowlists (org text REFERENCES orgs, network cidr, PRIMARY KEY(org,network));
CREATE TABLE saml_config (org text PRIMARY KEY REFERENCES orgs, entity_id text NOT NULL, sso_url text NOT NULL, certificate text NOT NULL);
ALTER TABLE audit_log RENAME TO audit_logs;
ALTER TABLE audit_logs ADD COLUMN actor text NOT NULL DEFAULT 'system';
CREATE INDEX org_audit ON audit_logs(owner,id DESC);
CREATE VIEW audit_log AS SELECT id,owner,action,subject,created_at FROM audit_logs;
COMMIT;
