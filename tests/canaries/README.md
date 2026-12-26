# Framework canaries

Build the engine and SDK as described in [AGENTS.md](../../AGENTS.md), then run
`bash tests/canaries/run.sh` from the repository root. Pass one or more names
(`next hono express bun connect`) to narrow the run. The script installs locked
frameworks and unpacks the locally built SDK tarball in a disposable directory.
Each case starts a separate engine and SQLite database.

Next runs a production App Router build with ESM route exports and separate
import and require consumers. Hono and Express run on Node, Bun uses Bun.serve,
and Connect runs a Node worker. The SDK runs with dev mode disabled. The
engine allows loopback callbacks and uses explicit signing, event and admin keys.

HTTP cases check signed pull sync, reject a whitespace-only body change, and
set `streaming: "force"`. The [SDK](../../sdk/README.md) buffers these turns
until the status is known. Connect uses authenticated HTTP registration, polling
and acknowledgements. It has no WebSocket or inbound HMAC callback endpoint.
A loopback proxy records the 206 step and sleep responses, retry and completion
on the wire, including inside Connect acknowledgements.
