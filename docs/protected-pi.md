# Protected Pi provider

The protected Pi slice binds one fresh Pi session to one assigned item and one
turn at a time. It uses Paseo's Pi provider selection and the reviewed protected
transport seam (`health`, `status`, `start`, `turn`). It adds no listener,
service, journal service, installer, account or sign-in. The Codex protected
conversation and its transport remain separate.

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

The trusted host supplies `role`, `active()` and `assignment(turn)`. Pi names
the native thread when it starts, so no one can supply it beforehand. The start
receipt in `conversation.json` pins it, and the host reads its pinned thread
there. The launch role is pinned from `start`: changing the source
role, even together with the assignment, is refused. Resolve the delivery ID
before dispatch and the native turn ID before and after each read. Both must
resolve to the same register item and seat. Before a tool call the
adapter requires a trusted role equal to the launch role, a valid host
assignment whose seat equals the role, an unchanged full item UUID, an active
native turn matching the callback turn, the assigned tool name, and a read and
number shape allowed for that role.

The transport preserves the native Pi turn ID from the provider callback,
rather than substituting the delivery ID, and maps it to the active delivery
and thread. It passes `threadId`, the native `turnId` and `callId` through the
callback, verifies `active()` against that native turn before and after the
await, deduplicates call IDs within a turn, and rechecks the assignment before
returning a result. A different turn, untrusted role, changed role, foreign
item, unknown tool or read, duplicate call or ended session is refused without
calling the signer when the mismatch is present before the read. A change
during the read withholds the result. CI tools stay outside this conversation.

One started session is bound to one assigned item and seat. A second distinct
assignment is refused, and a fresh item needs a fresh session. Within that
item, turns are sequential; a new dispatch is refused while an attempt is
unresolved.

## Receipts and recovery

Receipts keep the reviewed `{id, holder, state, answer}` shape. Attempt records
follow the protected journal contract (`{id, kind, prompt, item, seat, role, at,
result}` in `conversation.json`): the start ID cannot be used as a send, each
delivery ID is bound to its kind, prompt and item, and a changed payload or
assignment is refused. The transport persists its provider mapping and
receipts in a protected state directory before dispatch and after completion,
and the work adapter persists its attempt journal in the same protected
directory. Both writers sync the pending file before rename and the parent
directory afterward. Both the first reply and later status checks release a
receipt only while the original journal claim still matches the host's
current binding.

The transport records `running` before dispatch and `done` or `failed` after
it. A `done` receipt takes its answer from the current run's terminal assistant
message after a normal stop. Session files stay disabled. Aborted or ambiguous
completion yields a failed receipt without an answer. A mismatched, missing-ID
or answerless success receipt is refused. Concurrent identical sends
cannot overwrite the first running claim. A `running` or failed receipt is not
success. An identical replay of a completed delivery returns the original
receipt without another prompt; a changed prompt or item is refused.

A restart ends the conversation. The reopened provider returns stored receipts and reports itself
busy, so a new turn is refused before it is claimed. New work needs a new conversation.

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
- Durable receipt, native-session mapping and protected state directory
  protection across a real provider process restart before acknowledgement
  and host power loss. The stand-in exercises the sync calls and recovery
  from readable files in a fresh adapter.
- Device pairing, revocation and TLS termination owned by the enclosing
  protected endpoint.
- A time limit on a turn. The adapter sets none, so a model that never answers
  leaves the turn `running` until the provider stops.

Run the stand-in tests with:

```sh
npx vitest run packages/server/src/server/ci-keeper/pi.test.ts --bail=1
```
