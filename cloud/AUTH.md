# Identity and workspace setup

Apply the catalog migrations in [README.md](README.md) before upgrading either control instance. The migration preserves event keys and exposes the old audit table name through a compatibility view. Both controllers must share the same root secret. Session signatures use a separate derivation from that secret. A root rotation invalidates active sessions.

## Deployment

- Configure `AUTH_MAIL_URL` and `AUTH_MAIL_TOKEN` (32 or more random bytes) for a trusted HTTPS mail relay. It receives a bearer-authenticated JSON POST containing `to`, `kind` (magic or invite) and `link`. Send the link as provided. Disable tracking, URL rewriting and payload logging.
- Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for the providers in use. Register `https://app.vein.run/auth/github/callback` and `https://app.vein.run/auth/google/callback` respectively. Deploy the console with its SPA fallback and exclude callback query strings from logs. Local demo mode ignores these settings.
- On Fly, supply `TRUSTED_PROXY_CIDRS` as a comma-separated list covering only the isolated ingress peers. Restrict access to port 8080 to those peers. They must overwrite `Fly-Client-IP` with the original client address. Verify this from two external networks before enabling a policy. Untrusted peers and missing headers cannot access restricted workspaces. With direct TLS termination and no proxy, omit this setting to use the socket peer. Never allow a shared proxy address as a client range.
- Keep upstream rate limits on public endpoints. The catalog also enforces ten-minute budgets per source (including IPv6 /64 and /48), method, recipient and mail service. Expired challenges, sessions, invitations and rate counters are cleaned every minute.
- New signups create a zero-balance personal organization. While Stripe is in test mode, only set `orgs.approved` for vetted customers permitted to use real cells. Set `orgs.enterprise` separately to enable SAML configuration. Existing `ORG_DIGESTS` entries retain owner access subject to IP policy. Bootstrap an existing account by inviting a verified owner and remove the static credential from both instances after confirming access.

## Authentication

Send JSON POSTs. Use `Authorization: Bearer <token>` for authenticated calls. The console keeps the session in memory. Sessions last 12 hours and each request checks the live membership. Use `/auth/orgs` to enumerate your memberships and include `org` in management bodies to switch from your home organization. Use `/auth/logout` to invalidate the current session.

- `/auth/magic` takes `email`. Submit the same email and the fragment as `token` to `/auth/magic/verify`. Links expire in ten minutes and work once.
- `/auth/{github,google}/start` returns the provider URL and a PKCE verifier. Keep the verifier in the initiating tab. Submit it with `code` and `state` to the corresponding `/callback`. GitHub and third-party Google mailbox signups require an emailed link. After signing in, use **Link provider** to connect an identity matching the verified address. Existing accounts require an explicit authenticated start for first linking.
- `/auth/passkey/{register,assert}/start` returns WebAuthn options. POST the original `challenge` and browser credential JSON as `response` to the matching `/finish`. Registration requires the same session throughout. Assertion uses discoverable credentials. Both require user verification at the console origin.

## Organization routes

Higher roles inherit lower permissions. Host, edge, broker and operator endpoints keep their separate credentials.

| Minimum role | Routes and inputs |
| --- | --- |
| readonly | `/overview` |
| developer | `/issue` and `/revoke` for tenant event keys |
| admin | `/checkout`, `/provision`, `/team/members`, `/team/invite` with email and role (developer or readonly), `/keys/list`, audit export and `/team/metadata` |
| owner | `/signing-key`, `/sync`, all invite roles, `/team/invitations`, `/team/cancel` with email, `/team/role` with member UUID and role, `/team/remove` with member UUID, scoped key issuance and revocation, IP and SAML settings |

The tenant console uses the same workspace membership and IP checks for JSON POSTs under `/tenant/:id/v1/`. Readonly members can inspect runs, event payloads, scheduling rules and diagnostics. Developers can also send events, cancel individual runs and replay runs or steps. Admins can pause and resume dispatch and preview or execute bulk actions. Bulk confirmations expire after two minutes and only the actor who requested the preview can use them. Scoped API keys retain the route limits below.

Invitations expire in seven days. Owners can replace any pending invitation. Admins can replace only their own pending developer or readonly invitations. Unapproved organizations can send five invitations per ten minutes. Invitations and sign-in messages have independent mail budgets. Sign in as the recipient and submit the invitation code as `token` to `/team/accept`. Role changes and removal invalidate outstanding invitations and scoped keys issued by that member. Review and rotate shared tenant event keys separately during offboarding.

- `/team/ips` replaces `networks` with up to 100 IPv4 or IPv6 CIDRs. Include your current IP. An empty array disables filtering. This policy covers organization control routes including scoped ingestion. Existing direct event keys at the edge remain independent.
- `/team/saml` stores `entityId`, HTTPS `ssoUrl` and a public X.509 `certificate`. The metadata hook returns these fields as JSON for enterprise workspaces. SAML assertion processing and enforced SSO are outside this migration.
- Tenant management keys use `/keys/issue` with `tenant` (captured cell UUID) and `scope` of `read` or `write`. Present the returned bearer directly at the edge. Catalog authorization checks the full digest, tenant, scope, expiry, revocation and IP policy. Neither scope grants owner access.
- `/keys/issue` takes `scope` and optional ISO `expiresAt`. Save the returned key immediately. Only the digest and display prefix persist. Limit 20 issues per ten minutes and 100 active keys. Pass the `next` UUID as `after` to page through `/keys/list`. Revoke with `/keys/revoke` and `keyId`.
- `readonly` keys allow overview. `mcp` adds `/mcp/tenants`. `admin` allows overview, tenant event-key management, provisioning and audit export. `ingest` only allows `/ingest` with tenant `id` and an `events` array. The control plane forwards to the journal using the latest active event key for that tenant. Issue an event key first.
- `/audit` and `/audit.csv` return newest records first. Set `limit` from 1 to 500 (default 100). Send the JSON `next` string or CSV `X-Next-Cursor` header as `before` for the next page. Exports themselves are audited.
