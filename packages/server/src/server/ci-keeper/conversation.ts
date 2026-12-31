import { createHash, timingSafeEqual } from "node:crypto";
import { open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  FetchAgentTimelineRequestMessageSchema,
  FetchAgentTimelineResponseMessageSchema,
  SendAgentMessageRequestSchema,
  SendAgentMessageResponseMessageSchema,
} from "@getpaseo/protocol/messages";
import {
  ciTools,
  id,
  live,
  receipt,
  text,
  type Broker,
  workCodex,
  type ProtectedTransport,
} from "./codex.js";

export const requestBytes = 65_536;
export const runnerWords = z
  .string()
  .refine((words) => words.trim().length > 0 && Buffer.from(words).toString() === words);

const agentId = "ci-keeper";
const attempt = z.strictObject({
  id,
  kind: z.enum(["start", "send"]),
  prompt: runnerWords.optional(),
  at: z.iso.datetime(),
  result: receipt.optional(),
});
const journal = z.strictObject({ attempts: z.array(attempt) });
type Attempt = z.infer<typeof attempt>;
export const runnerSend = z
  .strictObject({ op: z.literal("send"), id, holder: id, text: runnerWords })
  .refine((body) => Buffer.byteLength(JSON.stringify(body)) <= requestBytes);
const runner = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("health") }),
  z.strictObject({ op: z.literal("history") }),
  z.strictObject({ op: z.literal("status"), id }),
  z.strictObject({ op: z.literal("start"), id }),
  runnerSend,
]);
const chat = z.discriminatedUnion("type", [
  FetchAgentTimelineRequestMessageSchema.pick({ type: true })
    .extend({ agentId: z.literal(agentId), requestId: id })
    .strict(),
  SendAgentMessageRequestSchema.pick({ type: true })
    .extend({ agentId: z.literal(agentId), requestId: id, messageId: id, text })
    .strict(),
]);

interface Operator {
  directory: string;
  model: string;
  transport: ProtectedTransport;
  broker: Broker;
  // Read the protected grant on every request, including before releasing replies.
  grant(role: "device" | "runner"): Buffer | undefined;
}

