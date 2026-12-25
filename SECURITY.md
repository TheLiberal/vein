# Security Policy

## Reporting a Vulnerability

Please do **not** open public GitHub issues for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** on `TheLiberal/vein` (**Security → Advisories → Report a vulnerability**). We aim to acknowledge reports within 48 hours.

## Production Security Model

- **TLS Termination:** Vein is written in [Blood](https://blood-lang.org), whose built-in TLS stack is currently pre-alpha and unaudited. **Always terminate TLS in a hardened reverse proxy** (Caddy, Fly Proxy, Cloudflare, Envoy, or ALB) and run Vein on loopback or a private network.
- **Required Production Settings:** Always set `VEIN_PROD=true` (enforces SSRF protection blocking RFC1918/private outbound IPs and `synchronous=FULL`), `VEIN_SIGNING_KEY`, `VEIN_EVENT_KEY`, and `VEIN_ADMIN_TOKEN`.
- **Payload Encryption:** For zero-knowledge durable storage (PHI/PII), use `@vein-dev/sdk/encryption` (`encryptionMiddleware`) so SQLite stores AES-256-GCM ciphertext only.
- **Supply Chain:** Release binaries, multi-arch GHCR images, and npm packages (`@vein-dev/sdk`, `@vein-dev/cli`) are built in isolated CI jobs with Sigstore SLSA provenance attestations and published via OIDC Trusted Publishing with zero long-lived npm tokens.
