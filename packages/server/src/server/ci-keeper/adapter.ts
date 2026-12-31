import { access, open, readFile, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { id, live, receipt, text, type Receipt } from "./codex.js";

const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const nonce = z.string().regex(/^[0-9a-f]{32}$/);
const identity = {
  seat: z.literal("ci-keeper"),
  profile: z.literal("work"),
  provider: z.literal("codex"),
  account: z.literal("work"),
};
const request = z.discriminatedUnion("op", [
  z.strictObject({
    ...identity,
    holder: uuid,
    model: z.string().min(1),
    op: z.literal("health"),
    nonce,
  }),
  z.strictObject({
    ...identity,
    holder: uuid,
    model: z.string().min(1),
    op: z.literal("status"),
    nonce,
  }),
  z.strictObject({
    ...identity,
    holder: uuid,
    model: z.string().min(1),
    op: z.literal("start"),
    nonce,
    id: uuid,
    attempt: uuid,
    lease: uuid,
    item: uuid,
    words: text,
  }),
  z.strictObject({
    ...identity,
    holder: uuid,
    model: z.string().min(1),
    op: z.literal("send"),
    nonce,
    id: uuid,
    attempt: uuid,
    item: uuid,
    words: text,
  }),
  z.strictObject({
    ...identity,
    holder: uuid,
    model: z.string().min(1),
    op: z.literal("history"),
    nonce,
    id: uuid,
    attempt: uuid,
    item: uuid,
  }),
]);
type Request = z.infer<typeof request>;

const binding = z.strictObject({
  attempt: uuid,
  lease: uuid,
  item: uuid,
  thread: id.nullable(),
  words: text,
});
const delivery = z.strictObject({ id: uuid, attempt: uuid, item: uuid, words: text });
type Delivery = z.infer<typeof delivery>;
const ledger = z.strictObject({
  holder: uuid,
  model: z.string().min(1),
  binding: binding.nullable(),
  deliveries: z.array(delivery).max(1024),
  nonces: z.array(nonce).max(4096),
});
type Ledger = z.infer<typeof ledger>;

const conversationAttempt = z.object({
  id: z.string(),
  kind: z.enum(["start", "send"]),
  prompt: z.string().optional(),
  at: z.string(),
  result: receipt.optional(),
});
const conversationJournal = z.object({ attempts: z.array(conversationAttempt) });
type ConversationAttempt = z.infer<typeof conversationAttempt>;
const timeline = z.array(
  z.union([
    z.strictObject({
      type: z.literal("user_message"),
      text: z.string(),
      clientMessageId: z.string(),
    }),
    z.strictObject({ type: z.literal("assistant_message"), text: z.string() }),
  ]),
);

/** A fresh reading of the host that serves the provider; no value is copied from the caller. */
export interface HostProbe {
  diskGb(): number | Promise<number>;
  load(): number | Promise<number>;
}

export function hostProbe(directory: string): HostProbe {
  return {
    async diskGb() {
      const { bavail, bsize } = await statfs(directory);
      return (bavail * bsize) / 1e9;
    },
    load: () => loadavg()[0] ?? 0,
  };
}

export interface AdapterOptions {
  /** Private operator directory holding conversation.json; adapter.json is written beside it. */
  directory: string;
  /** The fixed conversation UUID in the runner's settings. */
  holder: string;
  /** The fixed model the protected provider must have loaded. */
  model: string;
  /** Calls the existing Paseo protected endpoint's /runner operation with its authenticated client. */
  runner: (body: unknown) => Promise<unknown>;
  probe?: HostProbe;
  now?: () => number;
}

const MAX_REQUEST_BYTES = 65_536;
const MAX_REPLY_BYTES = 8192;
const MAX_NONCES = 4096;

class Refusal extends Error {}

function refuse(): never {
  throw new Refusal();
}

// JSON.parse accepts duplicate keys by keeping the last. The runner contract refuses them.
function parseJson(raw: string): unknown {
  let i = 0;
  const white = () => {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
  };
  const string = (): string => {
    if (raw[i] !== '"') refuse();
    const start = i++;
    while (i < raw.length) {
      const ch = raw[i]!;
      if (ch === '"') {
        i++;
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch {
          refuse();
        }
      }
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) refuse();
      i++;
    }
    refuse();
  };
  const value = (): unknown => {
    white();
    const ch = raw[i];
    if (ch === '"') return string();
    if (ch === "{") {
      i++;
      white();
      const keys = new Set<string>();
      const out: Record<string, unknown> = {};
      const put = (key: string, entry: unknown) => {
        Object.defineProperty(out, key, {
          value: entry,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      };
      if (raw[i] === "}") {
        i++;
        return out;
      }
      while (true) {
        white();
        const key = string();
        if (keys.has(key)) refuse();
        keys.add(key);
        white();
        if (raw[i] !== ":") refuse();
        i++;
        put(key, value());
        white();
        if (raw[i] === "}") {
          i++;
          return out;
        }
        if (raw[i] !== ",") refuse();
        i++;
      }
    }
    if (ch === "[") {
      i++;
      white();
      const out: unknown[] = [];
      if (raw[i] === "]") {
        i++;
        return out;
      }
      while (true) {
        out.push(value());
        white();
        if (raw[i] === "]") {
          i++;
          return out;
        }
        if (raw[i] !== ",") refuse();
        i++;
      }
    }
    if (raw.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (raw.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (raw.startsWith("null", i)) {
      i += 4;
      return null;
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(raw.slice(i));
    if (number) {
      i += number[0].length;
      const out = Number(number[0]);
      if (!Number.isFinite(out)) refuse();
      return out;
    }
    refuse();
  };
  const out = value();
  white();
  if (i !== raw.length) refuse();
  return out;
}

async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sync(path: string) {
  const fd = await open(path, "r");
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

async function save(path: string, state: Ledger) {
  const pending = path + ".new";
  await writeFile(pending, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  await sync(pending);
  await rename(pending, path);
  await sync(dirname(path));
}

async function load(path: string, holder: string, model: string): Promise<Ledger> {
  if (await exists(path + ".new")) refuse();
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") refuse();
    return { holder, model, binding: null, deliveries: [], nonces: [] };
  }
  let state: Ledger;
  try {
    state = ledger.parse(JSON.parse(raw));
  } catch {
    refuse();
  }
  if (state.holder !== holder || state.model !== model) refuse();
  const ids = new Set<string>();
  for (const row of state.deliveries) {
    if (ids.has(row.id)) refuse();
    ids.add(row.id);
    if (!state.binding || row.attempt !== state.binding.attempt || row.item !== state.binding.item)
      refuse();
  }
  if (state.deliveries.length && !state.binding) refuse();
  if (new Set(state.nonces).size !== state.nonces.length) refuse();
  return state;
}

// One adapter process per exchange; a second exchange for the same directory is refused while
// the first runs, including from another SSH invocation of the same host user.
async function locked<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  const path = join(directory, "adapter.lock");
  let acquired = false;
  for (let tries = 0; tries < 2 && !acquired; tries++) {
    try {
      const fd = await open(path, "wx", 0o600);
      await fd.writeFile(String(process.pid));
      await fd.close();
      acquired = true;
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== "EEXIST") refuse();
      let owner: number | undefined;
      try {
        owner = Number(await readFile(path, "utf8"));
      } catch {
        owner = undefined;
      }
      let alive = false;
      if (owner !== undefined && Number.isSafeInteger(owner) && owner > 0) {
        try {
          process.kill(owner, 0);
          alive = true;
        } catch (cause) {
          alive = (cause as NodeJS.ErrnoException).code === "EPERM";
        }
      } else {
        const info = await stat(path).catch(() => null);
        alive = !!info && Date.now() - info.mtimeMs < 5000;
      }
      if (alive) refuse();
      await unlink(path).catch(() => undefined);
    }
  }
  if (!acquired) refuse();
  try {
    return await fn();
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

export async function adapter(options: AdapterOptions) {
  if (!uuid.safeParse(options.holder).success || !options.model.trim()) refuse();
  if (typeof options.runner !== "function") refuse();
  if (!options.directory) refuse();
  const probe = options.probe ?? hostProbe(options.directory);
  const now = options.now ?? Date.now;
  const ledgerPath = join(options.directory, "adapter.json");
  const journalPath = join(options.directory, "conversation.json");
  let queue: Promise<unknown> = Promise.resolve();

  const readJournal = async (): Promise<ConversationAttempt[]> => {
    try {
      return conversationJournal.parse(JSON.parse(await readFile(journalPath, "utf8"))).attempts;
    } catch {
      refuse();
    }
  };
  const startOf = (attempts: ConversationAttempt[]) => {
    const first = attempts[0];
    if (!first) return undefined;
    if (first.kind !== "start") refuse();
    return first;
  };
  const checkLive = (actual: ReturnType<typeof live.parse>, expected: string | null) => {
    if (
      actual.provider !== "codex" ||
      actual.profile !== "work" ||
      actual.model !== options.model ||
      actual.capacity !== 1 ||
      actual.holder !== expected
    )
      refuse();
    return actual;
  };
  const checkReceipt = (value: unknown, key: string, thread?: string) => {
    const result = receipt.parse(value);
    if (result.id !== key) refuse();
    if (thread !== undefined && result.holder !== thread) refuse();
    return result;
  };
  const runHealth = async () => live.parse(await options.runner({ op: "health" }));
  const runStart = async (key: string) =>
    checkReceipt(await options.runner({ op: "start", id: key }), key);
  const runSend = async (key: string, holder: string, words: string) =>
    checkReceipt(await options.runner({ op: "send", id: key, holder, text: words }), key, holder);
  const runHistory = async () => {
    try {
      return timeline.parse(await options.runner({ op: "history" }));
    } catch {
      refuse();
    }
  };
  const confirmed = (result: Receipt) =>
    result.state === "done" || result.state === "failed" || result.state === "running";

  const initialId = (attempt: string) => attempt + "-start";

  // Read the one protected conversation, then deliver the admitted words exactly once.
  async function reconcileBinding(
    state: Ledger,
  ): Promise<{ live: ReturnType<typeof live.parse>; initial: Receipt }> {
    const bound = state.binding;
    if (!bound) refuse();
    const attempts = await readJournal();
    const start = startOf(attempts);
    if (start && start.id !== bound.attempt) refuse();
    if (!start && bound.thread !== null) refuse();
    if (start?.result && bound.thread !== null && start.result.holder !== bound.thread) refuse();

    const started = await runStart(bound.attempt);
    if (started.state !== "done" || started.answer !== undefined) refuse();
    if (bound.thread !== null && started.holder !== bound.thread) refuse();
    if (bound.thread === null) {
      if (!id.safeParse(started.holder).success) refuse();
      bound.thread = started.holder;
      await save(ledgerPath, state);
    }
    if (started.holder !== bound.thread) refuse();

    const actual = checkLive(await runHealth(), bound.thread);
    const initial = await runSend(initialId(bound.attempt), bound.thread, bound.words);
    if (!confirmed(initial)) refuse();
    return { live: actual, initial };
  }

  async function ensureDelivery(state: Ledger, row: Delivery): Promise<Receipt> {
    const bound = state.binding;
    if (!bound || !bound.thread) refuse();
    if (row.attempt !== bound.attempt || row.item !== bound.item) refuse();
    const result = await runSend(row.id, bound.thread, row.words);
    if (!confirmed(result)) refuse();
    return result;
  }

  async function reply(
    message: Request,
    state: Ledger,
    active: boolean,
    running: boolean,
    receiptId?: string,
  ): Promise<string> {
    const disk = await Promise.resolve(probe.diskGb());
    const hostLoad = await Promise.resolve(probe.load());
    const at = Math.floor(now() / 1000);
    if (
      !Number.isFinite(disk) ||
      disk < 0 ||
      !Number.isFinite(hostLoad) ||
      hostLoad < 0 ||
      !Number.isFinite(at) ||
      at < 0
    )
      refuse();
    const bound = state.binding;
    if (active && !bound) refuse();
    let status = "absent";
    if (active) status = running ? "running" : "idle";
    const body: Record<string, unknown> = {
      seat: "ci-keeper",
      holder: options.holder,
      profile: "work",
      provider: "codex",
      account: "work",
      model: options.model,
      op: message.op,
      nonce: message.nonce,
      at,
      disk,
      load: hostLoad,
      status,
      attempt: active ? bound!.attempt : null,
      lease: active ? bound!.lease : null,
      item: active ? bound!.item : null,
    };
    if (message.op === "start" || message.op === "send" || message.op === "history") {
      if (!receiptId) refuse();
      body.receipt = receiptId;
    }
    const answer = JSON.stringify(body);
    if (Buffer.byteLength(answer) > MAX_REPLY_BYTES) refuse();
    return answer;
  }

  async function absentReply(message: Request, state: Ledger): Promise<string> {
    if ((await readJournal()).length !== 0) refuse();
    checkLive(await runHealth(), null);
    return reply(message, state, false, false);
  }

  async function handleRead(checked: Extract<Request, { op: "health" | "status" }>, state: Ledger) {
    if (!state.binding) return absentReply(checked, state);
    const current = await reconcileBinding(state);
    return reply(checked, state, true, current.live.busy || current.initial.state === "running");
  }

  async function handleStart(checked: Extract<Request, { op: "start" }>, state: Ledger) {
    if (state.binding) {
      const bound = state.binding;
      if (
        bound.attempt !== checked.attempt ||
        bound.lease !== checked.lease ||
        bound.item !== checked.item ||
        bound.words !== checked.words
      )
        refuse();
      const current = await reconcileBinding(state);
      return reply(
        checked,
        state,
        true,
        current.live.busy || current.initial.state === "running",
        checked.id,
      );
    }
    if ((await readJournal()).length !== 0) refuse();
    const actual = checkLive(await runHealth(), null);
    if (actual.busy) refuse();
    state.binding = {
      attempt: checked.attempt,
      lease: checked.lease,
      item: checked.item,
      thread: null,
      words: checked.words,
    };
    await save(ledgerPath, state);
    const current = await reconcileBinding(state);
    return reply(
      checked,
      state,
      true,
      current.live.busy || current.initial.state === "running",
      checked.id,
    );
  }

  async function handleSend(checked: Extract<Request, { op: "send" }>, state: Ledger) {
    const bound = state.binding;
    if (!bound) refuse();
    if (checked.attempt !== bound.attempt || checked.item !== bound.item) refuse();
    const existing = state.deliveries.find((row) => row.id === checked.id);
    if (existing) {
      if (existing.words !== checked.words) refuse();
      await reconcileBinding(state);
      const result = await ensureDelivery(state, existing);
      return reply(checked, state, true, result.state === "running", checked.id);
    }
    if (state.deliveries.length >= 1022) refuse();
    const current = await reconcileBinding(state);
    if (current.live.busy || current.live.capacity !== 1) refuse();
    if (current.initial.state === "running") refuse();
    const last = state.deliveries.at(-1);
    if (last) {
      const previous = await ensureDelivery(state, last);
      if (previous.state === "running") refuse();
    }
    const row: Delivery = {
      id: checked.id,
      attempt: checked.attempt,
      item: checked.item,
      words: checked.words,
    };
    state.deliveries.push(row);
    await save(ledgerPath, state);
    const result = await ensureDelivery(state, row);
    return reply(checked, state, true, result.state === "running", checked.id);
  }

  async function handleHistory(checked: Extract<Request, { op: "history" }>, state: Ledger) {
    const bound = state.binding;
    if (!bound) refuse();
    if (checked.attempt !== bound.attempt || checked.item !== bound.item) refuse();
    if (checked.id === bound.attempt) {
      const current = await reconcileBinding(state);
      const messages = await runHistory();
      if (
        !messages.some(
          (entry) =>
            entry.type === "user_message" &&
            entry.clientMessageId === initialId(bound.attempt) &&
            entry.text === bound.words,
        )
      )
        refuse();
      return reply(
        checked,
        state,
        true,
        current.live.busy || current.initial.state === "running",
        checked.id,
      );
    }
    const row = state.deliveries.find((entry) => entry.id === checked.id);
    if (!row) refuse();
    await reconcileBinding(state);
    const result = await ensureDelivery(state, row);
    const messages = await runHistory();
    if (
      !messages.some(
        (entry) =>
          entry.type === "user_message" &&
          entry.clientMessageId === row.id &&
          entry.text === row.words,
      )
    )
      refuse();
    return reply(checked, state, true, result.state === "running", checked.id);
  }

  async function handle(input: string | Uint8Array): Promise<string> {
    let raw: string;
    if (typeof input === "string") raw = input;
    else {
      if (input.byteLength > MAX_REQUEST_BYTES) refuse();
      try {
        raw = new TextDecoder("utf-8", { fatal: true }).decode(input);
      } catch {
        refuse();
      }
    }
    if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) refuse();
    let checked: Request;
    try {
      checked = request.parse(parseJson(raw));
    } catch {
      refuse();
    }
    if (checked.holder !== options.holder || checked.model !== options.model) refuse();
    if (
      checked.op === "start" &&
      (checked.id !== checked.attempt || checked.lease !== checked.attempt)
    )
      refuse();
    if (checked.op === "send" && checked.id === checked.attempt) refuse();

    return locked(options.directory, async () => {
      const state = await load(ledgerPath, options.holder, options.model);
      if (state.nonces.includes(checked.nonce)) refuse();
      state.nonces.push(checked.nonce);
      if (state.nonces.length > MAX_NONCES)
        state.nonces.splice(0, state.nonces.length - MAX_NONCES);
      await save(ledgerPath, state);

      switch (checked.op) {
        case "health":
        case "status":
          return handleRead(checked, state);
        case "start":
          return handleStart(checked, state);
        case "send":
          return handleSend(checked, state);
        case "history":
          return handleHistory(checked, state);
      }
    });
  }

  return {
    async exchange(input: string | Uint8Array): Promise<string> {
      const next = queue.then(
        () => handle(input),
        () => handle(input),
      );
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      try {
        return await next;
      } catch {
        throw new Error("Unavailable");
      }
    },
  };
}
