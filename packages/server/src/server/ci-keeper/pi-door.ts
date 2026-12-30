/**
 * The door by which a runner of the same login has the protected Pi adapter run a turn: one request
 * in, one reply out. docs/protected-pi.md has the contract.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import express from "express";
import type { Logger } from "pino";
import { z } from "zod";
import { spawnProcess } from "../../utils/spawn.js";
import { terminateWithTreeKill } from "../../utils/tree-kill.js";
import { PiCliRuntime } from "../agent/providers/pi/cli-runtime.js";
import type { PiRuntime } from "../agent/providers/pi/runtime.js";
import type { AgentProviderRuntimeSettingsMap } from "../agent/provider-launch-config.js";
import { extractHttpBearerToken } from "../auth.js";
import { matchesLocalCredential } from "../local-credential.js";
import {
  PROTECTED_PI_HTTP_PATH,
  PROTECTED_PI_REQUEST_BYTES,
  PROTECTED_PI_RUNNER_VARIABLES,
} from "./pi-wire.js";
import {
  PROTECTED_PI_MESSAGE_LIMIT,
  PROTECTED_PI_PROFILE,
  PROTECTED_PI_ROUTE,
  runProtectedPiTurn,
} from "./pi.js";

const COMMAND_REPLY_BYTES = 262_144;
const READER_TIMEOUT_MS = 100_000;
const ASSIGNMENT_TIMEOUT_MS = 20_000;
const MAX_READS = 30;

const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
// Which seats there are is the reader's to say. This only keeps the word well formed.
const seat = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const words = z
  .string()
  .min(1)
  .refine((value) => [...value].length <= PROTECTED_PI_MESSAGE_LIMIT);

const doorRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("health"), seat }),
  z.strictObject({ op: z.literal("status"), seat, id: uuid }),
  z.strictObject({
    op: z.literal("start"),
    seat,
    id: uuid,
    item: uuid,
    provider: z.literal(PROTECTED_PI_ROUTE.provider),
    profile: z.literal(PROTECTED_PI_PROFILE),
    model: z.literal(PROTECTED_PI_ROUTE.model),
    thinking: z.literal(PROTECTED_PI_ROUTE.thinking),
    approvalPolicy: z.literal("never"),
    sandbox: z.literal("read-only"),
    brief: z.string().min(1).max(65_536),
  }),
  z.strictObject({
    op: z.literal("turn"),
    seat,
    id: uuid,
    attempt: uuid,
    item: uuid,
    threadId: uuid,
    input: z.tuple([z.strictObject({ type: z.literal("text"), text: words })]),
  }),
  z.strictObject({ op: z.literal("end"), seat, id: uuid }),
]);
type DoorRequest = z.infer<typeof doorRequest>;
type StartRequest = Extract<DoorRequest, { op: "start" }>;
type TurnRequest = Extract<DoorRequest, { op: "turn" }>;

const runnerEnvironment = z.partialRecord(z.enum(PROTECTED_PI_RUNNER_VARIABLES), z.string());
export type RunnerEnvironment = z.infer<typeof runnerEnvironment>;

const journaledRead = z.strictObject({
  read: z.string(),
  number: z.number().int().positive().optional(),
  origin: z.string(),
  readAt: z.string(),
});
type JournaledRead = z.infer<typeof journaledRead>;

const sent = { delivery: uuid, text: z.string(), piTurn: z.string().optional() };
const journaledMessage = z.discriminatedUnion("state", [
  z.strictObject({ ...sent, state: z.literal("running") }),
  z.strictObject({ ...sent, state: z.literal("failed") }),
  z.strictObject({
    ...sent,
    state: z.literal("done"),
    answer: z.string(),
    reads: z.array(journaledRead),
  }),
]);
type JournaledMessage = z.infer<typeof journaledMessage>;
type Outcome = { state: "failed" } | { state: "done"; answer: string; reads: JournaledRead[] };

const openAttempt = z.strictObject({
  kind: z.literal("open"),
  id: uuid,
  seat,
  item: uuid,
  brief: z.string(),
  holder: uuid,
  thread: uuid,
  turn: uuid,
  ended: z.boolean(),
  message: journaledMessage.nullable(),
});
type OpenAttempt = z.infer<typeof openAttempt>;
const journaledAttempt = z.discriminatedUnion("kind", [
  // Ended before any start: a later start with this id starts nothing.
  z.strictObject({ kind: z.literal("ended"), id: uuid, seat }),
  openAttempt,
]);
type Attempt = z.infer<typeof journaledAttempt>;

const readsReply = z.object({
  ok: z.literal(true),
  reads: z.record(z.string(), z.object({ numbered: z.boolean(), proves: z.string() })),
});
type ReadTable = z.infer<typeof readsReply>["reads"];
const readReply = z.object({ ok: z.literal(true), evidence: z.string() });
const sourceRecord = z.object({
  role: z.string(),
  item: z.string(),
  read: z.string(),
  origin: z.string().min(1),
  // Seconds since 1970, as the reader's clock gives them.
  read_at: z.number().positive(),
});
const assignmentReply = z.object({ item: z.string(), seat: z.string() });

export type DoorReply = { ok: boolean } & Record<string, unknown>;

export interface ProtectedPiCommands {
  /** The command that says which item and seat a turn has: `<runner> assignment <id>`. */
  runner: string[];
  /** The command that says which reads a seat has, and does them. */
  reader: string[];
}

