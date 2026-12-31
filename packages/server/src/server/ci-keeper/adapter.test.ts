import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  FetchAgentTimelineResponseMessageSchema,
  SendAgentMessageResponseMessageSchema,
} from "@getpaseo/protocol/messages";
import { adapter } from "./adapter.js";
import { endpoint } from "./endpoint.js";
import type { ProtectedTransport, Receipt } from "./codex.js";

const runnerBearer = "Bearer " + "a".repeat(64);
const fixedModel = "fixed-model";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function fixture(t: { onTestFinished(cb: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "keeper-adapter-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "conversation.json"), '{"attempts":[]}', { mode: 0o600 });
  const holder = randomUUID();
  const state = {
    offline: false,
    loseStart: false,
    loseSend: false,
    refuseSend: false,
    busy: false,
    missingStatus: false,
    model: fixedModel,
    thread: "",
    starts: 0,
    turns: [] as { id: string; text: string }[],
    receipts: new Map<string, Receipt>(),
  };
  const record = (id: string, answer?: string) => {
    const result = { id, holder: state.thread, state: "done" as const, answer };
    state.receipts.set(id, result);
    if (state.loseStart || state.loseSend) throw new Error("private provider diagnostic");
    return result;
  };
  const transport: ProtectedTransport = {
    async health() {
      if (state.offline) throw new Error("private provider diagnostic");
      return {
        provider: "codex",
        profile: "work",
        model: state.model,
        capacity: 1,
        busy: state.busy,
        holder: state.thread || null,
      };
    },
    async start(id, params) {
      if (state.offline) throw new Error("private provider diagnostic");
      assert.equal(params.sandbox, "read-only");
      assert.equal(params.approvalPolicy, "never");
      assert.deepEqual(
        params.dynamicTools.map((tool) => tool.name),
        ["keeper", "read", "action"],
      );
      state.starts++;
      state.thread = "thread-fixed";
      return record(id);
    },
    async turn(id, params) {
      if (state.offline) throw new Error("private provider diagnostic");
      if (state.refuseSend) throw new Error("private provider refusal");
      assert.equal(params.threadId, state.thread);
      const words = params.input[0]!.text;
      state.turns.push({ id, text: words });
      if (words === "Still working") {
        state.busy = true;
        const result = { id, holder: state.thread, state: "running" as const };
        state.receipts.set(id, result);
        return result;
      }
      return record(id, words.length > 8000 ? "Received" : "answer to " + words);
    },
    async status(id) {
      if (state.offline) throw new Error("private provider diagnostic");
      if (state.missingStatus) return undefined;
      return state.receipts.get(id);
    },
  };
  const broker = {
    async keeper() {
      return "items";
    },
    async read() {
      return "targets";
    },
    async action() {
      return "accepted";
    },
  };
  const make = async (overrides: Partial<Parameters<typeof adapter>[0]> = {}) => {
    const port = await endpoint(
      { directory, model: fixedModel, transport, broker },
      createHash("sha256").update(runnerBearer.slice(7)).digest(),
    );
    const instance = await adapter({
      directory,
      holder,
      model: fixedModel,
      runner: (body) => port.request("/runner", runnerBearer, body),
      probe: { diskGb: () => 50, load: () => 1 },
      ...overrides,
    });
    return { port, instance };
  };
  let current = await make();
  const restart = async (overrides: Partial<Parameters<typeof adapter>[0]> = {}) => {
    state.loseStart = false;
    state.loseSend = false;
    current = await make(overrides);
    return current;
  };
  const pair = async () => {
    const invite = "Bearer " + current.port.invite();
    const result = (await current.port.request("/pair", invite, null)) as { session: string };
    return "Bearer " + result.session;
  };
  const request = (op: string, body: Record<string, unknown> = {}) => ({
    seat: "ci-keeper",
    holder,
    profile: "work",
    provider: "codex",
    account: "work",
    model: fixedModel,
    op,
    nonce: randomBytes(16).toString("hex"),
    ...body,
  });
  const client = (instance = current.instance) => {
    const call = async (op: string, body: Record<string, unknown> = {}) => {
      const sent = request(op, body);
      const raw = await instance.exchange(Buffer.from(JSON.stringify(sent), "utf8"));
      assert.ok(Buffer.byteLength(raw) < 8192);
      const reply = JSON.parse(raw) as Record<string, unknown>;
      const fields = [
        "seat",
        "holder",
        "profile",
        "provider",
        "account",
        "model",
        "op",
        "nonce",
        "at",
        "disk",
        "load",
        "status",
        "attempt",
        "lease",
        "item",
      ];
      if (["start", "send", "history"].includes(op)) fields.push("receipt");
      assert.deepEqual(Object.keys(reply).sort(), fields.sort());
      for (const key of [
        "seat",
        "holder",
        "profile",
        "provider",
        "account",
        "model",
        "op",
        "nonce",
      ])
        assert.equal(reply[key], sent[key as keyof typeof sent]);
      for (const key of ["disk", "load", "at"]) {
        assert.equal(typeof reply[key], "number");
        assert.ok(Number.isFinite(reply[key]) && (reply[key] as number) >= 0);
      }
      assert.ok(Math.abs(Date.now() / 1000 - (reply.at as number)) <= 30);
      assert.ok((reply.disk as number) >= 10);
      assert.ok((reply.load as number) <= 4);
      if (reply.status === "absent") {
        assert.equal(reply.attempt, null);
        assert.equal(reply.lease, null);
        assert.equal(reply.item, null);
      } else {
        assert.ok(reply.status === "idle" || reply.status === "running");
        for (const key of ["attempt", "lease", "item"]) assert.match(reply[key] as string, uuid);
      }
      if (["start", "send", "history"].includes(op)) {
        assert.equal(reply.receipt, body.id);
        assert.equal(reply.attempt, body.attempt);
        assert.equal(reply.lease, body.attempt);
        assert.equal(reply.item, body.item);
      }
      return reply;
    };
    return {
      call,
      health: () => call("health"),
      status: () => call("status"),
      start: (body: Record<string, unknown>) => call("start", body),
      send: (body: Record<string, unknown>) => call("send", body),
      history: (body: Record<string, unknown>) => call("history", body),
    };
  };
  return {
    directory,
    holder,
    state,
    request,
    client,
    pair,
    restart,
    get port() {
      return current.port;
    },
    get instance() {
      return current.instance;
    },
  };
}

test("bind exact words including surrounding spaces", async (t) => {
  const f = await fixture(t);
  const run = f.client();
  const attempt = randomUUID();
  const item = randomUUID();
  const start = { id: attempt, attempt, lease: attempt, item, words: "Start" };
  await run.start({ ...start, words: " Start " });
  await assert.rejects(run.start(start));
  const send = { id: randomUUID(), attempt, item, words: "  Next  " };
  await run.send(send);
  await f.restart();
  await assert.rejects(f.client().send({ ...send, words: "Next" }));
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    [" Start ", "  Next  "],
  );
});

test("old receipts report the current running turn", async (t) => {
  const f = await fixture(t);
  const run = f.client();
  const attempt = randomUUID();
  const item = randomUUID();
  const start = { id: attempt, attempt, lease: attempt, item, words: "Start" };
  await run.start(start);
  const send = { id: randomUUID(), attempt, item, words: "Next" };
  await run.send(send);
  await run.send({ ...send, id: randomUUID(), words: "Still working" });
  assert.equal((await run.status()).status, "running");
  assert.equal((await run.history({ id: send.id, attempt, item })).status, "running");
  assert.equal((await run.send(send)).status, "running");
  assert.equal((await run.start(start)).status, "running");
  assert.equal(f.state.turns.length, 3);
});

test("deliver the full runner message including its envelope across restart", async (t) => {
  const f = await fixture(t);
  const run = f.client();
  const attempt = randomUUID();
  const item = randomUUID();
  await run.start({ id: attempt, attempt, lease: attempt, item, words: "Start" });
  const words = "Heading\n" + "x".repeat(8001) + "\n" + "Instructions".padEnd(545, ".");
  const send = { id: randomUUID(), attempt, item, words };
  await run.send(send);
  await f.restart();
  assert.equal((await f.client().history({ id: send.id, attempt, item })).receipt, send.id);
  await f.client().send(send);
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    ["Start", words],
  );
});

