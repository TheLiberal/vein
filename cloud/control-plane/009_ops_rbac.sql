ALTER TABLE ops_user
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member'
  CHECK (role IN ('member', 'admin', 'superadmin'));

ALTER TABLE ops_user
  ADD COLUMN IF NOT EXISTS disabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS ops_invite (
  token text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('member', 'admin', 'superadmin')),
  "invitedBy" text NOT NULL REFERENCES ops_user(id) ON DELETE CASCADE,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ops_invite_email_idx ON ops_invite(email);
