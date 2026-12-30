import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
import { PiCliRuntime } from "../agent/providers/pi/cli-runtime.js";
import { FakePi, type FakePiSession } from "../agent/providers/pi/test-utils/fake-pi.js";
import { buildProviderRegistry } from "../agent/provider-registry.js";
import {
  createProtectedPiTransport,
  PROTECTED_PI_TOOL_PREFIX,
  protectedPiRoute,
  protectedPiSessionConfig,
  protectedPiWork,
  type ProtectedPiReads,
  type ProtectedPiSource,
  type ProtectedPiToolCall,
  type ProtectedPiTransport,
  verifyLoadedProtectedPi,
} from "./pi.js";

const logger = pino({ level: "silent" });
const THREAD = "protected-thread";
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";
const DEEPSEEK = { provider: "deepseek", id: "deepseek-flash", reasoning: true } as const;
const READS: ProtectedPiReads = {
  reader: {
    status: {},
    item: { numbered: true },
  },
  other: {
    host: {},
  },
};

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function tempDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function readAttempts(directory: string): { id: string; result?: unknown }[] {
  const journal = JSON.parse(readFileSync(join(directory, "conversation.json"), "utf8")) as {
    attempts: { id: string; result?: unknown }[];
  };
  return journal.attempts;
}

async function waitFor<T>(label: string, read: () => T | undefined | false): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function fakePi(input?: {
  model?: { provider: string; id: string } | null;
  thinking?: "low" | "high";
  sessionId?: string;
}): FakePi {
  const pi = new FakePi();
  pi.queueSessionSetup((session) => {
    let loadedModel: { provider: string; id: string; reasoning: boolean } | null;
    if (input?.model === undefined) {
      loadedModel = { ...DEEPSEEK };
    } else if (input.model === null) {
      loadedModel = null;
    } else {
      loadedModel = { ...input.model, reasoning: true };
    }
    session.state = {
      ...session.state,
      model: loadedModel,
      thinkingLevel: input?.thinking ?? "low",
      sessionId: input?.sessionId ?? THREAD,
    };
  });
  return pi;
}

function binding(
  assignments: Record<string, { item: string; seat: string }>,
  active: ProtectedPiSource["active"],
  role: { value: string | null } = { value: "reader" },
): ProtectedPiSource & { role: string | null } {
  return {
    get role() {
      return role.value;
    },
    set role(value: string | null) {
      role.value = value;
    },
    active,
    assignment: (turn) => {
      const found = assignments[turn];
      if (!found) throw new Error("register away");
      return found;
    },
  };
}

function emitToolRequest(
  session: FakePiSession,
  id: string,
  call: { callId: string; tool?: string; arguments: unknown },
): void {
  const title =
    PROTECTED_PI_TOOL_PREFIX +
    Buffer.from(
      JSON.stringify({
        tool: call.tool ?? "company",
        callId: call.callId,
        arguments: call.arguments,
      }),
      "utf8",
    ).toString("base64url");
  session.emit({
    type: "extension_ui_request",
    id,
    method: "input",
    title,
  });
}

async function expectToolResponse(
  session: FakePiSession,
  before: number,
): Promise<{ value?: string; cancelled?: boolean; confirmed?: boolean }> {
  const response = await waitFor(
    "extension response",
    () => session.extensionUiResponses[before]?.response,
  );
  return response;
}

async function setup(options?: {
  model?: { provider: string; id: string } | null;
  thinking?: "low" | "high";
  assignments?: Record<string, { item: string; seat: string }>;
  reads?: ProtectedPiReads;
}) {
  const cwd = tempDirectory("protected-pi-cwd-");
  const pi = fakePi(options);
  const transport = createProtectedPiTransport({ logger, cwd, runtime: pi });
  cleanups.push(() => transport.close());
  const active = { value: null as string | null };
  const auto = { value: true };
  const role = { value: "reader" as string | null };
  let delivery: string | undefined;
  const nativeAssignment = { value: undefined as { item: string; seat: string } | undefined };
  const assignments = options?.assignments ?? {
    "turn-1": { item: FIRST, seat: "reader" },
    "turn-2": { item: FIRST, seat: "reader" },
    "turn-3": { item: FIRST, seat: "reader" },
    "turn-4": { item: FIRST, seat: "reader" },
    "turn-5": { item: FIRST, seat: "reader" },
    "turn-6": { item: FIRST, seat: "reader" },
  };
  function nativeTurn() {
    if (!delivery) return null;
    const stored = JSON.parse(readFileSync(join(cwd, "protected-pi-provider.json"), "utf8")) as {
      records: Array<{ id: string; state: string; nativeTurnId?: string }>;
    };
    return (
      stored.records.find((row) => row.id === delivery && row.state === "running")?.nativeTurnId ??
      null
    );
  }

  const source = binding(assignments, () => (auto.value ? nativeTurn() : active.value), role);
  const deliveryAssignment = source.assignment;
  source.assignment = (turn) => {
    if (delivery && turn === nativeTurn()) {
      return nativeAssignment.value ?? deliveryAssignment(delivery);
    }
    return deliveryAssignment(turn);
  };
  const reads = options?.reads ?? READS;
  const calls: ProtectedPiToolCall[] = [];
  const work = protectedPiWork(
    {
      health: () => transport.health(),
      status: (key) => transport.status(key),
      start: (key, params) => transport.start(key, params),
      async turn(key, params, onTool) {
        delivery = key;
        try {
          return await transport.turn(key, params, onTool);
        } finally {
          delivery = undefined;
        }
      },
    },
    { source, reads, directory: cwd },
  );
  const callTool = async (call: ProtectedPiToolCall) => {
    calls.push(call);
    return "read evidence";
  };
  return {
    cwd,
    pi,
    transport,
    active,
    auto,
    role,
    nativeAssignment,
    nativeTurn,
    assignments,
    source,
    reads,
    calls,
    callTool,
    work,
  };
}

