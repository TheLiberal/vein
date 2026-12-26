# Inngest v3 differential conformance

Use Blood 0.0.21, Bun 1.4.5 and the Inngest CLI 1.45.1 binary named
`inngest` on PATH. From the repository root, run

```sh
mkdir -p bin
(cd engine && blood pkg update && blood build vein.main -o ../bin/vein --release)
(cd sdk && bun install --frozen-lockfile && bun run build)
(cd tests/conformance && bun install --force --frozen-lockfile && bun run test)
```

Reinstall after rebuilding the SDK to refresh Bun's local file dependency.
The test compiles the same EventSchemas fixture twice, then starts each engine
in a fresh temporary directory and registers the same Bun app. It sends real
events and reads persisted runs. Expected failures and retries can produce
error logs during a passing run. The process exits nonzero on disagreement.

The comparison groups runs by function and sorts independent completions.
It omits engine-generated identifiers, clocks, stack traces and transport
metadata. It retains application data, including dates, and compares terminal
states, error names and messages, and handler observations such as attempt
numbers, overlap and hook order. Vein schedules compensation on the failing
function, while Inngest registers a separate failure function.

Only intentional extensions belong in `allowlist.json`. The current entry
requires each engine to emit its specific terminal error name at the listed
sites. A change to either name fails the test. Do not add a blanket exception
for a failing workflow.