test("one protected conversation round trip, restart binding and single device chat", async (t) => {
  const f = await fixture(t);
  const run = f.client();
  const absent = await run.health();
  assert.equal(absent.status, "absent");
  assert.equal(absent.holder, f.holder);
  assert.equal(absent.profile, "work");
  assert.equal(absent.provider, "codex");
  assert.equal(absent.account, "work");
  assert.equal(absent.model, fixedModel);
  assert.equal(absent.disk, 50);
  assert.equal(absent.load, 1);
  assert.equal((await run.status()).status, "absent");

  const attempt = randomUUID();
  const item = randomUUID();
  const words = "You are the keeper.\n\nCheck main";
  const start = { id: attempt, attempt, lease: attempt, item, words };
  const started = await run.start(start);
  assert.equal(started.status, "idle");
  assert.equal(started.attempt, attempt);
  assert.equal(started.lease, attempt);
  assert.equal(started.item, item);
  assert.equal(started.receipt, attempt);
  assert.equal(started.holder, f.holder);
  assert.equal(f.state.starts, 1);
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    [words],
  );

  assert.equal((await run.status()).status, "idle");
  assert.equal((await run.health()).attempt, attempt);

  const delivery = randomUUID();
  const next = "Next item";
  const sent = await run.send({ id: delivery, attempt, item, words: next });
  assert.equal(sent.status, "idle");
  assert.equal(sent.receipt, delivery);
  assert.equal(sent.attempt, attempt);
  assert.equal(sent.lease, attempt);
  assert.equal(sent.item, item);
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    [words, next],
  );
  assert.equal(f.state.starts, 1);

  assert.equal((await run.history({ id: delivery, attempt, item })).receipt, delivery);
  assert.equal((await run.history({ id: attempt, attempt, item })).receipt, attempt);

  const device = await f.pair();
  const chat = (body: unknown) => f.port.request("/chat", device, body);
  const timeline = FetchAgentTimelineResponseMessageSchema.parse(
    await chat({
      type: "fetch_agent_timeline_request",
      agentId: "ci-keeper",
      requestId: "view",
    }),
  );
  assert.equal(timeline.payload.epoch, "thread-fixed");
  assert.deepEqual(
    timeline.payload.entries.map((entry) => entry.item.type),
    ["user_message", "assistant_message", "user_message", "assistant_message"],
  );
  assert.match(JSON.stringify(timeline), /Check main/);
  assert.match(JSON.stringify(timeline), /Next item/);
  const sendMessage = SendAgentMessageResponseMessageSchema.parse(
    await chat({
      type: "send_agent_message_request",
      requestId: "device-send",
      agentId: "ci-keeper",
      messageId: "device-message",
      text: "From the device",
    }),
  );
  assert.equal(sendMessage.payload.accepted, true);

  const restarted = await f.restart();
  const again = f.client(restarted.instance);
  const active = await again.health();
  assert.equal(active.status, "idle");
  assert.equal(active.holder, f.holder);
  assert.equal(active.attempt, attempt);
  assert.equal(active.lease, attempt);
  assert.equal(active.item, item);
  assert.equal((await again.status()).attempt, attempt);
  assert.equal((await again.history({ id: delivery, attempt, item })).receipt, delivery);
  assert.equal(f.state.starts, 1);
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    [words, next, "From the device"],
  );

  f.state.model = "other-model";
  await assert.rejects(again.health(), /Unavailable/);
  await assert.rejects(again.status(), /Unavailable/);
  f.state.model = fixedModel;
  f.state.thread = "thread-other";
  await assert.rejects(again.health(), /Unavailable/);
  await assert.rejects(again.status(), /Unavailable/);
  f.state.thread = "thread-fixed";

  const ledger = readFileSync(join(f.directory, "adapter.json"), "utf8");
  assert.ok(!ledger.includes("private provider diagnostic"));
  assert.ok(!ledger.includes(runnerBearer.slice(7)));
  assert.ok(!ledger.includes(device.slice(7)));

  // Mismatched profile, identity, changed inputs and missing evidence.
  const exchange = (body: unknown) =>
    restarted.instance.exchange(Buffer.from(JSON.stringify(body), "utf8"));
  const valid = f.request("health");
  for (const [field, value] of [
    ["holder", randomUUID()],
    ["profile", "personal"],
    ["provider", "other"],
    ["account", "personal"],
    ["model", "other-model"],
    ["seat", "ops"],
  ] as const) {
    await assert.rejects(exchange({ ...valid, [field]: value }), /Unavailable/);
  }
  await assert.rejects(exchange({ ...valid, extra: true }), /Unavailable/);
  await assert.rejects(exchange({ ...valid, op: "list" }), /Unavailable/);
  await assert.rejects(
    exchange({ ...f.request("start", start), words: "Changed words" }),
    /Unavailable/,
  );
  await assert.rejects(
    exchange({ ...f.request("start", start), item: randomUUID() }),
    /Unavailable/,
  );
  const secondId = randomUUID();
  const second = f.request("start", {
    id: secondId,
    attempt: secondId,
    lease: secondId,
    item,
    words: "Second start",
  });
  await assert.rejects(exchange(second), /Unavailable/);
  await assert.rejects(
    exchange({ ...f.request("send", { id: delivery, attempt, item, words: "Changed" }) }),
    /Unavailable/,
  );
  await assert.rejects(
    exchange({ ...f.request("send", { id: delivery, attempt: randomUUID(), item, words: next }) }),
    /Unavailable/,
  );
  await assert.rejects(
    exchange({ ...f.request("history", { id: randomUUID(), attempt, item }) }),
    /Unavailable/,
  );
  await assert.rejects(
    exchange({ ...f.request("history", { id: delivery, attempt, item: randomUUID() }) }),
    /Unavailable/,
  );
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.turns.length, 3);

  // Replayed nonce, duplicate JSON keys, invalid UTF-8 and configured holder change.
  const raw = JSON.stringify(f.request("health"));
  await restarted.instance.exchange(Buffer.from(raw, "utf8"));
  await assert.rejects(restarted.instance.exchange(Buffer.from(raw, "utf8")), /Unavailable/);
  await assert.rejects(
    restarted.instance.exchange(
      Buffer.from(raw.replace('"nonce":"', '"nonce":"0","nonce":"'), "utf8"),
    ),
    /Unavailable/,
  );
  await assert.rejects(restarted.instance.exchange(Buffer.from([0xff])), /Unavailable/);
  const changed = randomUUID();
  const changedRestart = await f.restart({ holder: changed });
  await assert.rejects(
    changedRestart.instance.exchange(
      Buffer.from(JSON.stringify({ ...f.request("health"), holder: changed }), "utf8"),
    ),
    /Unavailable/,
  );
});