async function driveTurn(
  work: ReturnType<typeof protectedPiWork>,
  pi: FakePi,
  input: {
    id: string;
    prompt: string;
    answer: string;
    callTool: (call: ProtectedPiToolCall) => Promise<string>;
    aborted?: boolean;
    onPrompt?: (session: FakePiSession) => Promise<void>;
  },
) {
  const session = pi.latestSession();
  const prompts = session.prompts.length;
  const pending = work.send(THREAD, input.id, input.prompt, input.callTool);
  await waitFor("prompt", () => session.prompts.length === prompts + 1);
  await input.onPrompt?.(session);
  session.emit({
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", delta: input.answer },
  });
  session.finishTurn({
    role: "assistant",
    content: [{ type: "text", text: input.answer }],
    stopReason: input.aborted ? "aborted" : "stop",
  });
  return await pending;
}

test("uses Paseo's Pi selection for direct deepseek/deepseek-flash at low thinking", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "pi-alt": { extends: "pi", label: "Alternate Pi profile" },
    },
  });
  expect(registry.pi?.derivedFromProviderId).toBeNull();
  expect(registry["pi-alt"]?.derivedFromProviderId).toBe("pi");
  expect(
    protectedPiRoute({
      selection: "pi/deepseek/deepseek-flash",
      thinking: "low",
      definitions: registry,
    }),
  ).toEqual({
    provider: "pi",
    profile: "direct",
    model: "deepseek/deepseek-flash",
    thinking: "low",
  });
  for (const input of [
    { selection: "pi-alt/deepseek/deepseek-flash", thinking: "low" },
    { selection: "pi/openrouter/deepseek/deepseek-v4.1-flash-1214", thinking: "low" },
    { selection: "pi/deepseek/deepseek-flash", thinking: "high" },
    { selection: "pi/deepseek/deepseek-flash", thinking: "off" },
    { selection: "codex/deepseek/deepseek-flash", thinking: "low" },
  ]) {
    expect(() => protectedPiRoute({ ...input, definitions: registry })).toThrow(
      "Protected Pi route refused",
    );
  }

  const cwd = tempDirectory("protected-pi-selection-");
  const pi = fakePi();
  const session = await new PiRpcAgentClient({ logger, runtime: pi }).createSession(
    protectedPiSessionConfig(cwd),
  );
  cleanups.push(() => session.close());
  expect(pi.recordedLaunches).toHaveLength(1);
  const launch = pi.recordedLaunches[0];
  expect(launch).toMatchObject({
    model: "deepseek/deepseek-flash",
    thinkingOptionId: "low",
    noSession: true,
  });
  expect(launch?.argv).toEqual(
    expect.arrayContaining([
      "--model",
      "deepseek/deepseek-flash",
      "--thinking",
      "low",
      "--no-session",
    ]),
  );
  expect(launch?.argv).not.toContain("--mcp-config");
  const info = await session.getRuntimeInfo();
  expect(info).toMatchObject({
    provider: "pi",
    model: "deepseek/deepseek-flash",
    thinkingOptionId: "low",
  });
  verifyLoadedProtectedPi(info);
  expect(() =>
    verifyLoadedProtectedPi({
      ...info,
      model: "openrouter/deepseek/deepseek-v4.1-flash-1214",
    }),
  ).toThrow("Protected Pi loaded route refused");
  expect(() => verifyLoadedProtectedPi({ ...info, thinkingOptionId: "high" })).toThrow(
    "Protected Pi loaded route refused",
  );

  const profileStub: ProtectedPiTransport = {
    async health() {
      return {
        provider: "pi",
        profile: "work",
        model: "deepseek/deepseek-flash",
        thinking: "low",
        capacity: 1,
        holder: null,
        busy: false,
      };
    },
    async status() {
      return undefined;
    },
    async start() {
      return {};
    },
    async turn() {
      return {};
    },
  };
  await expect(
    protectedPiWork(profileStub, {
      source: binding({}, () => null),
      reads: READS,
      directory: cwd,
    }).health(),
  ).rejects.toThrow();
});

