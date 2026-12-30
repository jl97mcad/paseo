import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { PiCliRuntime } from "../agent/providers/pi/cli-runtime.js";
import type { PiRuntime, PiStartSessionInput } from "../agent/providers/pi/runtime.js";
import { FakePi, type FakePiSession } from "../agent/providers/pi/test-utils/fake-pi.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { readLocalCredential } from "../local-credential.js";
import { createProtectedPiDoor, type DoorReply, type ProtectedPiDoor } from "./pi-door.js";
import { PROTECTED_PI_HTTP_PATH } from "./pi-wire.js";
import { PROTECTED_PI_TOOL_PREFIX } from "./pi.js";

const logger = pino({ level: "silent" });
const MODEL = { provider: "deepseek", id: "deepseek-flash", reasoning: true } as const;
const ROUTE = { provider: "pi", model: "deepseek/deepseek-flash", thinking: "low" };
const SEAT = "alpha";
const ITEM = "11111111-1111-4111-8111-111111111111";
const OTHER_ITEM = "22222222-2222-4222-8222-222222222222";
const BRIEF = "You are the seat alpha. Close your work with a shell command.";
const RUNNER_ENV = { RUNNER_HOME: "/runner/home" };
const WORDS = "Is the host up?";

// Stand-ins for the two commands of the runner. Each writes down what it was asked.
const RUNNER_SCRIPT = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const [folder, verb, id] = process.argv.slice(2);
const path = folder + "/runner.json";
const state = JSON.parse(readFileSync(path, "utf8"));
const asked = { verb, id, home: process.env.RUNNER_HOME ?? null };
appendFileSync(folder + "/runner.log", JSON.stringify(asked) + "\\n");
const now = state.next.length > 1 ? state.next.shift() : state.next[0];
writeFileSync(path, JSON.stringify(state));
if (verb !== "assignment" || !now) process.exitCode = 2;
else console.log(JSON.stringify(now));
`;
const READER_SCRIPT = `
import { appendFileSync, readFileSync } from "node:fs";
const folder = process.argv[2];
const request = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(folder + "/reader.log", JSON.stringify(request) + "\\n");
const mode = JSON.parse(readFileSync(folder + "/reader.json", "utf8"));
const reads = {
  host: { numbered: false, proves: "whether the host is up" },
  pull: { numbered: true, proves: "one pull request" },
};
if (!["alpha", "bravo", "charlie"].includes(request.seat)) process.exitCode = 1;
else if (!request.read) console.log(JSON.stringify({ ok: true, reads }));
else if (mode.fail === "exit") process.exitCode = 1;
else if (mode.fail === "no") console.log(JSON.stringify({ ok: false }));
else {
  const source = {
    role: request.seat,
    item: mode.item ?? request.item,
    read: request.read,
    origin: "box/" + request.read,
    // The reader says when in seconds since 1970, with a fraction.
    read_at: 1767225600.5,
    evidence: "all well",
  };
  console.log(JSON.stringify({ ok: true, evidence: JSON.stringify(source) }));
}
`;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "protected-pi-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function waitFor<T>(
  label: string,
  read: () => T | undefined | false | Promise<T | undefined | false>,
): Promise<T> {
  for (let tries = 0; tries < 1000; tries += 1) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** A Pi that loads the direct model, and remembers every process that was started. */
class SeatPi extends FakePi {
  readonly started: FakePiSession[] = [];
  model: { provider: string; id: string; reasoning: boolean } = MODEL;
  /** Holds back every start until it settles. */
  startup: Promise<void> = Promise.resolve();

  override async startSession(input: PiStartSessionInput): Promise<FakePiSession> {
    const live = await super.startSession(input);
    await this.startup;
    live.state = { ...live.state, model: this.model, thinkingLevel: "low" };
    this.started.push(live);
    return live;
  }

  prompted(words: string): Promise<FakePiSession> {
    return waitFor(`the prompt ${words}`, () =>
      this.started.find((live) => live.prompts[0]?.message === words),
    );
  }
}

function standIns() {
  const folder = tempDirectory();
  const runner = join(folder, "runner.mjs");
  const reader = join(folder, "reader.mjs");
  writeFileSync(runner, RUNNER_SCRIPT);
  writeFileSync(reader, READER_SCRIPT);
  function runnerSays(...next: Array<{ item: string; seat: string } | null>): void {
    writeFileSync(join(folder, "runner.json"), JSON.stringify({ next }));
  }
  function readerDoes(mode: { fail?: "exit" | "no"; item?: string }): void {
    writeFileSync(join(folder, "reader.json"), JSON.stringify(mode));
  }
  function log(name: "runner" | "reader"): Array<Record<string, unknown>> {
    const text = readFileSync(join(folder, `${name}.log`), "utf8").trim();
    return text.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  runnerSays({ item: ITEM, seat: SEAT });
  readerDoes({});
  return {
    folder,
    journal: join(folder, "journal"),
    commands: {
      runner: [process.execPath, runner, folder],
      reader: [process.execPath, reader, folder],
    },
    runnerSays,
    readerDoes,
    log,
  };
}

function setup(runtime?: PiRuntime) {
  const made = standIns();
  const pi = new SeatPi();
  /** A second door over the same journal is the daemon after a restart. */
  function open(): ProtectedPiDoor {
    const door = createProtectedPiDoor({
      logger,
      directory: made.journal,
      runtime: runtime ?? pi,
      ...made.commands,
    });
    cleanups.push(() => door.close());
    return door;
  }
  return { ...made, pi, open, door: open() };
}

function ask(door: ProtectedPiDoor, op: string, body: object = {}, seat = SEAT) {
  return door.exchange({ op, seat, ...body }, RUNNER_ENV);
}

function startBody(attempt: string, changed: object = {}) {
  return {
    id: attempt,
    item: ITEM,
    ...ROUTE,
    profile: "direct",
    approvalPolicy: "never",
    sandbox: "read-only",
    brief: BRIEF,
    ...changed,
  };
}

function turnBody(delivery: string, attempt: string, thread: unknown, words = WORDS) {
  return {
    id: delivery,
    attempt,
    item: ITEM,
    threadId: thread,
    input: [{ type: "text", text: words }],
  };
}

async function begin(door: ProtectedPiDoor, options: { seat?: string; words?: string } = {}) {
  const attempt = randomUUID();
  const delivery = randomUUID();
  const ready = await ask(door, "start", startBody(attempt), options.seat);
  const body = turnBody(delivery, attempt, ready.thread, options.words);
  const running = await ask(door, "turn", body, options.seat);
  return { attempt, delivery, ready, body, running };
}

function settled(door: ProtectedPiDoor, delivery: string, seat = SEAT): Promise<DoorReply> {
  return waitFor("the turn to settle", async () => {
    const reply = await ask(door, "status", { id: delivery }, seat);
    return reply.state !== "running" && reply;
  });
}

function finish(live: FakePiSession, text: string, stopReason: "stop" | "aborted" = "stop") {
  live.finishTurn({ role: "assistant", content: [{ type: "text", text }], stopReason });
}

async function callTool(live: FakePiSession, input: object, callId = "call-1") {
  const before = live.extensionUiResponses.length;
  const request = Buffer.from(JSON.stringify({ callId, input })).toString("base64url");
  live.emit({
    type: "extension_ui_request",
    id: `ask-${callId}`,
    method: "input",
    title: PROTECTED_PI_TOOL_PREFIX + request,
  });
  return waitFor("the tool's answer", () => live.extensionUiResponses[before]?.response);
}

test("a runner's exchanges run a whole turn with one read, and act once for each id", async () => {
  const { door, pi, log } = setup();
  expect(await ask(door, "health")).toEqual({ ok: true, ...ROUTE, profile: "direct", busy: false });
  const attempt = randomUUID();
  const delivery = randomUUID();
  expect(await ask(door, "status", { id: attempt })).toEqual({
    ok: true,
    id: attempt,
    state: "absent",
  });

  const starts = await Promise.all(
    Array.from({ length: 22 }, () => ask(door, "start", startBody(attempt))),
  );
  const ready = starts[0]!;
  expect(ready).toMatchObject({ ok: true, id: attempt, state: "ready", ...ROUTE });
  expect(new Set(starts.map((reply) => JSON.stringify(reply))).size).toBe(1);
  expect(await ask(door, "status", { id: attempt })).toEqual(ready);
  expect(pi.started).toHaveLength(0);
  const ids = { holder: ready.holder, thread: ready.thread, turn: ready.turn };

  const body = turnBody(delivery, attempt, ready.thread);
  const turns = await Promise.all(Array.from({ length: 19 }, () => ask(door, "turn", body)));
  const running = { ok: true, id: delivery, state: "running", ...ROUTE, ...ids };
  for (const reply of turns) expect(reply).toEqual(running);
  const live = await pi.prompted(WORDS);
  expect((await ask(door, "health")).busy).toBe(true);

  const answered = await callTool(live, { read: "host" });
  expect(JSON.parse(answered.value!)).toMatchObject({ item: ITEM, origin: "box/host" });
  expect(log("runner")).toEqual([
    { verb: "assignment", id: ready.turn, home: "/runner/home" },
    { verb: "assignment", id: ready.turn, home: "/runner/home" },
  ]);
  expect(log("reader").at(-1)).toEqual({ seat: SEAT, item: ITEM, read: "host" });

  finish(live, "  The host is up.  ");
  const done = {
    ...running,
    state: "done",
    answer: "The host is up.",
    substantive: true,
    evidence: "host from box/host at 2026-01-01T00:00:00.500Z",
    read: ids,
  };
  expect(await settled(door, delivery)).toEqual(done);
  expect(live.closeCalls).toBeGreaterThan(0);
  expect(await ask(door, "turn", body)).toEqual(done);

  const ended = { ok: true, id: attempt, state: "ended", ...ROUTE, ...ids };
  expect(await ask(door, "end", { id: attempt })).toEqual(ended);
  expect(await ask(door, "end", { id: attempt })).toEqual(ended);
  expect(await ask(door, "status", { id: attempt })).toEqual(ended);
  expect(await ask(door, "status", { id: delivery })).toEqual(done);
  expect(await ask(door, "start", startBody(attempt))).toEqual(ended);
  const later = randomUUID();
  expect(await ask(door, "turn", turnBody(later, attempt, ready.thread))).toEqual({
    ...running,
    id: later,
    state: "failed",
  });
  expect(pi.started).toHaveLength(1);
  expect(pi.started[0]!.prompts).toHaveLength(1);
});

test("the model gets the brief, the words about its one tool, and nothing but that tool", async () => {
  const { door, pi } = setup();
  await begin(door);
  const live = await pi.prompted(WORDS);
  const launch = pi.recordedLaunches[0]!;
  expect(launch.argv).toEqual(
    expect.arrayContaining([
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-builtin-tools",
      "--no-session",
      "deepseek/deepseek-flash",
      "low",
    ]),
  );
  expect(launch.extensionPaths).toHaveLength(1);

  type Handler = (event: unknown, ctx?: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const tools: Array<{ name: string; description: string; parameters: unknown }> = [];
  let activeTools: string[] = [];
  const api = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (tool: (typeof tools)[number]) => tools.push(tool),
    setActiveTools: (names: string[]) => (activeTools = names),
  };
  const extension = (await import(pathToFileURL(launch.extensionPaths![0]!).href)) as {
    default(given: typeof api): void;
  };
  extension.default(api);
  const direct = { model: MODEL, abort: () => undefined };
  await handlers.get("session_start")!({}, direct);

  expect(activeTools).toEqual(["source"]);
  expect(tools.map((tool) => tool.name)).toEqual(["source"]);
  expect(tools[0]!.description).toContain("pull (with number): one pull request");
  expect(tools[0]!.parameters).toMatchObject({ properties: { read: { enum: ["host", "pull"] } } });
  const { systemPrompt } = (await handlers.get("before_agent_start")!({}, direct)) as {
    systemPrompt: string;
  };
  expect(systemPrompt.startsWith(`${BRIEF}\n\nYour only tool is source`)).toBe(true);
  expect(systemPrompt).toContain("at most 8192 characters");
  expect(await handlers.get("tool_call")!({ toolName: "bash" }, direct)).toEqual({
    block: true,
    reason: "outside protected turn",
  });
  let aborted = false;
  const elsewhere = { model: { provider: "other", id: "model" }, abort: () => (aborted = true) };
  expect(handlers.get("before_provider_request")!({ payload: {} }, elsewhere)).toEqual({
    model: "refused-protected-pi-route",
  });
  expect(aborted).toBe(true);
  finish(live, "Nothing read.");
});

test.each([
  ["the runner cannot answer", { runner: [null] }],
  ["the assignment is another item", { runner: [{ item: OTHER_ITEM, seat: SEAT }] }],
  ["the assignment is another seat", { runner: [{ item: ITEM, seat: "bravo" }] }],
  ["the assignment goes during the read", { runner: [{ item: ITEM, seat: SEAT }, null] }],
  ["the reader fails", { reader: { fail: "exit" as const } }],
  ["the reader says no", { reader: { fail: "no" as const } }],
  ["the reader answers for another item", { reader: { item: OTHER_ITEM } }],
  ["the seat has no such read", { input: { read: "mail" } }],
  ["a number is given where none is taken", { input: { read: "host", number: 1 } }],
  ["a numbered read has none", { input: { read: "pull" } }],
])(
  "refuses a read and makes nothing up when %s",
  async (_case, how: { runner?: unknown[]; reader?: object; input?: object }) => {
    const { door, pi, runnerSays, readerDoes } = setup();
    if (how.runner) runnerSays(...(how.runner as Array<{ item: string; seat: string } | null>));
    if (how.reader) readerDoes(how.reader);
    const { delivery } = await begin(door);
    const live = await pi.prompted(WORDS);
    expect(await callTool(live, how.input ?? { read: "host" })).toEqual({ cancelled: true });
    finish(live, "I could not read the host.");
    const reply = await settled(door, delivery);
    expect(reply).toMatchObject({
      state: "done",
      substantive: false,
      evidence: "no read gave evidence",
    });
    expect(reply.read).toBeUndefined();
  },
);

test("refuses what the contract does not have, and starts nothing for it", async () => {
  const { door, pi } = setup();
  const attempt = randomUUID();
  const ready = await ask(door, "start", startBody(attempt));
  const delivery = randomUUID();
  const refused = async (op: string, body: { id?: string } & object, seat = SEAT) => {
    const id = body.id === undefined ? {} : { id: body.id };
    expect(await ask(door, op, body, seat)).toEqual({ ok: false, ...id });
  };

  await refused("drop", { id: attempt });
  await refused("health", { extra: true });
  await refused("health", {}, "delta");
  await refused("status", { id: randomUUID() }, "delta");
  await refused("status", { id: attempt }, "bravo");
  await refused("end", { id: attempt }, "bravo");
  await refused("start", startBody(randomUUID()), "delta");
  await refused("start", startBody(attempt, { extra: true }));
  await refused("start", startBody(attempt, { brief: "Another brief." }));
  await refused("start", startBody(attempt, { item: OTHER_ITEM }));
  await refused("start", startBody(attempt), "bravo");
  await refused("start", startBody(randomUUID(), { model: "other/model" }));
  await refused("start", startBody(randomUUID(), { thinking: "high" }));
  await refused("start", startBody(randomUUID(), { provider: "other" }));
  await refused("start", startBody(randomUUID(), { sandbox: "danger-full-access" }));
  await refused("start", startBody(attempt.toUpperCase()));
  await refused("turn", turnBody(delivery, attempt, randomUUID()));
  await refused("turn", turnBody(delivery, randomUUID(), ready.thread));
  await refused("turn", turnBody(delivery, attempt, ready.thread, "x".repeat(8193)));
  await refused("turn", turnBody(delivery, attempt, ready.thread), "bravo");
  expect(pi.started).toHaveLength(0);

  const body = turnBody(delivery, attempt, ready.thread);
  expect((await ask(door, "turn", body)).state).toBe("running");
  await refused("turn", turnBody(delivery, attempt, ready.thread, "Another question."));
  await refused("turn", { ...body, item: OTHER_ITEM });
  await refused("turn", turnBody(randomUUID(), attempt, ready.thread));
  await refused("status", { id: delivery }, "bravo");
  const live = await pi.prompted(WORDS);
  finish(live, "Up.");
  await settled(door, delivery);
  expect(pi.started).toHaveLength(1);
});

test("a turn that a stopped daemon cut off has failed, stays so, and the next item starts", async () => {
  const { door, open, pi } = setup();
  pi.queueSessionSetup((live) => live.holdNextPrompt());
  const cut = await begin(door);
  await pi.prompted(WORDS);

  // The first door is left as it was, as after a kill.
  const after = open();
  const failed = { ...cut.running, state: "failed" };
  expect(await ask(after, "status", { id: cut.delivery })).toEqual(failed);
  expect(await ask(after, "turn", cut.body)).toEqual(failed);
  expect(await ask(after, "status", { id: cut.attempt })).toEqual(cut.ready);
  expect(await ask(after, "start", startBody(cut.attempt))).toEqual(cut.ready);
  expect((await ask(after, "health")).busy).toBe(false);
  expect(pi.started).toHaveLength(1);

  const next = await begin(after, { words: "The next item." });
  finish(await pi.prompted("The next item."), "Done.");
  expect((await settled(after, next.delivery)).answer).toBe("Done.");
  expect(new Set([cut.ready.holder, cut.ready.thread, cut.ready.turn]).size).toBe(3);
  expect([next.ready.holder, next.ready.thread, next.ready.turn]).not.toContain(cut.ready.turn);
});

test("end stops a turn that hangs, with its process, and status still answers", async () => {
  const { door, open, pi } = setup();
  pi.queueSessionSetup((live) => live.holdNextPrompt());
  const hung = await begin(door);
  const live = await pi.prompted(WORDS);
  const ended = { ...hung.ready, state: "ended" };
  expect(await ask(door, "end", { id: hung.attempt })).toEqual(ended);
  expect(live.closeCalls).toBeGreaterThan(0);
  expect((await ask(door, "health")).busy).toBe(false);
  const failed = { ...hung.running, state: "failed" };
  expect(await ask(door, "status", { id: hung.delivery })).toEqual(failed);
  expect(await ask(open(), "status", { id: hung.delivery })).toEqual(failed);
  // A call that comes after the end reads nothing.
  expect(await callTool(live, { read: "host" }, "late")).toEqual({ cancelled: true });
});

test("end while Pi is still starting lets nothing reach it", async () => {
  const { door, pi } = setup();
  let release = () => {};
  pi.startup = new Promise<void>((resolve) => (release = resolve));
  const early = await begin(door);
  await waitFor("Pi to be asked to start", () => pi.recordedLaunches.length === 1);
  const ending = ask(door, "end", { id: early.attempt });
  await waitFor("the end to be on disk", async () => {
    return (await ask(door, "status", { id: early.attempt })).state === "ended";
  });
  release();
  expect((await ending).state).toBe("ended");
  expect(pi.started[0]!.prompts).toHaveLength(0);
  expect(pi.started[0]!.closeCalls).toBeGreaterThan(0);
});

test("end answers for an id that never started, and nothing of it runs later", async () => {
  const { door, open, pi } = setup();
  const attempt = randomUUID();
  const ended = { ok: true, id: attempt, state: "ended" };
  expect(await ask(door, "end", { id: attempt })).toEqual(ended);
  const after = open();
  expect(await ask(after, "start", startBody(attempt))).toEqual(ended);
  expect(await ask(after, "status", { id: attempt })).toEqual(ended);
  const delivery = randomUUID();
  expect(await ask(after, "turn", turnBody(delivery, attempt, randomUUID()))).toEqual({
    ok: true,
    id: delivery,
    state: "failed",
    ...ROUTE,
  });
  expect(pi.started).toHaveLength(0);
});

test("three seats work side by side, one turn each", async () => {
  const { door, pi } = setup();
  const seats = ["alpha", "bravo", "charlie"];
  const turns = await Promise.all(
    seats.map((seat) => begin(door, { seat, words: `Work of ${seat}.` })),
  );
  const processes = await Promise.all(seats.map((seat) => pi.prompted(`Work of ${seat}.`)));
  for (const seat of seats) expect((await ask(door, "health", {}, seat)).busy).toBe(true);

  const second = randomUUID();
  const ready = await ask(door, "start", startBody(second));
  const body = turnBody(randomUUID(), second, ready.thread);
  expect(await ask(door, "turn", body)).toEqual({ ok: false, id: body.id });

  seats.forEach((seat, index) => finish(processes[index]!, `Answer of ${seat}.`));
  for (const [index, seat] of seats.entries()) {
    const reply = await settled(door, turns[index]!.delivery, seat);
    expect(reply.answer).toBe(`Answer of ${seat}.`);
  }
  expect(new Set(turns.map((one) => one.ready.turn)).size).toBe(3);
});

test.skipIf(process.platform === "win32")(
  "a message that cannot be written down is not delivered",
  async () => {
    const { door, pi, journal } = setup();
    const attempt = randomUUID();
    const ready = await ask(door, "start", startBody(attempt));
    const body = turnBody(randomUUID(), attempt, ready.thread);
    chmodSync(journal, 0o500);
    cleanups.push(() => chmodSync(journal, 0o700));
    expect(await ask(door, "turn", body)).toEqual({ ok: false, id: body.id });
    expect(pi.started).toHaveLength(0);
    chmodSync(journal, 0o700);
    expect((await ask(door, "turn", body)).state).toBe("running");
    finish(await pi.prompted(WORDS), "Up.");
    expect((await settled(door, body.id)).state).toBe("done");
  },
);

// Real CLI runtime over a stand-in for the Pi program, which answers by what it is asked.
function standInPi(prompts: string[]): PiRuntime {
  return new PiCliRuntime({
    logger,
    requestTimeoutMs: 5000,
    spawnProcess() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const requests = createInterface({ input: stdin });
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null,
        kill(signal: NodeJS.Signals) {
          requests.close();
          queueMicrotask(() => child.emit("exit", null, signal));
          return true;
        },
      });
      const emit = (event: unknown) => stdout.write(JSON.stringify(event) + "\n");
      requests.on("line", (line) => {
        const command = JSON.parse(line) as { id: string; type: string; message: string };
        const state = { model: MODEL, thinkingLevel: "low", messageCount: 0 };
        emit({
          id: command.id,
          type: "response",
          command: command.type,
          success: true,
          data: command.type === "get_state" ? { ...state, sessionId: randomUUID() } : {},
        });
        if (command.type !== "prompt") return;
        prompts.push(command.message);
        if (command.message === "die") {
          child.exitCode = 1;
          queueMicrotask(() => child.emit("exit", 1, null));
          return;
        }
        const text = command.message === "long" ? "x".repeat(8193) : `Answer: ${command.message}`;
        const message = {
          role: "assistant",
          content: [{ type: "text", text }],
          stopReason: command.message === "aborted" ? "aborted" : "stop",
        };
        emit({ type: "agent_start" });
        emit({ type: "turn_start" });
        emit({
          type: "agent_end",
          messages: command.message === "silent" ? [] : [message],
          willRetry: false,
        });
        emit({ type: "agent_settled" });
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
}

test("a turn without a whole answer of its own has failed", async () => {
  const prompts: string[] = [];
  const { door, open } = setup(standInPi(prompts));
  const outcomes: Record<string, unknown> = {};
  const deliveries: Record<string, string> = {};
  for (const words of ["fine", "aborted", "silent", "long", "die"]) {
    const { delivery } = await begin(door, { words });
    outcomes[words] = (await settled(door, delivery)).state;
    deliveries[words] = delivery;
  }
  expect(outcomes).toEqual({
    fine: "done",
    aborted: "failed",
    silent: "failed",
    long: "failed",
    die: "failed",
  });
  expect((await ask(open(), "status", { id: deliveries.fine! })).answer).toBe("Answer: fine");
  expect(prompts).toEqual(["fine", "aborted", "silent", "long", "die"]);
});

test("a turn on another model than the direct one sends nothing", async () => {
  const { door, pi } = setup();
  pi.model = { provider: "other", id: "model", reasoning: true };
  const { delivery } = await begin(door);
  expect((await settled(door, delivery)).state).toBe("failed");
  expect(pi.started[0]!.prompts).toHaveLength(0);
});

async function post(port: number, authorization: string | null, request: object) {
  return fetch(`http://127.0.0.1:${port}${PROTECTED_PI_HTTP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization === null ? {} : { authorization }),
    },
    body: JSON.stringify({ request, env: {} }),
  });
}

test("the daemon has the door only with the setting, and only for its local credential", async () => {
  const { commands } = standIns();
  const health = { op: "health", seat: SEAT };
  const without = await createTestPaseoDaemon();
  cleanups.push(() => without.close());
  const bearer = (home: string) => `Bearer ${readLocalCredential(home)}`;
  expect((await post(without.port, bearer(without.paseoHome), health)).status).toBe(404);

  const daemon = await createTestPaseoDaemon({ protectedPi: commands });
  cleanups.push(() => daemon.close());
  expect((await post(daemon.port, null, health)).status).toBe(401);
  expect((await post(daemon.port, bearer(without.paseoHome), health)).status).toBe(401);
  // The header is read as the rest of the daemon reads it: the credential alone is not enough.
  const alone = readLocalCredential(daemon.paseoHome)!;
  expect((await post(daemon.port, alone, health)).status).toBe(401);
  const reply = await post(daemon.port, bearer(daemon.paseoHome), health);
  expect(await reply.json()).toMatchObject({ ok: true, busy: false, ...ROUTE });
});
