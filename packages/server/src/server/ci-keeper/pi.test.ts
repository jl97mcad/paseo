import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { PiRpcAgentClient } from "../agent/providers/pi/agent.js";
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
  active: { value: string | null },
): ProtectedPiSource {
  return {
    thread: THREAD,
    role: "reader",
    active: () => active.value,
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
}) {
  const cwd = tempDirectory("protected-pi-cwd-");
  const pi = fakePi(options);
  const transport = createProtectedPiTransport({ logger, cwd, runtime: pi });
  cleanups.push(() => transport.close());
  const active = { value: null as string | null };
  const assignments = options?.assignments ?? {
    "turn-1": { item: FIRST, seat: "reader" },
    "turn-2": { item: SECOND, seat: "reader" },
    "turn-3": { item: FIRST, seat: "reader" },
    "turn-4": { item: SECOND, seat: "reader" },
    "turn-5": { item: FIRST, seat: "reader" },
  };
  const source = binding(assignments, active);
  const calls: ProtectedPiToolCall[] = [];
  const work = protectedPiWork(transport, { source, reads: READS });
  const callTool = async (call: ProtectedPiToolCall) => {
    calls.push(call);
    return "read evidence";
  };
  return { cwd, pi, transport, active, assignments, source, calls, callTool, work };
}

async function driveTurn(
  work: ReturnType<typeof protectedPiWork>,
  pi: FakePi,
  input: {
    id: string;
    prompt: string;
    answer: string;
    callTool: (call: ProtectedPiToolCall) => Promise<string>;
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
    protectedPiWork(profileStub, { source: binding({}, { value: null }), reads: READS }).health(),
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
  const { pi, transport, active, assignments, source, calls, callTool, work } = await setup();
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

  active.value = "turn-1";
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
    },
  });
  expect(first).toEqual({
    id: "turn-1",
    holder: THREAD,
    state: "done",
    answer: "first answer",
  });
  expect(calls).toEqual([
    {
      threadId: THREAD,
      turnId: "turn-1",
      callId: "call-1",
      tool: "company",
      arguments: { read: "status" },
    },
  ]);

  // A different active turn, foreign item, changed role, unknown operation,
  // duplicate call and ended session all refuse without calling the signer.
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
        active.value = "other-turn";
      },
      restore: () => {
        active.value = "turn-2";
      },
    },
    {
      id: "turn-3",
      call: { callId: "foreign-item", arguments: { read: "status" } },
      prepare: () => {
        assignments["turn-3"] = { item: FIRST, seat: "other" };
      },
      restore: () => {
        assignments["turn-3"] = { item: FIRST, seat: "reader" };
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
    active.value = rejection.id;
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
        expect(await expectToolResponse(session, responses)).toEqual({ cancelled: true });
        rejection.restore?.();
      },
    });
    expect(result.state).toBe("done");
    expect(calls).toHaveLength(beforeCalls);
  }

  // Untrusted role is refused before dispatch and during a turn.
  active.value = "turn-6";
  assignments["turn-6"] = { item: SECOND, seat: "reader" };
  source.role = "untrusted";
  await expect(work.send(THREAD, "turn-6", "role refused", callTool)).rejects.toThrow(
    "Protected role refused",
  );
  source.role = "reader";
  const beforeUntrustedPrompt = pi.latestSession().prompts.length;
  const untrusted = await driveTurn(work, pi, {
    id: "turn-6",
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

test("recovers first turn, end, new turn, dropped reply and restart without replay", async () => {
  const { pi, transport: provider, active, assignments, source, calls, callTool } = await setup();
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
  const work = protectedPiWork(transport, { source, reads: READS });

  await work.start("attempt");
  active.value = "turn-1";
  const first = await driveTurn(work, pi, {
    id: "turn-1",
    prompt: "first task",
    answer: "first answer",
    callTool,
  });
  expect(first).toMatchObject({ id: "turn-1", state: "done", answer: "first answer" });

  active.value = "turn-2";
  const second = await driveTurn(work, pi, {
    id: "turn-2",
    prompt: "second task",
    answer: "second answer",
    callTool,
  });
  expect(second).toMatchObject({ id: "turn-2", state: "done", answer: "second answer" });

  drop = true;
  active.value = "turn-3";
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

  const restarted = protectedPiWork(transport, { source, reads: READS });
  expect(await restarted.status("turn-3")).toMatchObject({
    id: "turn-3",
    holder: THREAD,
    state: "done",
    answer: "third answer",
  });
  const replay = await restarted.send(THREAD, "turn-3", "third task", callTool);
  expect(replay).toMatchObject({ id: "turn-3", state: "done", answer: "third answer" });
  expect(pi.latestSession().prompts.length).toBe(promptsAfterDrop);
  expect(turns.filter((turn) => turn === "turn-3")).toHaveLength(1);
  expect(calls).toEqual([]);

  // While a turn is unresolved its receipt is running, not success; a
  // provider failure records failed with no answer.
  active.value = "turn-4";
  assignments["turn-4"] = { item: SECOND, seat: "reader" };
  const session = pi.latestSession();
  session.holdNextPrompt();
  const ambiguous = work.send(THREAD, "turn-4", "fourth task", callTool).catch((error) => error);
  await waitFor("held prompt", () => session.prompts.length === promptsAfterDrop + 1);
  expect(await work.status("turn-4")).toEqual({
    id: "turn-4",
    holder: THREAD,
    state: "running",
  });
  await session.failHeldPrompt(new Error("provider lost"));
  expect(await ambiguous).toBeInstanceOf(Error);
  expect(await work.status("turn-4")).toEqual({
    id: "turn-4",
    holder: THREAD,
    state: "failed",
  });
});