async function sync(path: string) {
  const fd = await open(path, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

// The operator holds an exclusive process lock on this directory for the lifetime of the port.
export async function conversation(operator: Operator) {
  const codex = workCodex(operator.transport, operator.model);
  const path = join(operator.directory, "conversation.json");
  const state = journal.parse(JSON.parse(await readFile(path, "utf8")));
  const seen = new Set<string>();
  for (const [index, row] of state.attempts.entries()) {
    if (
      seen.has(row.id) ||
      (index === 0) !== (row.kind === "start") ||
      (index === 0) === !!row.prompt ||
      (row.result && row.result.id !== row.id) ||
      (index > 0 && row.result && row.result.holder !== state.attempts[0].result?.holder) ||
      (index < state.attempts.length - 1 && (!row.result || row.result.state === "running"))
    ) {
      throw new Error("Invalid protected history");
    }
    seen.add(row.id);
  }
  let busy = false;
  let broken = false;
  const save = async () => {
    broken = true;
    const pending = path + ".new";
    await writeFile(pending, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await sync(pending);
    await rename(pending, path);
    await sync(operator.directory);
    broken = false;
  };
  const holder = () => state.attempts[0]?.result?.holder;
  const authorized = (credential: string, role: "device" | "runner") => {
    const digest = operator.grant(role);
    return (
      !!digest &&
      digest.length === 32 &&
      timingSafeEqual(digest, createHash("sha256").update(credential).digest())
    );
  };
  async function health() {
    const current = live.parse(await codex.health());
    if (current.model !== operator.model || current.holder !== (holder() ?? null))
      throw new Error();
    return current;
  }
  async function reconcile(entry: Attempt, response: unknown) {
    const result = receipt.parse(response);
    if (
      result.id !== entry.id ||
      (holder() && result.holder !== holder()) ||
      (entry.kind === "start" && (result.state !== "done" || result.answer !== undefined)) ||
      (entry.kind === "send" && (result.state === "done") !== !!result.answer)
    )
      throw new Error();
    const current = live.parse(await codex.health());
    if (current.model !== operator.model || current.holder !== result.holder) throw new Error();
    entry.result = result;
    await save();
    return result;
  }
  async function status(entry: Attempt) {
    if (entry.result && entry.result.state !== "running") {
      await health();
      return entry.result;
    }
    return reconcile(entry, await codex.status(entry.id));
  }
  async function dispatch(kind: "start" | "send", key: string, prompt?: string) {
    const existing = state.attempts.find((row) => row.id === key);
    if (existing) {
      if (existing.kind !== kind || existing.prompt !== prompt) throw new Error();
      return status(existing);
    }
    const current = await health();
    if (
      state.attempts.length >= 1024 ||
      current.busy ||
      state.attempts.some((row) => !row.result || row.result.state === "running") ||
      (kind === "start" ? state.attempts.length !== 0 : !holder())
    )
      throw new Error();
    const entry = { kind, id: key, prompt, at: new Date().toISOString() };
    state.attempts.push(entry);
    await save();
    if (kind === "start") return reconcile(entry, await codex.start(key));
    let active = true;
    try {
      const tools = ciTools(operator.broker, () => active);
      return await reconcile(entry, await codex.send(holder()!, key, prompt!, tools));
    } finally {
      active = false;
    }
  }
  async function history() {
    const last = state.attempts.at(-1);
    if (last && (!last.result || last.result.state === "running")) await status(last);
    await health();
    if (!holder()) throw new Error();
    return state.attempts.flatMap((entry) => {
      if (!entry.prompt) return [];
      const user = { type: "user_message", text: entry.prompt, clientMessageId: entry.id };
      const answer = entry.result?.state === "failed" ? "Turn failed" : entry.result?.answer;
      const items = answer ? [user, { type: "assistant_message", text: answer }] : [user];
      return items.map((item) => ({ item, timestamp: entry.at }));
    });
  }
  async function run(request: z.infer<typeof runner>) {
    switch (request.op) {
      case "health":
        return health();
      case "history":
        return (await history()).map((record) => record.item);
      case "status": {
        const entry = state.attempts.find((row) => row.id === request.id);
        if (!entry) throw new Error();
        return status(entry);
      }
      case "start":
        return dispatch("start", request.id);
      case "send":
        if (request.holder !== holder()) throw new Error();
        return dispatch("send", request.id, request.text);
    }
  }
  async function view(request: z.infer<typeof chat>) {
    const base = { agentId, requestId: request.requestId };
    if (request.type === "send_agent_message_request") {
      const result = await dispatch("send", request.messageId, request.text);
      return SendAgentMessageResponseMessageSchema.parse({
        type: "send_agent_message_response",
        payload: {
          ...base,
          accepted: result.state !== "failed",
          error: result.state === "failed" ? "Turn failed" : null,
        },
      });
    }
    const messages = await history();
    const epoch = holder()!;
    const maxSeq = messages.length;
    const entries = messages.map(({ item, timestamp }, index) => ({
      provider: "codex",
      item,
      timestamp,
      seqStart: index + 1,
      seqEnd: index + 1,
      sourceSeqRanges: [{ startSeq: index + 1, endSeq: index + 1 }],
      collapsed: [],
    }));
    return FetchAgentTimelineResponseMessageSchema.parse({
      type: "fetch_agent_timeline_response",
      payload: {
        ...base,
        agent: null,
        direction: "tail",
        projection: "projected",
        epoch,
        reset: false,
        staleCursor: false,
        gap: false,
        window: { minSeq: maxSeq ? 1 : 0, maxSeq, nextSeq: maxSeq + 1 },
        startCursor: maxSeq ? { epoch, seq: 1 } : null,
        endCursor: maxSeq ? { epoch, seq: maxSeq } : null,
        hasOlder: false,
        hasNewer: false,
        entries,
        error: null,
      },
    });
  }
  return async (role: "device" | "runner", credential: string, input: unknown) => {
    if (busy || broken || (role !== "device" && role !== "runner") || !authorized(credential, role))
      throw new Error("Unavailable");
    busy = true;
    try {
      const answer =
        role === "device" ? await view(chat.parse(input)) : await run(runner.parse(input));
      if (!authorized(credential, role)) throw new Error();
      return answer;
    } catch {
      throw new Error("Unavailable");
    } finally {
      busy = false;
    }
  };
}
