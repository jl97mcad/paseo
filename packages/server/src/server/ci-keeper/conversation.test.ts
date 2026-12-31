import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import assert from "node:assert/strict";
import {
  FetchAgentTimelineResponseMessageSchema,
  SendAgentMessageResponseMessageSchema,
} from "@getpaseo/protocol/messages";
import { endpoint } from "./endpoint.js";
import type { ProtectedTransport, Receipt } from "./codex.js";

const runner = "Bearer " + "a".repeat(64);
const open = { type: "fetch_agent_timeline_request", agentId: "ci-keeper", requestId: "view" };
const message = {
  type: "send_agent_message_request",
  requestId: "send",
  agentId: "ci-keeper",
  messageId: "one",
  text: "Check main",
};
const start = { op: "start", id: "first" };

async function fixture(t: { onTestFinished(cb: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "keeper-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "conversation.json");
  writeFileSync(file, '{"attempts":[]}', { mode: 0o600 });
  const receipts = new Map<string, Receipt>();
  const calls: string[] = [];
  const state = {
    offline: false,
    lose: false,
    holder: "",
    model: "fixed",
    tools: undefined as Parameters<ProtectedTransport["turn"]>[2] | undefined,
  };
  const record = (id: string, answer?: string) => {
    const result = { id, holder: state.holder, state: "done" as const, answer };
    receipts.set(id, result);
    if (state.lose) throw new Error("private provider diagnostic");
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
        busy: false,
        holder: state.holder || null,
      };
    },
    async start(id, params) {
      assert.equal(params.sandbox, "read-only");
      assert.equal(params.approvalPolicy, "never");
      assert.deepEqual(
        params.dynamicTools.map((tool) => tool.name),
        ["keeper", "read", "action"],
      );
      calls.push("start");
      state.holder = "fixed-thread";
      return record(id);
    },
    async turn(id, params, invoke) {
      assert.equal(params.threadId, state.holder);
      const call = {
        threadId: params.threadId,
        turnId: id,
        callId: "one",
        tool: "keeper",
        arguments: { do: "list" },
      };
      await assert.rejects(invoke({ ...call, threadId: "other" }));
      await assert.rejects(invoke({ ...call, turnId: "other" }));
      let index = 0;
      const tools = (tool: string, args: unknown) =>
        invoke({ ...call, tool, arguments: args, callId: String(++index) });
      calls.push("send");

      state.tools = invoke;
      await tools("read", { repo: "queue", resource: "targets" });
      await tools("keeper", { do: "list" });
      await assert.rejects(invoke({ ...call, callId: String(index) }));
      await tools("action", { do: "cancel", run: 1, supersededBy: 2 });
      for (const [name, input] of [
        ["shell", { command: "unrelated" }],
        ["read", { repo: "personal", resource: "main" }],
        ["keeper", { do: "show", item: "foreign", seat: "other" }],
        ["action", { do: "cancel", run: 1, supersededBy: 2, repo: "other" }],
        ["read", { repo: "queue", resource: "main", holder: "other" }],
      ] as const)
        await assert.rejects(tools(name, input));
      return record(id, "Main is green");
    },
    async status(id) {
      return receipts.get(id);
    },
  };
  const broker = {
    async read(repo: string, resource: string) {
      calls.push(repo + "/" + resource);
      return "targets";
    },
    async keeper() {
      calls.push("list");
      return "items";
    },
    async action(args: string[]) {
      calls.push(args.join(" "));
      return "accepted";
    },
  };
  const restart = () =>
    endpoint(
      { directory, model: "fixed", transport, broker },
      createHash("sha256").update(runner.slice(7)).digest(),
    );
  const port = await restart();
  const run = (body: unknown) => port.request("/runner", runner, body);
  const pair = async () => {
    const invite = "Bearer " + port.invite();
    const result = await port.request("/pair", invite, null);
    await assert.rejects(port.request("/pair", invite, null));
    return "Bearer " + (result as { session: string }).session;
  };
  return { state, port, calls, run, pair, restart, file };
}

