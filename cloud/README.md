# Vein Cloud · Phase 1

Design-partner implementation for **local durability and asynchronous recovery**. Promotion is manual. A journal acknowledgment covers the event payload only. Engine state after the latest recoverable transaction can be lost. Callback effects are at least once. Do not onboard production customers until the launch checks below pass.

## Local verification

From this directory, install with `bun install --frozen-lockfile`. Run `bun run dev` and open http://127.0.0.1:4317. Local mode uses an ephemeral PGlite database, one demo organization with $58 and a simulated checkout. It never starts a cell or reads provider credentials. Restart to reset the demo. Pending leases and unverified backups are expected.

`infra/smoke.sh` runs TypeScript, Bun tests, a real file-replica drill with Litestream 0.5.21, the Worker in Miniflare, two Wrangler dry runs, Caddy validation and OpenTofu validation. Use Node 24+ for the Worker test. The tests use random in-memory Stripe fixtures. No API key, account or payment is required. The repository's existing pull request CI checks the engine and SDK separately.

## Management and trust boundaries

Apply `control-plane/001.sql` once to an empty Vein Cloud Postgres database in Ohio. Create one accounts row per approved organization with zero initial balance. Run `bun control-plane/server.ts` behind TLS on port 8080. Management requests are JSON POSTs with a high-entropy organization bearer token. No public registration, trial or automatic renewal is enabled.

| Route | Request and behavior |
| --- | --- |
| /overview | Empty object. Returns organization-scoped tenants, lease observations, last mirror reports, key identifiers and ledger history. |
| /checkout | Integer cents of 2900, 5800 or 14500 and a UUID operation. Follow the returned hosted Checkout URL. |
| /stripe | Raw Stripe webhook with Stripe-Signature. Only a paid USD session created by this service credits its owner, once per session. |
| /provision | Name and UUID operation. Reuse the operation on retry. One transaction reserves $29, records the tenant, epoch and placement, and writes the audit entry. The response includes a signed initial route. |
| /issue and /revoke | Tenant id, plus keyId for revocation. Issuance reveals the event credential once. The journal raises its minimum version before revocation commits. Retry a failed revoke with the same keyId. |
| /signing-key and /sync | Owner-only tenant id. Store the signing key in the SDK application's secret manager. Supply its public HTTPS url to sync. The private engine performs the signed ownership challenge. |

Inject credentials through a secret manager. Do not put keys in URLs, shell history, OpenTofu state, images or logs. Disable request path capture for SDK event ingestion because the SDK sends an event key in the path. Suppress request and response bodies at every proxy.

* Control requires DATABASE_URL, independent ROOT_SECRET and ROUTE_SECRET, EDGE_TOKEN, OPERATOR_TOKEN, MIRROR_TOKEN, STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET. Use random values of at least 32 bytes. Keep ROOT_SECRET stable. It derives domain-separated tenant credentials. HOSTS maps placement names (iad and ohio) to trusted HTTPS agent origins. HOST_DIGESTS and ORG_DIGESTS map SHA-256 hex bearer digests to host names and account IDs respectively. Never reuse identities across roles.
* Inject the Vein sandbox test secret from the vein-cloud Keychain service vein-cloud.stripe.secret_key. Stripe account identity is checked before accepting payments. Hosted Checkout requires no browser publishable key. Register only the Vein test webhook. Revenue recognition, refunds, disputes and abandoned reservation reconciliation require operator review.
* Worker bindings are DIRECTORY, EDGE_TOKEN, ROUTE_SECRET, CELL_TOKEN and the SQLite JOURNAL namespace. Publish the edge and console via their respective Wrangler configs on fresh names only. The console keeps organization authentication in memory. Configure the control origin consistently in the Worker, console and CSP.
* Send up to 64 events and 96 KiB per POST to /e/{eventKey}. Supply unique stable IDs, especially on retries. The optional X-Vein-Route carries the short-lived provisioning token. The journal is per tenant, keeps accepted events for replay and returns 202 after durable storage. A failed delivery stays pending. Monitor storage and replay backlog before raising traffic. No automatic pruning is enabled.

