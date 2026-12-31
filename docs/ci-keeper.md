# CI Keeper on an existing Paseo daemon

The native Paseo app can run a single chat with a protected operator endpoint.
The endpoint accepts Paseo timeline and send messages for `ci-keeper` only.
The operator must supply the isolation and transports below before use.
The ordinary daemon can display a label. Keep the protected thread, history,
credentials and tool connection out of its registry, plugins, files and APIs.
No second daemon is needed.

## Pair and revoke

1. Build the existing native app with `EXPO_PUBLIC_CI_KEEPER_ORIGIN` set to the
   operator's fixed HTTPS origin. This public setting selects the chat root.
   Use an isolated production build with verified TLS, redirects disabled,
   no debug tooling, request logging, analytics or crash capture of chat data.
   Keep the origin outside the shared account's control. Use a dedicated app
   identity and signed updates. The normal host picker grants workspace rights.
2. Mount the exported `handler` from
   `packages/server/src/server/ci-keeper/endpoint.ts` on that origin only.
   Use a private operator console to call `invite()` and deliver the single-use
   code privately to the verified device owner. The owner enters it in Paseo and
   taps Pair. The code expires after five minutes. Pairing replaces the previous
   session. Both grants are bearer capabilities. Anyone with the code or
   session can use it, so keep them out of links, logs, backups and chat.
3. The app holds the session in memory. Network reconnect reads the same
   timeline and checks the thread ID in its epoch. A cold start needs another
   invitation. Call `revoke()` to invalidate the device and outstanding code.
   The endpoint rechecks the grant before returning data. An accepted turn
   may still finish. Revocation cannot recall data already delivered.
   Restart drops device grants. Rotate the independent runner grant by
   stopping admission, draining outstanding calls and replacing its digest.

## Host contract still required

The protected operator supplies the following. The stand-ins exercise the
adapter, including refusal and recovery. They cannot establish host isolation.

1. Run the endpoint and launcher outside the shared UID. The provider runs as
   the shared user with a mandatory security domain, private mount, PID and network
   namespaces, immutable runtime, empty working directory and no host home,
   inherited descriptors, service control, plugins or ordinary daemon socket.
   Deny same-UID signals, tracing, descriptor exchange, namespace entry and
   access to the endpoint's private state. The test shows why mode 0600 alone
   allows a peer to read and replace a file. Verify the effective policy from
   another seat with disposable read and write fixtures before placing a login.
2. Keep the dedicated work Codex profile, sign-in, refresh and native session
   state in a protected component inaccessible to the model and shared account.
   The account owner alone signs in from the trusted console. Verify the actual account,
   model and loaded tool policy. Disable shell, files, arbitrary networking,
   MCP, plugins, other profiles, fallback, subagents and general controls.
   Read-only sandbox mode alone permits reads. Require an independent
   allowlist and a mediated provider connection with no usable credentials
   in model context. Reject providers that cannot enforce this.
3. Supply `ProtectedTransport` in `codex.ts` over an authenticated private
   channel. Bind a single Codex app-server thread to the operator's fixed
   configuration. Translate start and turn to `thread/start` and `turn/start`.
   Resume only the previously bound thread. Persist the request ID and native
   thread and turn mapping before acknowledging. Deduplicate across process
   restarts. Return status from that mapping, including the final text after a
   lost reply. Refuse ambiguous mappings. Report actual health, capacity one,
   loaded model, busy state and the live thread ID or null before first start.
   Never derive these from the caller's labels or an ordinary daemon listing.
4. Mediate every tool call. Verify native thread, turn and call IDs on the
   authenticated channel. Translate the native turn ID to its bound delivery
   ID before invoking the callback. Deduplicate calls durably before side
   effects. Keep the callback open until the turn ends. Refuse all other
   operations, including approval requests. Supply `Broker` through an
   independently authenticated, replay-resistant transport to the protected
   mailbox and signer. Use the setup kit's `broker.keeper`, `broker.read` and
   `broker.action` only. Bind the seat and check ownership on the broker.
   Resolve the fixed repository aliases (queue, web, control and agents)
   and manual-deploy.yml to the deployment's approved targets in the broker.
   Never accept a caller-supplied mapping. Keep the signing key, grant, CI
   programs and audit log on the signing host.
   Return bounded, reviewed public text only. Never forward raw diagnostics,
   credentials or other seats' records. Treat the full conversation as visible
   to the device owner. Keep secrets out of prompts and tool output.
5. Provision a private directory with a single exclusive writer for its
   lifetime. Initialize `conversation.json` once with `{"attempts":[]}`
   at mode 0600. Keep its parent protected against replacement and rollback.
   Missing state or interrupted writes require operator reconciliation.
   Never reinitialize to recover an unknown start. The journal holds up to
   1024 attempts and must be retained with its ID mappings. Monitor capacity
   and arrange protected retention before reaching the limit.