test("one Paseo chat, reconnect, direct refusals, protected tools and revocation", async (t) => {
  const { port, pair, run, calls, state, file } = await fixture(t);
  const device = await pair();
  const chat = (body: unknown) => port.request("/chat", device, body);
  await assert.rejects(chat(open));
  await run(start);
  for (const type of [
    "fetch_agents_request",
    "create_agent_request",
    "terminal_input",
    "file_preview_request",
    "daemon.get_status.request",
    "access.manage",
    "tool/call",
    "archive_agent_request",
  ]) {
    await assert.rejects(chat({ ...open, type }));
  }
  await assert.rejects(chat({ ...open, agentId: "other" }));
  await assert.rejects(chat({ ...message, agentId: "other" }));
  await assert.rejects(chat({ ...message, sourceAgentId: "other" }));
  await assert.rejects(port.request("/runner", runner, { ...start, provider: "other" }));
  await assert.rejects(port.request("/runner", runner, { op: "tool", name: "read" }));
  await assert.rejects(chat({ ...message, attachments: [] }));
  await assert.rejects(chat(start));
  await assert.rejects(port.request("/runner", device, start));
  await assert.rejects(port.request("/chat", runner, open));
  await assert.rejects(port.request("/chat", "Bearer " + "b".repeat(64), message));
  const send = SendAgentMessageResponseMessageSchema.parse(await chat(message));
  assert.equal(send.payload.accepted, true);
  const timeline = FetchAgentTimelineResponseMessageSchema.parse(await chat(open));
  assert.equal(timeline.payload.epoch, "fixed-thread");
  assert.deepEqual(
    timeline.payload.entries.map((entry) => entry.item.type),
    ["user_message", "assistant_message"],
  );
  assert.match(JSON.stringify(timeline), /Main is green/);
  assert.deepEqual(await chat(open), timeline);
  await chat(message);
  await assert.rejects(
    state.tools!({
      threadId: state.holder,
      turnId: "one",
      callId: "last",
      tool: "keeper",
      arguments: { do: "list" },
    }),
  );
  assert.deepEqual(calls, [
    "start",
    "send",
    "queue/targets",
    "list",
    "cancel --repo web --actor ci-keeper --run 1 --why superseded by run 2",
  ]);
  assert.ok(!readFileSync(file, "utf8").includes(device.slice(7)));
  port.revoke();
  await assert.rejects(chat(open));
  await assert.rejects(chat(message));
});

test("lost start and send replies reconcile after restart without replay or fallback", async (t) => {
  const { run, state, calls, restart, file } = await fixture(t);
  state.offline = true;
  await assert.rejects(run(start), /Unavailable/);
  assert.deepEqual(calls, []);
  state.offline = false;
  state.lose = true;
  await assert.rejects(run(start), /Unavailable/);
  const port = await restart();
  const request = (body: unknown) => port.request("/runner", runner, body);
  await assert.rejects(request({ ...start, id: "second" }));
  assert.deepEqual(await request({ op: "status", id: "first" }), await request(start));
  assert.equal(((await request({ op: "health" })) as { holder: string }).holder, state.holder);
  const send = { op: "send", id: "delivery", holder: state.holder, text: "Check main" };
  await assert.rejects(request({ ...send, holder: "different" }));
  await assert.rejects(request(send), /Unavailable/);
  const again = await restart();
  const reply = await again.request("/runner", runner, { op: "status", id: "delivery" });
  assert.deepEqual(await again.request("/runner", runner, send), reply);
  await assert.rejects(again.request("/runner", runner, { ...send, text: "changed" }));
  assert.match(
    JSON.stringify(await again.request("/runner", runner, { op: "history" })),
    /Main is green/,
  );
  state.model = "wrong";
  await assert.rejects(request({ op: "health" }));
  state.model = "fixed";
  state.holder = "different";
  await assert.rejects(request({ op: "history" }));
  assert.equal(calls.filter((call) => call === "start").length, 1);
  assert.equal(calls.filter((call) => call === "send").length, 1);
  assert.doesNotMatch(readFileSync(file, "utf8"), /private provider diagnostic/);
});

test("a same-UID private file cannot protect a profile from an ordinary worker", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "same-uid-"));
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "fixture");
  writeFileSync(path, "private fixture", { mode: 0o600 });
  const peer = () => {
    assert.equal(readFileSync(path, "utf8"), "private fixture");
    writeFileSync(path, "replaced");
  };
  peer();
  assert.equal(readFileSync(path, "utf8"), "replaced");
});