export interface ProtectedPiDoorOptions extends ProtectedPiCommands {
  logger: Logger;
  /** Where the journal lives: one file for each attempt. */
  directory: string;
  runtime: PiRuntime;
}

export interface ProtectedPiDoor {
  /** One exchange. It does not throw: what cannot be done is `{ok: false}`. */
  exchange(request: unknown, env: RunnerEnvironment): Promise<DoorReply>;
  close(): Promise<void>;
}

class Refused extends Error {
  constructor(reason: string) {
    super(`Protected Pi refused: ${reason}`);
    this.name = "Refused";
  }
}

// The parser's own error quotes the text, which here is what was read.
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused("a reply is not JSON");
  }
}

interface CommandRun {
  argv: string[];
  input?: string;
  env: NodeJS.ProcessEnv;
  envOverlay?: RunnerEnvironment;
  timeoutMs: number;
  signal: AbortSignal;
}

/** One run of a local command: its output, when it ends with 0 in time and within the limit. */
async function runCommand(run: CommandRun): Promise<string> {
  run.signal.throwIfAborted();
  const [command = "", ...args] = run.argv;
  const child = spawnProcess(command, args, {
    env: run.env,
    envOverlay: run.envOverlay,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let stopping: Promise<unknown> | undefined;
  function stop(): void {
    stopping ??= terminateWithTreeKill(child, { gracefulTimeoutMs: 1000, forceTimeoutMs: 2000 });
    // A grandchild that outlives the command must not hold the exchange open.
    child.stdout?.destroy();
  }
  const timer = setTimeout(stop, run.timeoutMs);
  run.signal.addEventListener("abort", stop);
  child.stdout?.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > COMMAND_REPLY_BYTES) stop();
    else chunks.push(chunk);
  });
  // A command that ends without reading its input is judged by how it ends.
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(run.input ?? "");
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    await stopping;
    if (stopping || code !== 0) throw new Refused(`${command} gave no reply`);
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener("abort", stop);
  }
}

// What the answer and the evidence go into keeps neither NUL nor a lone surrogate.
function clean(text: string): string {
  return Buffer.from(text.replaceAll("\0", ""), "utf8").toString("utf8").trim();
}

function cleanAnswer(text: string): string {
  const answer = clean(text);
  if (!answer || [...answer].length > PROTECTED_PI_MESSAGE_LIMIT)
    throw new Refused("the answer has no fit size");
  return answer;
}