6. Limit connections, request rates and timeouts at the protected perimeter.
   Use separate identities for runner, device, provider and broker. Supply
   the SHA-256 digest of the runner's independent random 64-hex-character
   credential to `endpoint`. Reject redirects, forwarding, untrusted TLS
   termination and credential logging. Keep all transport secrets outside
   the shared account. No new egress is needed for the ordinary daemon.

## Runner integration

The existing endpoint is the only writer of `conversation.json`. It accepts
HTTPS POST with JSON and a bearer authorization header, bound by the protected
operator to this one seat. Use `/runner` with the following bodies.

- `{"op":"health"}` reads the actual provider, profile, model, capacity,
  busy state and holder. Require the configured model and expected holder.
- `{"op":"start","id":"attempt"}` claims the first start. The receipt's
  holder is the actual thread ID.
- `{"op":"send","id":"delivery","holder":"thread","text":"Check main"}`
  sends to that thread. Use a new durable ID for each delivery.
- `{"op":"status","id":"delivery"}` reconciles a claim. A receipt carries
  the ID, holder, state and completed answer when available.
- `{"op":"history"}` reads the conversation's user and assistant messages.

Persist the ID before dispatch. On a lost reply, check the same ID.
A refusal or timeout leaves the outcome unknown. Never substitute a fresh
start or ordinary Paseo launch. The single writer saves a claim before
dispatch and refuses new work while a claim remains unresolved.

## Trusted runner adapter

`packages/server/src/server/ci-keeper/adapter.ts` translates the runner's single
JSON exchange into calls on the existing `/runner` endpoint. It keeps the
configured holder UUID separate from the provider's native thread ID and binds
them in `adapter.json` beside `conversation.json`. Every call is serialized by a
local lock and refuses an unknown field or operation, duplicate JSON key,
invalid UTF-8, replayed nonce, changed payload, foreign ID or second start.
Replies use the configured identity only after checking the loaded provider
profile, model, capacity and actual thread; `at`, `disk` and `load` come from a
fresh host probe on every reply.

Start persists `attempt`, `lease`, `item` and the initial words before asking
the endpoint to start. The initial words are delivered once as the derived
journal entry `<attempt>-start` in the same conversation, and the adapter
reports an active attempt only after that delivery has a receipt. Subsequent
send IDs and their words are persisted before dispatch; an identical replay
returns the existing receipt without another turn. Runner words preserve
surrounding whitespace. The adapter checks the entire encoded request and
the prospective endpoint send against the 65,536-byte limit before admission.
The device and tool text limits are separate. Size the brief and message
together, including JSON escapes. The runner must fit its final envelope
before recording a pending delivery.

Every active reply reports the current provider capacity and latest journal
turn, even when the receipt names an older delivery. History checks both the
endpoint receipt and the exact `clientMessageId` and text in the conversation
history. A refused or uncertain call leaves its claim pending and blocks a new
start or send; the journal retains the provider thread, message order, answers
and results.

The following operator primitives are still required and are not supplied by
this repository:

1. A forced-command SSH account with its own key and source restriction, no
   shell, forwarding, agent or startup hooks. It reads one JSON object to EOF,
   invokes the adapter and writes stdout with exit zero only for a positive
   answer. Never pass its stdin to a shell or interpreter.
2. A fixed authenticated `/runner` client for the adapter, using a verified
   operator-controlled origin and protected bearer grant (or the in-process
   endpoint port). No URL, method or credential may come from the runner
   request. The adapter must call the existing endpoint process, never open a
   second conversation instance on the same directory.
3. A host probe for free decimal GB and one-minute load. The default probe reads
   `statfs` on the adapter directory and `loadavg`; the operator must run the
   adapter on the provider host or supply a probe that reports that host.
4. Independent verification of the loaded provider account. The current
   protected transport reports provider, profile, model, capacity, busy and
   holder, but no account field. The operator must bind the transport to the
   fixed work account outside the model and shared account; the adapter can
   reject only observable profile, model, capacity and thread mismatches.
5. Same-host locking and private state. The lock uses a pid file in the private
   directory, so it requires a local filesystem and one host user. Keep
   `adapter.json` with `conversation.json`; a missing or interrupted journal or
   lock left by an unknown process needs operator reconciliation, never a fresh
   start.

Run the adapter tests with:

```sh
npx vitest run packages/server/src/server/ci-keeper/adapter.test.ts --bail=1
```

They use a local fixture endpoint, a disposable fake provider and the runner's
client contract checks. They do not exercise SSH, TLS, native device or a live
provider.

Run `npx vitest run packages/server/src/server/ci-keeper/conversation.test.ts --bail=1`
after building the client dependencies. The tests use local fixtures only.
They do not exercise a live provider, TLS, native device or host policy.
