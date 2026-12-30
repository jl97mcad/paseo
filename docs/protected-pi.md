# Protected Pi turns

A runner of the same login can have the daemon run a turn for a seat that has no shell: a fresh Pi
session with the seat's brief, one message, one read tool and one answer. Your chats, agents and
ordinary Pi provider take no part. The CI Keeper's conversation is a separate thing.

## Set it up

Name the runner's two commands in `$PASEO_HOME/config.json` and restart the daemon:

```json
{
  "daemon": {
    "protectedPi": { "runner": ["/path/to/runner"], "reader": ["/path/to/reader"] }
  }
}
```

Without this setting the daemon has no such door. Both commands run without a shell. Name a `runner`
path that follows the runner's updates, so that it reads the same register as the one that asks.

## One exchange

`paseo protected-pi` reads one JSON request on standard input and prints one reply.
`--home <path>` picks a daemon other than the default one. Exit 0 means the daemon replied. Anything
else is no reply, and proves nothing about what happened: ask `status` with the same id.

| `op`     | What it does                                                                                  |
| -------- | --------------------------------------------------------------------------------------------- |
| `health` | Gives the route, and `busy` while the seat has a turn under way                               |
| `start`  | Reserves a session for `id`, with its `holder`, `thread` and `turn` ids. No Pi yet            |
| `turn`   | Takes the one message of a session, starts Pi and answers `running` at once                   |
| `status` | Of a session: `absent`, `ready`, `ended`. Of a message: `absent`, `running`, `failed`, `done` |
| `end`    | Stops the session and its Pi process for good, also for an id that never started              |

The request fields are the schemas in
[`pi-door.ts`](../packages/server/src/server/ci-keeper/pi-door.ts). Unknown operations and fields are
refused. A refusal is `{"ok": false}`, with the request's `id`.

A `done` reply has the `answer`, `substantive` and `evidence`. `substantive` is true when at least one
read of that turn gave evidence, and `evidence` names those reads with their origin and time. No model
judges either.

The command passes its `RUNNER_CONFIG`, `RUNNER_SETTINGS`, `RUNNER_HOME` and `RUNNER_MACHINE` to the
daemon, and `runner` gets them back.

The command posts to `/api/protected-pi` on the daemon's own listener with the
[local credential](../SECURITY.md) of this daemon run. The daemon password does not open it, and
the relay does not carry it.

## What the two commands say

`runner assignment <turn id>` prints `{"item": "...", "seat": "..."}` and exits 0 while that turn has
the item. Paseo asks before and after each read, and waits 20 seconds.

`reader` is the only list of seats and reads. One run is one JSON object in and one out, exit 0, within
100 seconds and 262144 bytes:

- `{"seat": "name"}` gives
  `{"ok": true, "reads": {"<read>": {"numbered": false, "proves": "..."}}}`. A seat it does not know
  is a refusal.
- `{"seat": "name", "item": "<uuid>", "read": "<read>"}`, with `"number"` for a numbered read, gives
  `{"ok": true, "evidence": "<JSON text>"}`. The text has `role`, `item` and `read` as asked, `origin`
  and `read_at` in seconds since 1970. The model gets it whole.

A read is refused, and the turn goes on without it, when either command fails or is late, the
assignment differs, or the reader answers something else. A turn has at most 30 tool calls.

## What a session has

- Provider `pi`, model `deepseek/deepseek-flash`, thinking `low`. A Pi that loaded anything else gets
  no message.
- One tool, `source`, with the seat's reads. No shell, files, MCP, skills, extensions or context files.
- A system prompt that is the brief, then a few fixed words: the tool only reads, the last message is
  the answer of at most 8192 characters, and it says what could not be read. It replaces Pi's own.
- An empty temporary folder and no session file.
- The daemon's Pi installation, sign-in and `agents.providers.pi` command and environment.

## Once, also after a restart

The journal in `$PASEO_HOME/protected-pi` has one file for each attempt, with the brief, the message
and the answer. `start` acts once and `turn` delivers once for an id. Each is on disk before it is
answered or anything runs. A turn that a stopped daemon cut off is `failed`. One seat has one turn at
a time; seats run side by side. Paseo sets no time limit on a turn: the runner sends `end`. Nothing
removes old journal files.

## What still needs live verification

The tests use stand-ins for Pi, the runner and the reader. A real Pi 1.10.0 has also run whole turns
through a built daemon, with a local stand-in for the model service and for the reader. Not shown:

- The installed sign-in loading `deepseek/deepseek-flash` at low thinking on the real service.
- A host's own runner and reader commands with this daemon.
- Isolation beyond the launch flags and the tool block. Pi runs as the daemon's user, with its
  environment and no sandbox.
- Recovery after host power loss.

Run the tests with:

```sh
npx vitest run packages/server/src/server/ci-keeper/pi.test.ts --bail=1
```