function evidenceOf(reads: JournaledRead[]): string {
  if (reads.length === 0) return "no read gave evidence";
  return clean(
    reads
      .map((one) => {
        const number = one.number === undefined ? "" : ` ${one.number}`;
        return `${one.read}${number} from ${one.origin} at ${one.readAt}`;
      })
      .join("; "),
  );
}

function sourceTool(reads: ReadTable) {
  const lines = Object.entries(reads).map(
    ([name, one]) => `${name}${one.numbered ? " (with number)" : ""}: ${one.proves}`,
  );
  return {
    description: ["Read one fixed source of the item you work on.", ...lines].join("\n"),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["read"],
      properties: {
        read: { type: "string", enum: Object.keys(reads) },
        number: { type: "integer", minimum: 1 },
      },
    },
  };
}

const readArguments = z.strictObject({
  read: z.string(),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
});

function parseArguments(reads: ReadTable, input: unknown): z.infer<typeof readArguments> {
  const args = readArguments.parse(input);
  const one = Object.hasOwn(reads, args.read) ? reads[args.read] : undefined;
  if (!one || one.numbered !== (args.number !== undefined)) throw new Refused("no such read");
  return args;
}

function requireSeat(attempt: Attempt, claimed: string): void {
  if (attempt.seat !== claimed) throw new Refused("another seat");
}

function natives(attempt: OpenAttempt) {
  return {
    ...PROTECTED_PI_ROUTE,
    holder: attempt.holder,
    thread: attempt.thread,
    turn: attempt.turn,
  };
}

function attemptView(attempt: Attempt): DoorReply {
  if (attempt.kind === "ended") return { ok: true, id: attempt.id, state: "ended" };
  const state = attempt.ended ? "ended" : "ready";
  return { ok: true, id: attempt.id, state, ...natives(attempt) };
}

function messageView(attempt: OpenAttempt, message: JournaledMessage): DoorReply {
  const view = { ok: true, id: message.delivery, state: message.state, ...natives(attempt) };
  if (message.state !== "done") return view;
  const substantive = message.reads.length > 0;
  const { holder, thread, turn } = attempt;
  return {
    ...view,
    answer: message.answer,
    substantive,
    evidence: evidenceOf(message.reads),
    ...(substantive ? { read: { holder, thread, turn } } : {}),
  };
}