test("lost start and lost send reconcile once after restart without replay", async (t) => {
  const f = await fixture(t);
  const attempt = randomUUID();
  const item = randomUUID();
  const words = "Initial words";
  const start = { id: attempt, attempt, lease: attempt, item, words };
  f.state.loseStart = true;
  await assert.rejects(f.client().start(start), /Unavailable/);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.turns.length, 0);
  const restarted = await f.restart();
  const run = f.client(restarted.instance);
  const active = await run.status();
  assert.equal(active.status, "idle");
  assert.equal(active.attempt, attempt);
  assert.equal(active.lease, attempt);
  assert.equal(active.item, item);
  assert.equal(f.state.starts, 1);
  assert.deepEqual(
    f.state.turns.map((turn) => turn.text),
    [words],
  );
  assert.equal((await run.start(start)).receipt, attempt);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.turns.length, 1);

  const delivery = randomUUID();
  f.state.loseSend = true;
  await assert.rejects(
    run.send({ id: delivery, attempt, item, words: "Lost reply" }),
    /Unavailable/,
  );
  assert.equal(f.state.turns.length, 2);
  const afterSend = await f.restart();
  const next = f.client(afterSend.instance);
  const history = await next.history({ id: delivery, attempt, item });
  assert.equal(history.receipt, delivery);
  assert.equal(f.state.turns.length, 2);
  const repeated = await next.send({ id: delivery, attempt, item, words: "Lost reply" });
  assert.equal(repeated.receipt, delivery);
  assert.equal(f.state.turns.length, 2);
  assert.equal(f.state.starts, 1);

  const device = await f.pair();
  const timeline = FetchAgentTimelineResponseMessageSchema.parse(
    await f.port.request("/chat", device, {
      type: "fetch_agent_timeline_request",
      agentId: "ci-keeper",
      requestId: "view",
    }),
  );
  assert.equal(timeline.payload.epoch, "thread-fixed");
  const texts = timeline.payload.entries
    .filter((entry) => entry.item.type === "user_message")
    .map((entry) => (entry.item as { text: string }).text);
  assert.deepEqual(texts, [words, "Lost reply"]);
});

