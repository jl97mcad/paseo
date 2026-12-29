# Protected Pi provider

The protected Pi slice binds one fresh Pi turn to one assigned item. It uses
Paseo's Pi provider selection and the reviewed protected transport seam
(`health`, `status`, `start`, `turn`). It adds no listener, service, journal,
installer, account or sign-in. The Codex protected conversation and its
transport remain separate.

## Route and launch

Every attempt requires the direct `pi` provider with
`deepseek/deepseek-flash` at `low` thinking. Derived provider profiles,
alternate models, fallback routes and incorrect loaded provider, model or
thinking are refused. `protectedPiSessionConfig` starts an internal Pi session
with no MCP servers. The protected transport launch disables extension
discovery, MCP, skills, context files, prompt templates, themes, built-in tools
and session files, then loads one generated extension. That extension exposes
one tool with only the role's read names and optional positive integer number,
sets the active tool list to that tool, blocks every other tool call, and
refuses a provider request whose loaded Pi model is not `deepseek/deepseek-flash`.
Ordinary daemon agent launch, provider discovery and other chats are not used.

## Host binding and tools

The trusted host supplies `thread`, `role`, `active()` and
`assignment(turn)`. Before a tool call the adapter requires a trusted role, a
valid host assignment whose seat equals the role, an unchanged full item UUID,
an active delivery matching the callback turn, the assigned tool name, and a
read and number shape allowed for that role. It preserves `threadId`, `turnId`
and `callId` through the callback, deduplicates call IDs within a turn, and
rechecks the active turn and assignment before returning a result. A different
turn, untrusted role, foreign item, unknown tool or read, duplicate call or
ended session is refused without calling the signer. CI tools stay outside
this conversation.

## Receipts and recovery

Receipts keep the reviewed `{id, holder, state, answer}` shape. The transport
records `running` before dispatch and `done` or `failed` after it. A caller
checks `status(id)` before re-sending the same delivery, so a dropped reply
returns the original receipt instead of another execution. A `running` or
failed receipt is not success. A restarted adapter against the same disposable
provider recovers the completed receipt by its original ID.

## What still needs live verification

The tests use local stand-ins only and do not establish these operator
primitives:

- Real host isolation for the provider process and its credentials, including
  namespaces, mounts, same-UID protection, descriptors and service control.
- The installed Pi profile and sign-in actually loading `deepseek/deepseek-flash`
  at low thinking, with restricted launch flags effective and no shell,
  filesystem, MCP, subagent, provider discovery or ordinary Paseo surfaces.
- Authentication and peer isolation of the real protected transport, its
  native thread/turn/call IDs and its tool callback channel.
- Real host `source.role`, `source.active()` and `source.assignment(turn)` read
  from the protected conversation journal and register.
- Durable receipt and native-session mapping across a provider process restart
  before acknowledgement; the stand-in restarts the adapter, not the host.
- Device pairing, revocation and TLS termination owned by the enclosing
  protected endpoint.

Run the stand-in tests with:

```sh
npx vitest run packages/server/src/server/ci-keeper/pi.test.ts --bail=1
```