function cutOff(message: JournaledMessage | null): JournaledMessage | null {
  if (message?.state !== "running") return message;
  return { ...message, state: "failed" };
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function createProtectedPiDoor(options: ProtectedPiDoorOptions): ProtectedPiDoor {
  const { logger, directory } = options;
  const attempts = new Map<string, Attempt>();
  const deliveries = new Map<string, string>();
  // The turns that have a process now. After a restart there are none.
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  const lifetime = new AbortController();
  let loading: Promise<void> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  // Every look at the journal that leads to a write of it goes through here, one at a time.
  function locked<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  }

  function remember(attempt: Attempt): void {
    attempts.set(attempt.id, attempt);
    if (attempt.kind === "open" && attempt.message) {
      deliveries.set(attempt.message.delivery, attempt.id);
    }
  }

  async function write(attempt: Attempt): Promise<void> {
    const path = join(directory, `${attempt.id}.json`);
    const pending = `${path}.tmp`;
    await writeFile(pending, JSON.stringify(attempt), { mode: 0o600 });
    await syncPath(pending);
    await rename(pending, path);
    await syncPath(directory);
    remember(attempt);
  }

  async function load(): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".json")) continue;
      const text = await readFile(join(directory, name), "utf8");
      const attempt = journaledAttempt.parse(parseJson(text));
      // A turn that was running when the daemon stopped was cut off.
      if (attempt.kind === "open" && attempt.message?.state === "running") {
        await write({ ...attempt, message: cutOff(attempt.message) });
      } else {
        remember(attempt);
      }
    }
  }

  function loaded(): Promise<void> {
    loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return loading;
  }

  async function askReader(request: object, signal: AbortSignal): Promise<unknown> {
    const reply = await runCommand({
      argv: options.reader,
      input: JSON.stringify(request),
      env: process.env,
      timeoutMs: READER_TIMEOUT_MS,
      signal,
    });
    return parseJson(reply);
  }

  async function readsOf(of: string, signal = lifetime.signal): Promise<ReadTable> {
    const { reads } = readsReply.parse(await askReader({ seat: of }, signal));
    if (Object.keys(reads).length === 0) throw new Refused("the seat has no read");
    return reads;
  }

  function busy(of: string): boolean {
    return [...running.keys()].some((id) => attempts.get(id)?.seat === of);
  }

  async function requireAssignment(
    attempt: OpenAttempt,
    env: RunnerEnvironment,
    signal: AbortSignal,
  ): Promise<void> {
    const base = { ...process.env };
    for (const name of PROTECTED_PI_RUNNER_VARIABLES) delete base[name];
    const reply = await runCommand({
      argv: [...options.runner, "assignment", attempt.turn],
      env: base,
      envOverlay: env,
      timeoutMs: ASSIGNMENT_TIMEOUT_MS,
      signal,
    });
    const now = assignmentReply.parse(parseJson(reply));
    if (now.item !== attempt.item || now.seat !== attempt.seat) {
      throw new Refused("the assignment changed");
    }
  }

  // The one place that ties Pi's own turn id to the reserved one.
  function bindPiTurn(id: string, piTurn: string): Promise<void> {
    return locked(async () => {
      const attempt = attempts.get(id);
      if (attempt?.kind !== "open" || attempt.message?.state !== "running") {
        throw new Refused("the turn is over");
      }
      const bound = attempt.message.piTurn;
      if (bound === undefined) await write({ ...attempt, message: { ...attempt.message, piTurn } });
      else if (bound !== piTurn) throw new Refused("another turn");
    });
  }

  async function deliver(
    attempt: OpenAttempt,
    prompt: string,
    env: RunnerEnvironment,
    signal: AbortSignal,
  ): Promise<Outcome> {
    const table = await readsOf(attempt.seat, signal);
    const reads: JournaledRead[] = [];
    const calls = new Set<string>();
    const answer = await runProtectedPiTurn({
      logger,
      runtime: options.runtime,
      brief: attempt.brief,
      prompt,
      tool: sourceTool(table),
      signal,
      async read(call) {
        if (calls.has(call.callId) || calls.size >= MAX_READS) throw new Refused("too many calls");
        calls.add(call.callId);
        await bindPiTurn(attempt.id, call.piTurn);
        const args = parseArguments(table, call.input);
        await requireAssignment(attempt, env, signal);
        const request = { seat: attempt.seat, item: attempt.item, ...args };
        const { evidence } = readReply.parse(await askReader(request, signal));
        const source = sourceRecord.parse(parseJson(evidence));
        if (
          source.role !== attempt.seat ||
          source.item !== attempt.item ||
          source.read !== args.read
        ) {
          throw new Refused("the reader answered another read");
        }
        await requireAssignment(attempt, env, signal);
        signal.throwIfAborted();
        const readAt = new Date(source.read_at * 1000).toISOString();
        reads.push({ ...args, origin: source.origin, readAt });
        return evidence;
      },
    });
    return { state: "done", answer: cleanAnswer(answer), reads };
  }

  function settle(id: string, outcome: Outcome): Promise<void> {
    return locked(async () => {
      running.delete(id);
      const attempt = attempts.get(id);
      // `end` has had the last word.
      if (attempt?.kind !== "open" || attempt.message?.state !== "running") return;
      const { delivery, text, piTurn } = attempt.message;
      try {
        await write({ ...attempt, message: { delivery, text, piTurn, ...outcome } });
      } catch (error) {
        logger.error({ err: error }, "Protected Pi journal write failed");
        remember({ ...attempt, message: { delivery, text, piTurn, state: "failed" } });
      }
    });
  }

  function launch(attempt: OpenAttempt, prompt: string, env: RunnerEnvironment): void {
    const abort = new AbortController();
    const done = deliver(attempt, prompt, env, abort.signal).then(
      (outcome) => settle(attempt.id, outcome),
      (error: unknown) => {
        logger.warn({ err: error }, "Protected Pi turn failed");
        return settle(attempt.id, { state: "failed" });
      },
    );
    running.set(attempt.id, { abort, done });
  }

  function startedBefore(request: StartRequest): DoorReply | undefined {
    const attempt = attempts.get(request.id);
    if (!attempt) return undefined;
    requireSeat(attempt, request.seat);
    if (
      attempt.kind === "open" &&
      (attempt.item !== request.item || attempt.brief !== request.brief)
    ) {
      throw new Refused("the start changed");
    }
    return attemptView(attempt);
  }

  // Pi is not started here: a session that waits for its message is only in the journal.
  async function start(request: StartRequest): Promise<DoorReply> {
    const known = await locked(async () => startedBefore(request));
    if (known) return known;
    await readsOf(request.seat);
    return locked(async () => {
      const again = startedBefore(request);
      if (again) return again;
      if (deliveries.has(request.id)) throw new Refused("the id names a message");
      const attempt: OpenAttempt = {
        kind: "open",
        id: request.id,
        seat: request.seat,
        item: request.item,
        brief: request.brief,
        holder: randomUUID(),
        thread: randomUUID(),
        turn: randomUUID(),
        ended: false,
        message: null,
      };
      await write(attempt);
      return attemptView(attempt);
    });
  }

  function sentBefore(request: TurnRequest): DoorReply | undefined {
    const attempt = attempts.get(deliveries.get(request.id) ?? "");
    if (attempt?.kind !== "open" || !attempt.message) return undefined;
    requireSeat(attempt, request.seat);
    if (
      attempt.id !== request.attempt ||
      attempt.item !== request.item ||
      attempt.thread !== request.threadId ||
      attempt.message.text !== request.input[0].text
    ) {
      throw new Refused("the message changed");
    }
    return messageView(attempt, attempt.message);
  }

  function turn(request: TurnRequest, env: RunnerEnvironment): Promise<DoorReply> {
    return locked(async () => {
      const before = sentBefore(request);
      if (before) return before;
      const attempt = attempts.get(request.attempt);
      if (!attempt || attempts.has(request.id)) throw new Refused("no such session");
      requireSeat(attempt, request.seat);
      const failed = { ok: true, id: request.id, state: "failed" };
      if (attempt.kind === "ended") return { ...failed, ...PROTECTED_PI_ROUTE };
      if (attempt.item !== request.item || attempt.thread !== request.threadId) {
        throw new Refused("another item or thread");
      }
      if (attempt.ended) return { ...failed, ...natives(attempt) };
      if (attempt.message) throw new Refused("the session had its message");
      if (busy(attempt.seat) || lifetime.signal.aborted) throw new Refused("busy");
      const prompt = request.input[0].text;
      const message: JournaledMessage = { delivery: request.id, text: prompt, state: "running" };
      const next = { ...attempt, message };
      await write(next);
      launch(next, prompt, env);
      return messageView(next, message);
    });
  }

  async function end(id: string, claimed: string): Promise<DoorReply> {
    try {
      return await locked(async () => {
        let attempt = attempts.get(id);
        if (!attempt) {
          attempt = { kind: "ended", id, seat: claimed };
          await write(attempt);
        } else {
          requireSeat(attempt, claimed);
          if (attempt.kind === "open" && !attempt.ended) {
            attempt = { ...attempt, ended: true, message: cutOff(attempt.message) };
            await write(attempt);
          }
        }
        return attemptView(attempt);
      });
    } finally {
      // Outside the lock, which the turn needs in order to finish.
      const live = running.get(id);
      if (live && attempts.get(id)?.seat === claimed) {
        live.abort.abort();
        await live.done;
      }
    }
  }

  async function status(id: string, claimed: string): Promise<DoorReply> {
    const attempt = attempts.get(deliveries.get(id) ?? id);
    if (!attempt) {
      await readsOf(claimed);
      return { ok: true, id, state: "absent" };
    }
    requireSeat(attempt, claimed);
    if (deliveries.has(id) && attempt.kind === "open" && attempt.message) {
      return messageView(attempt, attempt.message);
    }
    return attemptView(attempt);
  }

  async function dispatch(request: DoorRequest, env: RunnerEnvironment): Promise<DoorReply> {
    switch (request.op) {
      case "health":
        await readsOf(request.seat);
        return {
          ok: true,
          ...PROTECTED_PI_ROUTE,
          profile: PROTECTED_PI_PROFILE,
          busy: busy(request.seat),
        };
      case "status":
        return status(request.id, request.seat);
      case "start":
        return start(request);
      case "turn":
        return turn(request, env);
      case "end":
        return end(request.id, request.seat);
    }
  }

  return {
    async exchange(raw, env) {
      const claimed = z.object({ id: z.string() }).safeParse(raw);
      try {
        if (lifetime.signal.aborted) throw new Refused("the door is closed");
        const request = doorRequest.parse(raw);
        await loaded();
        return await dispatch(request, env);
      } catch (error) {
        logger.warn({ err: error }, "Protected Pi request refused");
        return { ok: false, ...(claimed.success ? { id: claimed.data.id } : {}) };
      }
    },
    async close() {
      lifetime.abort();
      // An exchange that was at the journal may still have begun a turn.
      await queue;
      const live = [...running.values()];
      for (const one of live) one.abort.abort();
      await Promise.all(live.map((one) => one.done));
    },
  };
}