test("refused send, unavailable host and stale capacity never duplicate or start twice", async (t) => {
  const f = await fixture(t);
  const attempt = randomUUID();
  const item = randomUUID();
  const words = "Initial";
  const start = { id: attempt, attempt, lease: attempt, item, words };
  const run = f.client();
  await run.start(start);

  f.state.refuseSend = true;
  const refused = randomUUID();
  await assert.rejects(run.send({ id: refused, attempt, item, words: "Refused" }), /Unavailable/);
  await assert.rejects(run.send({ id: refused, attempt, item, words: "Refused" }), /Unavailable/);
  await assert.rejects(run.history({ id: refused, attempt, item }), /Unavailable/);
  assert.equal(f.state.turns.length, 1);
  assert.equal(f.state.starts, 1);
  f.state.refuseSend = false;
  await assert.rejects(
    run.send({ id: randomUUID(), attempt, item, words: "After refusal" }),
    /Unavailable/,
  );
  assert.equal(f.state.turns.length, 1);

  const g = await fixture(t);
  const otherAttempt = randomUUID();
  const otherItem = randomUUID();
  const otherWords = "Another";
  const otherStart = {
    id: otherAttempt,
    attempt: otherAttempt,
    lease: otherAttempt,
    item: otherItem,
    words: otherWords,
  };
  g.state.offline = true;
  await assert.rejects(g.client().health(), /Unavailable/);
  await assert.rejects(g.client().status(), /Unavailable/);
  await assert.rejects(g.client().start(otherStart), /Unavailable/);
  assert.equal(g.state.starts, 0);
  assert.equal(g.state.turns.length, 0);
  g.state.offline = false;
  const started = await g.client().start(otherStart);
  assert.equal(started.receipt, otherAttempt);
  assert.equal(g.state.starts, 1);
  assert.equal(g.state.turns.length, 1);

  g.state.busy = true;
  const held = randomUUID();
  await assert.rejects(
    g.client().send({ id: held, attempt: otherAttempt, item: otherItem, words: "Busy" }),
    /Unavailable/,
  );
  assert.equal(g.state.turns.length, 1);
  g.state.busy = false;
  const sent = await g.client().send({
    id: held,
    attempt: otherAttempt,
    item: otherItem,
    words: "Busy",
  });
  assert.equal(sent.receipt, held);
  assert.equal(g.state.turns.length, 2);
  assert.equal(
    (await g.client().send({ id: held, attempt: otherAttempt, item: otherItem, words: "Busy" }))
      .receipt,
    held,
  );
  assert.equal(g.state.turns.length, 2);
});

test("a busy host refuses the first start and an unavailable provider drops no evidence", async (t) => {
  const f = await fixture(t);
  const attempt = randomUUID();
  const item = randomUUID();
  const start = { id: attempt, attempt, lease: attempt, item, words: "Start" };
  f.state.busy = true;
  await assert.rejects(f.client().start(start), /Unavailable/);
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.turns.length, 0);
  assert.equal((await f.client().status()).status, "absent");
  f.state.busy = false;
  await f.client().start(start);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.turns.length, 1);

  const delivery = randomUUID();
  f.state.loseSend = true;
  await assert.rejects(
    f.client().send({ id: delivery, attempt, item, words: "Pending" }),
    /Unavailable/,
  );
  f.state.missingStatus = true;
  const restarted = await f.restart();
  const run = f.client(restarted.instance);
  await assert.rejects(run.history({ id: delivery, attempt, item }), /Unavailable/);
  await assert.rejects(run.send({ id: delivery, attempt, item, words: "Pending" }), /Unavailable/);
  assert.equal(f.state.turns.length, 2);
  f.state.missingStatus = false;
  assert.equal((await run.history({ id: delivery, attempt, item })).receipt, delivery);
  assert.equal(f.state.turns.length, 2);
});
