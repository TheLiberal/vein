# Changelog

## Unreleased

- Require environment-aware engine routes for bulk replay and cancellation in the CLI and MCP server. Older engines reject these operations.
- Pass signing keys to child engines through the environment and support a custom Compose image via `VEIN_IMAGE`.

- Support independent S3-compatible endpoints for primary and secondary Litestream replicas, including Cloudflare R2.
- Install Vein into the systemd binary directory on VPS hosts and remove shared DigitalOcean credentials. Set distinct signing, event and admin secrets before deployment. The standalone systemd unit reads them from `/etc/vein.env`.
- Pin Bun, enforce frozen installs, validate releases before publication and verify Linux Litestream archives. Docker publication includes provenance and an SBOM. Only the latest channel updates the latest image tag.
- Align SDK and engine headers with 0.4.2, migrate examples to `@vein-dev/sdk` and document 19 MCP tools and 3 resources.
- Type-check the SDK benchmark in CI and collect RSS and descriptor counts on macOS.