test("rejects alternate loaded models and thinking levels on start", async () => {
  for (const options of [
    { model: { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" } },
    { model: { provider: "deepseek", id: "deepseek-v4-pro" } },
    { thinking: "high" as const },
  ]) {
    const { work } = await setup(options);
    await expect(work.start("attempt")).rejects.toThrow();
  }
});

test("a protected Pi turn exposes one assigned read tool and enforces its host binding", async () => {
  const {
    pi,
    transport,
    active,
    auto,
    source,
    assignments,
    calls,
    callTool,
    work,
    nativeTurn,
    nativeAssignment,
  } = await setup();
  const started = await work.start("attempt");
  expect(started).toEqual({ id: "attempt", holder: THREAD, state: "done" });
  const launch = pi.recordedLaunches[0];
  expect(launch?.argv).toEqual(
    expect.arrayContaining([
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-builtin-tools",
      "--model",
      "deepseek/deepseek-flash",
      "--thinking",
      "low",
      "--no-session",
    ]),
  );
  const extensionPath = launch?.extensionPaths?.[0];
  expect(extensionPath).toBeDefined();
  expect(readFileSync(extensionPath!, "utf8")).toContain("pi.setActiveTools([config.tool.name])");
  expect(readFileSync(extensionPath!, "utf8")).toContain("outside protected turn");

  const tools: Array<{ name: string; parameters: Record<string, unknown> }> = [];
  const listeners = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  let activeTools: string[] | undefined;
  const api = {
    on(name: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      listeners.set(name, handler);
    },
    registerTool(tool: { name: string; parameters: Record<string, unknown> }) {
      tools.push(tool);
    },
    setActiveTools(names: string[]) {
      activeTools = names;
    },
  };
  const module = (await import(pathToFileURL(extensionPath!).href)) as {
    default: (piApi: typeof api) => void;
  };
  module.default(api);
  expect(tools).toHaveLength(1);
  expect(tools[0]?.name).toBe("company");
  expect(tools[0]?.parameters).toMatchObject({
    type: "object",
    additionalProperties: false,
    required: ["read"],
    properties: {
      read: { enum: ["status", "item"] },
      number: { type: "integer", minimum: 1 },
    },
  });
  let aborted = false;
  await listeners.get("session_start")?.(
    {},
    { model: { provider: "deepseek", id: "deepseek-flash" }, abort: () => undefined },
  );
  expect(activeTools).toEqual(["company"]);
  const blocked = await listeners.get("tool_call")?.(
    { toolName: "bash" },
    { model: { provider: "deepseek", id: "deepseek-flash" } },
  );
  expect(blocked).toEqual({ block: true, reason: "outside protected turn" });
  const refused = listeners.get("before_provider_request")?.(
    { payload: { model: "deepseek-flash" } },
    {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4.1-flash-1214" },
      abort: () => (aborted = true),
    },
  );
  expect(aborted).toBe(true);
  expect(refused).toEqual({ model: "refused-protected-pi-route" });

  let encodedTitle = "";
  const toolResult = await tools[0]?.execute("call-1", { read: "status" }, undefined, undefined, {
    model: { provider: "deepseek", id: "deepseek-flash" },
    ui: {
      input: async (title: string) => {
        encodedTitle = title;
        return "read evidence";
      },
    },
  });
  expect(toolResult).toEqual({
    content: [{ type: "text", text: "read evidence" }],
    details: undefined,
  });
  expect(encodedTitle.startsWith(PROTECTED_PI_TOOL_PREFIX)).toBe(true);
  expect(
    JSON.parse(
      Buffer.from(encodedTitle.slice(PROTECTED_PI_TOOL_PREFIX.length), "base64url").toString(
        "utf8",
      ),
    ),
  ).toEqual({ tool: "company", callId: "call-1", arguments: { read: "status" } });

  let firstNativeTurn: string | null = null;
  const first = await driveTurn(work, pi, {
    id: "turn-1",
    prompt: "first task",
    answer: "first answer",
    callTool,
    async onPrompt(session) {
      const responses = session.extensionUiResponses.length;
      emitToolRequest(session, "permission-1", {
        callId: "call-1",
        arguments: { read: "status" },
      });
      expect(await expectToolResponse(session, responses)).toEqual({
        value: "read evidence",
      });
      firstNativeTurn = nativeTurn();
    },
  });
  expect(first).toEqual({
    id: "turn-1",
    holder: THREAD,
    state: "done",
    answer: "first answer",
  });
  expect(firstNativeTurn).toMatch(/^[a-zA-Z0-9_-]+$/);
  expect(firstNativeTurn).not.toBe("turn-1");
  expect(calls).toEqual([
    {
      threadId: THREAD,
      turnId: firstNativeTurn,
      callId: "call-1",
      tool: "company",
      arguments: { read: "status" },
    },
  ]);

  // A different active turn, foreign item, unknown operation and unknown read
  // refuse without calling the signer.
  const rejectionCases: Array<{
    id: string;
    call: { callId: string; tool?: string; arguments: unknown };
    prepare?: () => void;
    restore?: () => void;
  }> = [
    {
      id: "turn-2",
      call: { callId: "wrong-turn", arguments: { read: "item", number: 7 } },
      prepare: () => {
        auto.value = false;
        active.value = "other-turn";
      },
      restore: () => {
        auto.value = true;
        active.value = null;
      },
    },
    {
      id: "turn-3",
      call: { callId: "foreign-item", arguments: { read: "status" } },
      prepare: () => {
        nativeAssignment.value = { item: SECOND, seat: "reader" };
      },
      restore: () => {
        nativeAssignment.value = undefined;
      },
    },
    {
      id: "turn-4",
      call: { callId: "unknown-op", tool: "keeper", arguments: { read: "status" } },
    },
    {
      id: "turn-5",
      call: { callId: "unknown-read", arguments: { read: "shell" } },
    },
  ];
  for (const rejection of rejectionCases) {
    auto.value = true;
    active.value = null;
    const beforeCalls = calls.length;
    const result = await driveTurn(work, pi, {
      id: rejection.id,
      prompt: `refuse ${rejection.id}`,
      answer: "refused answer",
      callTool,
      async onPrompt(session) {
        rejection.prepare?.();
        const responses = session.extensionUiResponses.length;
        emitToolRequest(session, `permission-${rejection.id}`, rejection.call);
        expect.soft(await expectToolResponse(session, responses)).toEqual({ cancelled: true });
        rejection.restore?.();
      },
    });
    expect(result.state).toBe("done");
    expect.soft(calls).toHaveLength(beforeCalls);
  }

  assignments["changed-during-read"] = { item: FIRST, seat: "reader" };
  const beforeChange = calls.length;
  await driveTurn(work, pi, {
    id: "changed-during-read",
    prompt: "read from assigned item",
    answer: "read completed",
    async callTool(call) {
      expect(call.turnId).toBe(nativeTurn());
      nativeAssignment.value = { item: SECOND, seat: "reader" };
      return callTool(call);
    },
    async onPrompt(session) {
      const responses = session.extensionUiResponses.length;
      emitToolRequest(session, "permission-changed-assignment", {
        callId: "changed-assignment",
        arguments: { read: "status" },
      });
      expect.soft(await expectToolResponse(session, responses)).toEqual({ cancelled: true });
      nativeAssignment.value = undefined;
    },
  });
  expect(calls).toHaveLength(beforeChange + 1);

  // The launch role is pinned: switching role and assignment together after
  // start or during a turn is refused by the original schema's role.
  auto.value = true;
  active.value = null;
  source.role = "other";
  assignments["turn-6"] = { item: FIRST, seat: "other" };
  const beforeRolePrompt = pi.latestSession().prompts.length;
  await expect(work.send(THREAD, "turn-6", "role switched", callTool)).rejects.toThrow(
    "Protected role changed",
  );
  expect(pi.latestSession().prompts.length).toBe(beforeRolePrompt);
  source.role = "reader";
  assignments["turn-6"] = { item: FIRST, seat: "reader" };

  const beforeRoleCalls = calls.length;
  const switched = await driveTurn(work, pi, {
    id: "turn-6",
    prompt: "role switches during turn",
    answer: "role refused answer",
    callTool,
    async onPrompt(session) {
      const responses = session.extensionUiResponses.length;
      source.role = "other";
      assignments["turn-6"] = { item: FIRST, seat: "other" };
      emitToolRequest(session, "permission-role-switch", {
        callId: "role-switch",
        arguments: { read: "host" },
      });
      expect(await expectToolResponse(session, responses)).toEqual({ cancelled: true });
      source.role = "reader";
      assignments["turn-6"] = { item: FIRST, seat: "reader" };
    },
  });
  expect(switched.state).toBe("done");
  expect(calls).toHaveLength(beforeRoleCalls);

  // Untrusted role is refused before dispatch and during a turn.
  active.value = null;
  source.role = "untrusted";
  await expect(work.send(THREAD, "turn-7", "role refused", callTool)).rejects.toThrow(
    "Protected role refused",
  );
  source.role = "reader";
  assignments["turn-7"] = { item: FIRST, seat: "reader" };
  const beforeUntrustedPrompt = pi.latestSession().prompts.length;
  const untrusted = await driveTurn(work, pi, {
    id: "turn-7",
    prompt: "role changes during turn",
    answer: "role refused answer",
    callTool,
    async onPrompt(session) {
      const beforeCalls = calls.length;
      const responses = session.extensionUiResponses.length;
      source.role = "untrusted";
      emitToolRequest(session, "permission-untrusted-role", {
        callId: "untrusted-role",
        arguments: { read: "status" },
      });
      expect(await expectToolResponse(session, responses)).toEqual({ cancelled: true });
      source.role = "reader";
      expect(calls).toHaveLength(beforeCalls);
    },
  });
  expect(untrusted.state).toBe("done");
  expect(pi.latestSession().prompts.length).toBe(beforeUntrustedPrompt + 1);

  // A late tool request after the turn ended is refused.
  auto.value = false;
  active.value = null;
  const beforeEndedCalls = calls.length;
  const endedResponses = pi.latestSession().extensionUiResponses.length;
  emitToolRequest(pi.latestSession(), "permission-ended", {
    callId: "ended-call",
    arguments: { read: "status" },
  });
  expect(await expectToolResponse(pi.latestSession(), endedResponses)).toEqual({ cancelled: true });
  expect(calls).toHaveLength(beforeEndedCalls);
  expect(await transport.status("turn-1")).toMatchObject({
    id: "turn-1",
    state: "done",
    answer: "first answer",
  });
});

test("binds each delivery ID to one kind, prompt and item", async () => {
  const { pi, active, auto, assignments, source, callTool, work } = await setup();
  await work.start("attempt");
  const first = await driveTurn(work, pi, {
    id: "turn-1",
    prompt: "wanted",
    answer: "answer",
    callTool,
  });
  expect(first).toMatchObject({ id: "turn-1", state: "done", answer: "answer" });
  const prompts = pi.latestSession().prompts.length;

  // A start ID cannot be reused as a send.
  await expect(work.send(THREAD, "attempt", "other", callTool)).rejects.toThrow(
    "Protected Pi receipt refused",
  );
  // A completed ID cannot take a different prompt or item.
  await expect(work.send(THREAD, "turn-1", "changed", callTool)).rejects.toThrow(
    "Protected Pi receipt refused",
  );
  assignments["turn-1"] = { item: SECOND, seat: "reader" };
  await expect(work.send(THREAD, "turn-1", "wanted", callTool)).rejects.toThrow(
    "Protected assignment changed",
  );
  assignments["turn-1"] = { item: FIRST, seat: "reader" };

  // An identical replay returns the original result without another prompt.
  const replay = await work.send(THREAD, "turn-1", "wanted", callTool);
  expect(replay).toMatchObject({ id: "turn-1", state: "done", answer: "answer" });
  expect(pi.latestSession().prompts.length).toBe(prompts);
  expect(active.value).not.toBe("turn-1");
  auto.value = false;
  source.role = "reader";
});

test("withholds the first reply after reassignment following a permitted read", async () => {
  const { cwd, pi, assignments, work, callTool } = await setup();
  await work.start("attempt");
  await expect(
    driveTurn(work, pi, {
      id: "turn-1",
      prompt: "read the assigned item",
      answer: "read evidence",
      callTool,
      async onPrompt(session) {
        emitToolRequest(session, "request", {
          callId: "call",
          arguments: { read: "item", number: 1 },
        });
        expect(await expectToolResponse(session, 0)).toEqual({ value: "read evidence" });
        assignments["turn-1"] = { item: SECOND, seat: "reader" };
      },
    }),
  ).rejects.toThrow("Protected assignment changed");
  await expect(work.status("turn-1")).rejects.toThrow("Protected assignment changed");
  expect(readAttempts(cwd).at(-1)).not.toHaveProperty("result");

  assignments["turn-1"] = { item: FIRST, seat: "reader" };
  await expect(work.status("turn-1")).resolves.toEqual({
    id: "turn-1",
    holder: THREAD,
    state: "done",
    answer: "read evidence",
  });
  expect(pi.latestSession().prompts).toHaveLength(1);
});

test("withholds a reply when the assignment changes during receipt health", async () => {
  const { pi, assignments, work, transport, callTool } = await setup();
  await work.start("attempt");
  const health = transport.health;
  await expect(
    driveTurn(work, pi, {
      id: "turn-1",
      prompt: "read the assigned item",
      answer: "read evidence",
      callTool,
      async onPrompt() {
        transport.health = async () => {
          const current = await health();
          assignments["turn-1"] = { item: SECOND, seat: "reader" };
          return current;
        };
      },
    }),
  ).rejects.toThrow("Protected assignment changed");
});

test("withholds a reply when the assignment changes at the result write", async () => {
  const { cwd, pi, source, work, callTool } = await setup();
  await work.start("attempt");
  const assignment = source.assignment;
  source.assignment = (key) => {
    const entry = readAttempts(cwd).at(-1);
    return entry?.id === key && entry.result ? { item: SECOND, seat: "reader" } : assignment(key);
  };
  await expect(
    driveTurn(work, pi, {
      id: "turn-1",
      prompt: "read the assigned item",
      answer: "read evidence",
      callTool,
    }),
  ).rejects.toThrow("Protected assignment changed");
  await expect(work.status("turn-1")).rejects.toThrow("Protected assignment changed");

  source.assignment = assignment;
  await expect(work.status("turn-1")).resolves.toEqual({
    id: "turn-1",
    holder: THREAD,
    state: "done",
    answer: "read evidence",
  });
  expect(pi.latestSession().prompts).toHaveLength(1);
});

test.each(["dispatch health", "claim write"])(
  "refuses to send when the assignment changes at %s",
  async (boundary) => {
    const { cwd, work, source, transport, assignments, callTool } = await setup();
    await work.start("attempt");
    if (boundary === "dispatch health") {
      const health = transport.health;
      transport.health = async () => {
        const current = await health();
        assignments["turn-1"] = { item: SECOND, seat: "reader" };
        return current;
      };
    } else {
      const assignment = source.assignment;
      source.assignment = (key) =>
        readAttempts(cwd).at(-1)?.id === key ? { item: SECOND, seat: "reader" } : assignment(key);
    }
    transport.turn = async () => {
      throw new Error("unexpected turn dispatch");
    };
    await expect(work.send(THREAD, "turn-1", "assigned task", callTool)).rejects.toThrow(
      "Protected assignment changed",
    );
    expect(readAttempts(cwd).map((entry) => entry.id)).toEqual(
      boundary === "dispatch health" ? ["attempt"] : ["attempt", "turn-1"],
    );
  },
);

test("withholds the start receipt when the role changes during launch", async () => {
  const { pi, source, work, transport } = await setup();
  const start = transport.start;
  transport.start = async (key, params) => {
    const result = await start(key, params);
    source.role = "other";
    return result;
  };
  await expect(work.start("attempt")).rejects.toThrow("Protected role changed");
  await expect(work.status("attempt")).rejects.toThrow("Protected role changed");

  source.role = "reader";
  await expect(work.start("attempt")).resolves.toEqual({
    id: "attempt",
    holder: THREAD,
    state: "done",
  });
  expect(pi.recordedLaunches).toHaveLength(1);
});

test("rejects mismatched receipts, missing answers and concurrent duplicate sends", async () => {
  const assignments = { wanted: { item: FIRST, seat: "reader" } };
  const source = binding(assignments, () => null);
  let turnReceipt: unknown = {};
  let statusReceipt: unknown = undefined;
  let onStatus = () => {};
  let holder: string | null = null;
  const stub: ProtectedPiTransport = {
    async health() {
      return {
        provider: "pi",
        profile: "direct",
        model: "deepseek/deepseek-flash",
        thinking: "low",
        capacity: 1,
        holder,
        busy: false,
      };
    },
    async status() {
      onStatus();
      return statusReceipt;
    },
    async start(key) {
      holder = THREAD;
      return { id: key, holder: THREAD, state: "done" };
    },
    async turn() {
      return turnReceipt;
    },
  };
  const stubWork = protectedPiWork(stub, {
    source,
    reads: READS,
    directory: tempDirectory("protected-pi-work-"),
  });
  await stubWork.start("attempt");
  turnReceipt = { id: "other", holder: THREAD, state: "done", answer: "wrong" };
  await expect(stubWork.send(THREAD, "wanted", "wanted prompt", async () => "x")).rejects.toThrow(
    "Protected Pi receipt refused",
  );
  statusReceipt = { id: "wanted", holder: THREAD, state: "done" };
  await expect(stubWork.status("wanted")).rejects.toThrow("Protected Pi receipt refused");
  statusReceipt = { id: "wanted", holder: THREAD, state: "running" };
  await expect(stubWork.status("wanted")).resolves.toEqual({
    id: "wanted",
    holder: THREAD,
    state: "running",
  });

  statusReceipt = { id: "wanted", holder: THREAD, state: "done", answer: "read evidence" };
  onStatus = () => {
    assignments.wanted.item = SECOND;
  };
  await expect(stubWork.status("wanted")).rejects.toThrow("Protected assignment changed");

  // Concurrent identical sends must not overwrite the first running claim.
  const concurrent = await setup();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const gated: ProtectedPiTransport = {
    health: () => concurrent.transport.health(),
    status: (key) => concurrent.transport.status(key),
    start: (key, params) => concurrent.transport.start(key, params),
    async turn(key, params, onTool) {
      entered = true;
      await gate;
      return concurrent.transport.turn(key, params, onTool);
    },
  };
  const work = protectedPiWork(gated, {
    source: concurrent.source,
    reads: READS,
    directory: concurrent.cwd,
  });
  await work.start("attempt");
  const pending = work
    .send(THREAD, "turn-1", "same prompt", concurrent.callTool)
    .catch((error) => error);
  await waitFor("gated turn", () => entered);
  await expect(work.send(THREAD, "turn-1", "same prompt", concurrent.callTool)).rejects.toThrow(
    "Protected Pi busy",
  );
  release();
  const session = concurrent.pi.latestSession();
  await waitFor("prompt", () => session.prompts.length === 1);
  session.emit({
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", delta: "done once" },
  });
  session.finishTurn({
    role: "assistant",
    content: [{ type: "text", text: "done once" }],
    stopReason: "stop",
  });
  const result = await pending;
  expect(result).toMatchObject({ id: "turn-1", state: "done", answer: "done once" });
  expect(session.prompts).toHaveLength(1);
  expect(await work.status("turn-1")).toMatchObject({
    id: "turn-1",
    state: "done",
    answer: "done once",
  });
});

test("recovers first turn, end, new turn, dropped reply and restart without replay", async () => {
  const { cwd, pi, transport: provider, source, assignments, callTool } = await setup();
  let drop = false;
  const turns: string[] = [];
  const transport: ProtectedPiTransport = {
    health: () => provider.health(),
    status: (key) => provider.status(key),
    start: (key, params) => provider.start(key, params),
    async turn(key, params, onTool) {
      turns.push(key);
      const result = await provider.turn(key, params, onTool);
      if (drop) {
        drop = false;
        throw new Error("lost reply");
      }
      return result;
    },
  };
  const work = protectedPiWork(transport, { source, reads: READS, directory: cwd });

  await work.start("attempt");
  const first = await driveTurn(work, pi, {
    id: "turn-1",
    prompt: "first task",
    answer: "first answer",
    callTool,
  });
  expect(first).toMatchObject({ id: "turn-1", state: "done", answer: "first answer" });

  const second = await driveTurn(work, pi, {
    id: "turn-2",
    prompt: "second task",
    answer: "second answer",
    callTool,
  });
  expect(second).toMatchObject({ id: "turn-2", state: "done", answer: "second answer" });

  drop = true;
  await expect(
    driveTurn(work, pi, {
      id: "turn-3",
      prompt: "third task",
      answer: "third answer",
      callTool,
    }),
  ).rejects.toThrow("lost reply");
  const promptsAfterDrop = pi.latestSession().prompts.length;
  expect(promptsAfterDrop).toBe(3);

  const session = pi.latestSession();
  await provider.close();
  const freshTransport = createProtectedPiTransport({
    logger,
    cwd,
    stateDirectory: cwd,
    runtime: pi,
  });
  cleanups.push(() => freshTransport.close());
  const emptyWork = protectedPiWork(freshTransport, {
    source,
    reads: READS,
    directory: tempDirectory("protected-pi-empty-work-"),
  });
  await expect.soft(emptyWork.status("turn-3")).rejects.toThrow("Protected Pi receipt refused");

  const freshWork = protectedPiWork(freshTransport, {
    source,
    reads: READS,
    directory: cwd,
  });
  // Test recovery while the work journal still lacks the dropped reply.
  assignments["turn-3"] = { item: SECOND, seat: "reader" };
  await expect.soft(freshWork.status("turn-3")).rejects.toThrow("Protected assignment changed");
  await expect(freshWork.send(THREAD, "turn-3", "third task", callTool)).rejects.toThrow(
    "Protected assignment changed",
  );
  assignments["turn-3"] = { item: FIRST, seat: "reader" };
  expect(await freshWork.status("turn-3")).toEqual({
    id: "turn-3",
    holder: THREAD,
    state: "done",
    answer: "third answer",
  });
  const replay = await freshWork.send(THREAD, "turn-3", "third task", callTool);
  expect(replay).toMatchObject({ id: "turn-3", state: "done", answer: "third answer" });
  expect(session.prompts).toHaveLength(promptsAfterDrop);
  expect(turns.filter((turn) => turn === "turn-3")).toHaveLength(1);

  // The ended session takes no new turn, and no unresolvable claim is left behind.
  assignments["turn-4"] = { item: FIRST, seat: "reader" };
  await expect(freshWork.send(THREAD, "turn-4", "fourth task", callTool)).rejects.toThrow(
    "Protected Pi busy",
  );
  await expect(freshWork.status("turn-4")).rejects.toThrow("Protected Pi receipt refused");

  assignments["turn-3"] = { item: SECOND, seat: "reader" };
  await expect.soft(freshWork.status("turn-3")).rejects.toThrow("Protected assignment changed");
});

test("returns and recovers a protected CLI turn without a session file", async () => {
  const cwd = tempDirectory("protected-pi-cli-");
  const assignments = {
    "turn-1": { item: FIRST, seat: "reader" },
    "turn-2": { item: FIRST, seat: "reader" },
    "turn-3": { item: FIRST, seat: "reader" },
  };
  const source = binding(assignments, () => null);
  const prompts: string[] = [];
  const answer = "completed answer";
  // Like Pi, the stand-in names its own session. The host cannot know it before start.
  const nativeThread = randomUUID();
  const runtime = new PiCliRuntime({
    logger,
    requestTimeoutMs: 1000,
    spawnProcess(launch) {
      expect(launch.argv).toContain("--no-session");
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const requests = createInterface({ input: stdin });
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        exitCode: null,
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
        emit({
          id: command.id,
          type: "response",
          command: command.type,
          success: true,
          data:
            command.type === "get_state"
              ? { sessionId: nativeThread, model: DEEPSEEK, thinkingLevel: "low", messageCount: 0 }
              : {},
        });
        if (command.type !== "prompt") return;
        prompts.push(command.message);
        const text = prompts.length === 1 ? answer : "partial text";
        const message = {
          role: "assistant",
          content: [{ type: "text", text }],
          stopReason: prompts.length === 2 ? "aborted" : "stop",
        };
        emit({ type: "agent_start" });
        emit({ type: "turn_start" });
        emit({
          type: "message_update",
          message,
          assistantMessageEvent: { type: "text_delta", delta: text },
        });
        emit({
          type: "agent_end",
          messages: prompts.length === 3 ? [] : [message],
          willRetry: false,
        });
        emit({ type: "agent_settled" });
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  const transport = createProtectedPiTransport({ logger, cwd, runtime });
  cleanups.push(() => transport.close());
  const options = { source, reads: READS, directory: cwd };
  const work = protectedPiWork(transport, options);
  const callTool = async () => {
    throw new Error("Unexpected tool call");
  };

  await expect(work.start("attempt")).resolves.toMatchObject({ holder: nativeThread });
  const done = { id: "turn-1", holder: nativeThread, state: "done", answer };
  expect(await work.send(nativeThread, "turn-1", "first task", callTool)).toEqual(done);
  expect(await work.send(nativeThread, "turn-2", "aborted task", callTool)).toEqual({
    id: "turn-2",
    holder: nativeThread,
    state: "failed",
  });
  expect(await work.send(nativeThread, "turn-3", "ambiguous task", callTool)).toEqual({
    id: "turn-3",
    holder: nativeThread,
    state: "failed",
  });
  await transport.close();

  const reopened = createProtectedPiTransport({ logger, cwd, runtime });
  cleanups.push(() => reopened.close());
  const restarted = protectedPiWork(reopened, options);
  expect(await restarted.status("turn-1")).toEqual(done);
  expect(await restarted.send(nativeThread, "turn-1", "first task", callTool)).toEqual(done);
  expect(prompts).toEqual(["first task", "aborted task", "ambiguous task"]);
});

test("reports an aborted or interrupted turn without an answer", async () => {
  const { work, pi, callTool } = await setup();
  await work.start("attempt");
  // An aborted terminal response is failure, never success on partial text.
  const aborted = await driveTurn(work, pi, {
    id: "turn-4",
    prompt: "aborted task",
    answer: "partial answer",
    aborted: true,
    callTool,
  });
  expect(aborted).toEqual({ id: "turn-4", holder: THREAD, state: "failed" });
  expect(await work.status("turn-4")).toEqual({
    id: "turn-4",
    holder: THREAD,
    state: "failed",
  });

  // While a turn is unresolved its receipt is running, not success; a
  // provider failure records failed with no answer.
  const session = pi.latestSession();
  session.holdNextPrompt();
  const ambiguous = work.send(THREAD, "turn-5", "fifth task", callTool).catch((error) => error);
  await waitFor("held prompt", () => session.prompts.length === 2);
  expect(await work.status("turn-5")).toEqual({
    id: "turn-5",
    holder: THREAD,
    state: "running",
  });
  await session.failHeldPrompt(new Error("provider lost"));
  expect(await ambiguous).toBeInstanceOf(Error);
  expect(await work.status("turn-5")).toEqual({
    id: "turn-5",
    holder: THREAD,
    state: "failed",
  });
});

test.each(["conversation.json", "protected-pi-provider.json"])(
  "refuses dispatch and later status after a failed write to %s",
  async (file) => {
    const { cwd, work, pi, callTool } = await setup();
    await work.start("attempt");
    mkdirSync(join(cwd, file + ".new"));
    await expect(work.send(THREAD, "turn-1", "first task", callTool)).rejects.toThrow("EEXIST");
    await expect(work.status("turn-1")).rejects.toThrow("EEXIST");
    expect(pi.latestSession().prompts).toHaveLength(0);
  },
);

test("isolates a fresh session per assigned item", async () => {
  const assignments = {
    "turn-1": { item: FIRST, seat: "reader" },
    "turn-2": { item: SECOND, seat: "reader" },
  };
  const first = await setup({ assignments });
  await first.work.start("attempt");
  const one = await driveTurn(first.work, first.pi, {
    id: "turn-1",
    prompt: "first item",
    answer: "first item answer",
    callTool: first.callTool,
  });
  expect(one.state).toBe("done");
  const prompts = first.pi.latestSession().prompts.length;
  await expect(first.work.send(THREAD, "turn-2", "second item", first.callTool)).rejects.toThrow(
    "Protected session assignment refused",
  );
  expect(first.pi.latestSession().prompts.length).toBe(prompts);

  // A fresh session for the second item is isolated and serves only that item.
  const second = await setup({ assignments });
  await second.work.start("attempt");
  const two = await driveTurn(second.work, second.pi, {
    id: "turn-2",
    prompt: "second item",
    answer: "second item answer",
    callTool: second.callTool,
  });
  expect(two).toMatchObject({
    id: "turn-2",
    holder: THREAD,
    state: "done",
    answer: "second item answer",
  });
  expect(second.pi.latestSession().prompts).toHaveLength(1);
});
