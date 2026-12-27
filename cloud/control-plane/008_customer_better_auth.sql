CREATE TABLE IF NOT EXISTS ba_user (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  image text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ba_session (
  id text PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "ipAddress" text,
  "userAgent" text,
  "activeOrganizationId" text,
  "userId" text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ba_session_user_idx ON ba_session("userId");

CREATE TABLE IF NOT EXISTS ba_account (
  id text PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  scope text,
  password text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ba_account_user_idx ON ba_account("userId");

CREATE TABLE IF NOT EXISTS ba_verification (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ba_passkey (
  id text PRIMARY KEY,
  name text,
  "publicKey" text NOT NULL,
  "userId" text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
  "credentialID" text NOT NULL UNIQUE,
  counter integer NOT NULL DEFAULT 0,
  "deviceType" text NOT NULL,
  "backedUp" boolean NOT NULL DEFAULT false,
  transports text,
  aaguid text,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ba_passkey_user_idx ON ba_passkey("userId");

CREATE TABLE IF NOT EXISTS ba_organization (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  logo text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  metadata text
);

CREATE TABLE IF NOT EXISTS ba_member (
  id text PRIMARY KEY,
  "organizationId" text NOT NULL REFERENCES ba_organization(id) ON DELETE CASCADE,
  "userId" text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member',
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ba_member_org_idx ON ba_member("organizationId");
CREATE INDEX IF NOT EXISTS ba_member_user_idx ON ba_member("userId");

CREATE TABLE IF NOT EXISTS ba_invitation (
  id text PRIMARY KEY,
  "organizationId" text NOT NULL REFERENCES ba_organization(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text,
  status text NOT NULL DEFAULT 'pending',
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "inviterId" text NOT NULL REFERENCES ba_user(id) ON DELETE CASCADE
);

ALTER TABLE ba_invitation ADD COLUMN IF NOT EXISTS "createdAt" timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS ba_invitation_org_idx ON ba_invitation("organizationId");