const doorBody = z.strictObject({ request: z.unknown(), env: runnerEnvironment });

/**
 * The door over the daemon's own HTTP listener, for one who can read the local credential of this
 * run, as the daemon's command line does. A password is not enough and is not asked for.
 */
function createProtectedPiRoute(
  door: ProtectedPiDoor,
  current: () => string | null,
): express.RequestHandler[] {
  return [
    (req, res, next) => {
      const expected = current();
      const given = extractHttpBearerToken(req.headers.authorization);
      if (!expected || !given || !matchesLocalCredential(expected, given)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      next();
    },
    express.json({ limit: PROTECTED_PI_REQUEST_BYTES }),
    async (req, res) => {
      const body = doorBody.safeParse(req.body);
      if (!body.success) {
        res.status(400).json({ error: "Invalid protected Pi request" });
        return;
      }
      res.json(await door.exchange(body.data.request, body.data.env));
    },
  ];
}

export interface ServedProtectedPiDoor {
  app: express.Express;
  /** Not set, there is no door. */
  commands: ProtectedPiCommands | undefined;
  logger: Logger;
  paseoHome: string;
  providerSettings: AgentProviderRuntimeSettingsMap | undefined;
  /** The local credential of this daemon run. */
  current: () => string | null;
}

export function serveProtectedPiDoor(served: ServedProtectedPiDoor): { close(): Promise<void> } {
  if (!served.commands) return { close: async () => undefined };
  const logger = served.logger.child({ module: "protected-pi" });
  const door = createProtectedPiDoor({
    ...served.commands,
    logger,
    directory: join(served.paseoHome, "protected-pi"),
    runtime: new PiCliRuntime({ logger, runtimeSettings: served.providerSettings?.pi }),
  });
  served.app.post(PROTECTED_PI_HTTP_PATH, createProtectedPiRoute(door, served.current));
  return door;
}
