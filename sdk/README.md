# Vein SDK

## Upgrading the replay protocol

Drain active runs before upgrading the SDK and engine together. Older engines stored raw step results, including objects indistinguishable from protocol envelopes. Do not mix versions or replay previously encrypted events with this release. New step maps use `{ data: value }` or `{ error: details }`, including TestEngine preloaded steps. Wait and invoke mocks still accept raw results.

HTTP turns buffer until the status and retry headers are known, even with `streaming: "force"`. The engine allows up to 800 seconds total per HTTP turn, including the wait for headers. Configure proxy timeouts for the longest step. Node and Bun support async context directly. Enable Node compatibility for Cloudflare Workers. For Fastify, preserve the original signed bytes in `request.rawBody` before JSON parsing.

## Encryption

Install `encryptionMiddleware({ key })` on both producers and consumers with the same random 32-byte key (hex, standard base64 or Uint8Array). Passphrases and legacy ciphertext are rejected. Event data is bound to the event name and ID so that one event can fan out to several runs. StepRun values are bound to the function, run and step. Use unique event IDs. Keep sensitive data out of metadata, errors and final return values, which remain visible to the engine.

Encrypted workflows require encrypted input, including wait events and TestEngine fixtures. Engine-generated events such as cron and failure notifications lack encrypted data and are rejected. Encrypted child invocation is unsupported. Engine expressions cannot inspect encrypted fields.

## Parallel steps and standalone tools

Await each durable step or return its promise, including parallel work through `Promise.all`. When the handler exits, the SDK cancels queued steps that have not started. The SDK waits for callbacks already in progress and commits successful writes before replay or retry. Returning a fallback from a parallel branch cannot suppress a started step failure. Set timeouts inside callbacks for operations that might hang.

The engine can block on one sleep, wait or child invocation per turn. The SDK commits runnable callbacks first and replays until it can submit a blocking operation. Parallel sleeps therefore do not start independent timers. Use absolute deadlines with `sleepUntil` when elapsed time matters.

Use `TestEngine` to simulate an entire workflow. In test environments without `MessageChannel`, import the SDK before installing fake timers so replay can use the original timer. Standalone `createStepTools` reads supplied envelopes and executes fresh callbacks and sends directly without persisting results. A fresh sleep, wait or invocation rejects with a `StepInterrupt` containing the requested operation.

## Durable I/O

Direct and durable sends capture the JSON representation at registration. Send middleware receives JSON values, including strings for dates. The SDK serializes middleware output before encrypting event data. For other step arguments, the SDK copies plain objects, arrays, dates and URLs. These copies have new identities, so use a stable ID for lookups that would otherwise depend on the original object as a Map or WeakMap key. The SDK passes proxies and custom class instances (including array subclasses) by reference. Keep them immutable until the step settles. Fetch retains live handles such as abort signals, body streams and dispatchers.

`step.fetch(input, init)` buffers and replays status, headers and body. Inside a step callback, fetch runs directly and the enclosing step memoizes its result. Keep responses small and fetch calls in deterministic order. Use `step.ai.infer("summary", { run: () => provider.generate(prompt) })` or `step.ai.wrap` for client-side inference. Your worker calls the provider and memoizes the JSON result. Vein does not offload inference. Use idempotency keys for external writes because a crash before persistence can repeat a request.

The exported `fetch` uses `step.fetch` inside a function handler and native fetch outside it. Drain active runs before switching existing handlers to this version, since each new durable fetch adds a replay entry. Use `client.send(event, { env: "preview" })` to override the environment for one send.

During replay, the handler logger suppresses messages until the saved steps have been consumed. Fresh step callbacks can still log. Error middleware receives each failed step attempt before the engine commits its diagnostic. Vein deliberately calls `finished` once per failed turn after all siblings settle, including attempts that will retry. Inngest 3.54 skips this hook for step attempts. A later replay may catch the error and finish successfully. Use the failure event for final failure reporting. In `onFailure`, `event` holds the failure notification and `events` holds the original trigger batch when provided.

During signing key rotation, configure the new primary key and set `INNGEST_SIGNING_KEY_FALLBACK` to the previous key. Remove the fallback when the sender has switched over.