## Pool and recovery drill

1. Use dedicated Linux hosts with systemd, cgroup v2, nftables, Caddy, Bun, Litestream and /usr/local/bin/vein. Mount fresh NVMe at /var/lib/vein-cloud. Reserve UIDs and GIDs 60001 through 60254. Run `host-agent/slot.sh N` once per fresh slot from 1 through SLOTS. No default route is installed. Restrict host ingress to TLS-terminated traffic to the agent. Never publish engine ports or proxy listeners.
2. Run `bun host-agent/egress.ts` and Caddy with `host-agent/Caddyfile`. The proxy checks all DNS answers, pins the chosen public IP, verifies the original TLS name, rejects redirects and bounds request rates, response bytes and time. Run `bun host-agent/agent.ts` as a supervised service with DIRECTORY, HOST_TOKEN, CELL_TOKEN, SLOTS, R2_BUCKET, R2_ENDPOINT and REPLICAS. The latter maps exact tenant epoch prefixes (including trailing slash) to scoped AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and optional AWS_SESSION_TOKEN for R2. Supply new grants through the host's secret manager before activation. A host without assignments remains passive.
3. Each lease session is exclusive to its epoch. The authority grants 15 seconds. The supervisor uses 9 seconds from request start and the engine gets 3 seconds from its last local grant. An expired session cannot be reclaimed in the same epoch. A process failure requires manual recovery. A one-time bootstrap claim permits creation only at epoch 1.
4. Run `bun host-agent/mirror.ts` separately per TENANT and EPOCH with R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, VAULT_BUCKET, DIRECTORY, MIRROR_TOKEN and a durable CHECKPOINT path. Give the shipper read-only R2 access and append-only AWS vault credentials. Require the separate vault's compliance retention before enabling shipment. Monitor errors and the 128 MiB per-bundle bound.
5. For manual failover, isolate the former host and revoke its epoch grant. Wait for authority expiry. With an independent vault reader, run `bun host-agent/mirror.ts restore` for the old epoch with LINEAGE from the original grant and DESTINATION set to a fresh next-epoch vein.db path. Stage both sources, compare the common transaction, and stop on a fork. Never reuse a directory with WAL or SHM sidecars. Keep the standby passive during verification.
6. Supply the next scoped grant and POST /promote with the operator bearer, id, expected epoch, destination host and current credential version. A stale version, concurrent promotion or active lease fails closed. Verify the fresh lease and backup stream. With EDGE_TOKEN, POST /replay to the edge with tenant and after (exclusive journal sequence, zero for full replay). Confirm event IDs and deduplicate downstream effects. Record measured recovery time and last restored transaction.

## Infrastructure and launch checks

The OpenTofu root groups AWS, Cloudflare, Fly and PlanetScale in separate files. Use isolated state, independent vein-cloud and vein-vault AWS profiles, dedicated member account IDs, an Ohio ARM64 standby image and certificate, pinned Fly images, the vein.run zone and a valid PlanetScale cluster size. The PlanetScale provider manages branches, so its initial database uses a create-only pscale command. Wrangler owns Worker versions and assets. Only api, app and direct subdomains are in scope.

`infra/deploy.sh` defaults to plan only. Its explicit apply mode requires a create-only plan and operator confirmation. Check account identity and absence of conflicting names before deployment. Never import or replace existing infrastructure. The S3 compliance lock is irreversible during retention.

**Launch gates** include Linux isolation and full-host failure drills on both providers, epoch-scoped R2 credential issuance and revocation, actual sandbox Checkout delivery, independent ingress behind the Ohio NLB on port 8080, measured recovery objectives and replay-stable downstream operation keys. The current lease authority uses the same strongly consistent Postgres store as the catalog. A prolonged catalog outage fences cells. Independent lease quorum and automatic provider failover are outside this build. No production availability or zero-loss workflow-state guarantee is implied.
