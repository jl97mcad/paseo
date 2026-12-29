import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import {
  type AgentRuntimeInfo,
  type AgentSessionConfig,
  type AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { resolveRequiredProviderModel } from "../agent/mcp-shared.js";
import { PiRpcAgentClient, type PiRpcAgentSession } from "../agent/providers/pi/agent.js";
import { PiCliRuntime } from "../agent/providers/pi/cli-runtime.js";
import {
  buildPiLaunch,
  type PiRuntime,
  type PiStartSessionInput,
} from "../agent/providers/pi/runtime.js";

const DIRECT_PROVIDER = "pi";
const DIRECT_MODEL = "deepseek/deepseek-flash";
const DIRECT_THINKING = "low";
const DIRECT_PROFILE = "direct";
const COMPANY_TOOL = "company";
export const PROTECTED_PI_TOOL_PREFIX = "PASEO_PROTECTED_TOOL ";
const TOOL_REQUEST_PREFIX = PROTECTED_PI_TOOL_PREFIX;

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const text = z.string().trim().min(1).max(8192);

export const protectedPiReceipt = z.strictObject({
  id,
  holder: id,
  state: z.enum(["running", "done", "failed"]),
  answer: text.optional(),
});
export type ProtectedPiReceipt = z.infer<typeof protectedPiReceipt>;

export const protectedPiLive = z.strictObject({
  provider: z.literal(DIRECT_PROVIDER),
  profile: z.literal(DIRECT_PROFILE),
  model: z.literal(DIRECT_MODEL),
  thinking: z.literal(DIRECT_THINKING),
  capacity: z.literal(1),
  holder: id.nullable(),
  busy: z.boolean(),
});
export type ProtectedPiLive = z.infer<typeof protectedPiLive>;

export interface ProtectedPiRoute {
  provider: typeof DIRECT_PROVIDER;
  profile: typeof DIRECT_PROFILE;
  model: typeof DIRECT_MODEL;
  thinking: typeof DIRECT_THINKING;
}

interface ProviderDefinitionLike {
  derivedFromProviderId?: string | null;
  enabled?: boolean;
}

export interface ProtectedPiSelection {
  selection?: string;
  thinking?: string;
  definitions?: Readonly<Record<string, ProviderDefinitionLike>>;
  cwd?: string;
}

// Uses Paseo's provider/model split and Pi's launch builder so a protected turn
// cannot select a derived profile, an alternate route, or a different thinking level.
export function protectedPiRoute(input: ProtectedPiSelection = {}): ProtectedPiRoute {
  const selection = input.selection ?? `${DIRECT_PROVIDER}/${DIRECT_MODEL}`;
  const thinking = input.thinking ?? DIRECT_THINKING;
  const parsed = resolveRequiredProviderModel(selection);
  if (
    parsed.provider !== DIRECT_PROVIDER ||
    parsed.model !== DIRECT_MODEL ||
    thinking !== DIRECT_THINKING
  ) {
    throw new Error("Protected Pi route refused");
  }
  if (input.definitions) {
    const definition = input.definitions[parsed.provider];
    if (
      !definition ||
      definition.enabled === false ||
      (definition.derivedFromProviderId ?? null) !== null
    ) {
      throw new Error("Protected Pi route refused");
    }
  }
  const launch = buildPiLaunch({
    command: ["pi"],
    session: {
      cwd: input.cwd ?? ".",
      model: parsed.model,
      thinkingOptionId: thinking,
    },
  });
  if (launch.model !== DIRECT_MODEL || launch.thinkingOptionId !== DIRECT_THINKING) {
    throw new Error("Protected Pi route refused");
  }
  return {
    provider: DIRECT_PROVIDER,
    profile: DIRECT_PROFILE,
    model: DIRECT_MODEL,
    thinking: DIRECT_THINKING,
  };
}

export function protectedPiSessionConfig(cwd: string): AgentSessionConfig {
  const route = protectedPiRoute({ cwd });
  return {
    provider: route.provider,
    cwd,
    model: route.model,
    thinkingOptionId: route.thinking,
    internal: true,
    mcpServers: {},
  };
}

export function verifyLoadedProtectedPi(info: AgentRuntimeInfo): void {
  if (
    info.provider !== DIRECT_PROVIDER ||
    info.model !== DIRECT_MODEL ||
    info.thinkingOptionId !== DIRECT_THINKING
  ) {
    throw new Error("Protected Pi loaded route refused");
  }
}

export interface ProtectedPiTransport {
  health(): Promise<unknown>;
  status(id: string): Promise<unknown>;
  start(
    id: string,
    params: {
      provider: "pi";
      profile: "direct";
      model: "deepseek/deepseek-flash";
      thinking: "low";
      approvalPolicy: "never";
      sandbox: "read-only";
      dynamicTools: Array<{
        name: string;
        description: string;
        inputSchema: unknown;
      }>;
    },
  ): Promise<unknown>;
  turn(
    id: string,
    params: {
      threadId: string;
      input: [{ type: "text"; text: string }];
    },
    onTool: (call: unknown) => Promise<string>,
  ): Promise<unknown>;
}

const startParams = z.strictObject({
  provider: z.literal(DIRECT_PROVIDER),
  profile: z.literal(DIRECT_PROFILE),
  model: z.literal(DIRECT_MODEL),
  thinking: z.literal(DIRECT_THINKING),
  approvalPolicy: z.literal("never"),
  sandbox: z.literal("read-only"),
  dynamicTools: z
    .array(
      z.strictObject({
        name: id,
        description: z.string().trim().min(1).max(500),
        inputSchema: z.unknown(),
      }),
    )
    .length(1),
});

const turnParams = z.strictObject({
  threadId: id,
  input: z.tuple([
    z.strictObject({
      type: z.literal("text"),
      text,
    }),
  ]),
});

const toolRequestPayload = z.strictObject({
  tool: id,
  callId: id,
  arguments: z.unknown(),
});

const toolCall = z.strictObject({
  threadId: id,
  turnId: id,
  callId: id,
  tool: id,
  arguments: z.unknown(),
});
export type ProtectedPiToolCall = z.infer<typeof toolCall>;

export interface ProtectedPiTransportOptions {
  logger: Logger;
  cwd: string;
  runtime?: PiRuntime;
  command?: string;
}

async function protectedPiExtensionFile(tool: {
  name: string;
  description: string;
  inputSchema: unknown;
}): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-protected-pi-"));
  const path = join(directory, "protected-tool.mjs");
  const config = JSON.stringify({
    tool,
    requestPrefix: TOOL_REQUEST_PREFIX,
    expectedSelector: DIRECT_MODEL,
  });
  await writeFile(
    path,
    `
const config = ${config};

function selector(model) {
  return model ? \`\${model.provider}/\${model.id}\` : "";
}

function encode(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export default function protectedTool(pi) {
  function requireRoute(model, ctx) {
    if (selector(model) !== config.expectedSelector) {
      ctx?.abort?.();
      return false;
    }
    return true;
  }

  pi.on("session_start", async (_event, ctx) => {
    pi.setActiveTools([config.tool.name]);
    requireRoute(ctx.model, ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    requireRoute(event.model, ctx);
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (selector(ctx.model) === config.expectedSelector) return undefined;
    ctx?.abort?.();
    return { ...event.payload, model: "refused-protected-pi-route" };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName === config.tool.name) {
      requireRoute(ctx.model, ctx);
      return undefined;
    }
    return { block: true, reason: "outside protected turn" };
  });

  pi.registerTool({
    name: config.tool.name,
    label: config.tool.name,
    description: config.tool.description,
    parameters: config.tool.inputSchema,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!requireRoute(ctx.model, ctx)) throw new Error("Protected Pi route refused");
      const answer = await ctx.ui.input(
        config.requestPrefix + encode({ tool: config.tool.name, callId: toolCallId, arguments: params }),
      );
      if (answer === undefined) throw new Error("Protected tool refused");
      return { content: [{ type: "text", text: answer }], details: undefined };
    },
  });
}
`.trimStart(),
    { encoding: "utf8", mode: 0o600 },
  );
  return {
    path,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

function protectedPiRuntime(base: PiRuntime, extensionPath: string): PiRuntime {
  return {
    async startSession(input: PiStartSessionInput) {
      if (
        input.model !== DIRECT_MODEL ||
        input.thinkingOptionId !== DIRECT_THINKING ||
        input.mcpConfigPath
      ) {
        throw new Error("Protected Pi launch refused");
      }
      return base.startSession({
        ...input,
        model: DIRECT_MODEL,
        thinkingOptionId: DIRECT_THINKING,
        noSession: true,
        mcpConfigPath: undefined,
        extensionPaths: [extensionPath],
        extraArgs: [
          "--no-extensions",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-themes",
          "--no-builtin-tools",
        ],
      });
    },
  };
}

function decodeToolRequest(title: string): z.infer<typeof toolRequestPayload> {
  if (!title.startsWith(TOOL_REQUEST_PREFIX)) throw new Error("Protected Pi tool refused");
  const encoded = title.slice(TOOL_REQUEST_PREFIX.length);
  const raw: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  return toolRequestPayload.parse(raw);
}

export function createProtectedPiTransport(
  options: ProtectedPiTransportOptions,
): ProtectedPiTransport & { close(): Promise<void> } {
  const baseRuntime =
    options.runtime ??
    new PiCliRuntime({
      logger: options.logger,
      command: [options.command ?? process.env.PI_COMMAND ?? "pi"],
    });
  const receipts = new Map<string, ProtectedPiReceipt>();
  let session: PiRpcAgentSession | undefined;
  let extension: { path: string; cleanup: () => Promise<void> } | undefined;
  let unsubscribe: (() => void) | undefined;
  let active:
    | {
        id: string;
        threadId: string;
        onTool: (call: unknown) => Promise<string>;
        requestIds: Set<string>;
      }
    | undefined;
  let closed = false;

  const requireSession = () => {
    if (!session || !session.id) throw new Error("Protected Pi unavailable");
    return session;
  };

  const health = async (): Promise<ProtectedPiLive> => {
    if (!session) {
      return {
        provider: DIRECT_PROVIDER,
        profile: DIRECT_PROFILE,
        model: DIRECT_MODEL,
        thinking: DIRECT_THINKING,
        capacity: 1,
        holder: null,
        busy: false,
      };
    }
    verifyLoadedProtectedPi(await session.getRuntimeInfo());
    const holder = session.id;
    if (!holder || !id.safeParse(holder).success) {
      throw new Error("Protected Pi unavailable");
    }
    return {
      provider: DIRECT_PROVIDER,
      profile: DIRECT_PROFILE,
      model: DIRECT_MODEL,
      thinking: DIRECT_THINKING,
      capacity: 1,
      holder,
      busy: active !== undefined,
    };
  };

  const respondToTool = async (
    current: NonNullable<typeof active>,
    requestId: string,
    title: string,
  ) => {
    const activeSession = requireSession();
    try {
      const request = decodeToolRequest(title);
      if (active !== current || !current.requestIds.has(requestId)) throw new Error();
      const answer = await current.onTool({
        threadId: current.threadId,
        turnId: current.id,
        callId: request.callId,
        tool: request.tool,
        arguments: request.arguments,
      });
      if (active !== current) throw new Error();
      await activeSession.respondToPermission(requestId, {
        behavior: "allow",
        updatedInput: { answers: { Response: answer } },
      });
    } catch {
      await activeSession
        .respondToPermission(requestId, { behavior: "deny" })
        .catch(() => undefined);
    }
  };

  const handleEvent = (event: AgentStreamEvent) => {
    if (event.type !== "permission_requested") return;
    const title = event.request.title;
    const current = active;
    const activeSession = session;
    if (!activeSession || !title?.startsWith(TOOL_REQUEST_PREFIX)) return;
    if (!current || current.requestIds.has(event.request.id)) {
      void activeSession
        .respondToPermission(event.request.id, { behavior: "deny" })
        .catch(() => undefined);
      return;
    }
    current.requestIds.add(event.request.id);
    void respondToTool(current, event.request.id, title);
  };

  return {
    health,
    async status(key: string) {
      id.parse(key);
      return receipts.get(key);
    },
    async start(key: string, params: unknown) {
      if (closed || session) throw new Error("Protected Pi unavailable");
      id.parse(key);
      const parsed = startParams.parse(params);
      const tool = parsed.dynamicTools[0];
      if (!tool) throw new Error("Protected Pi route refused");
      extension = await protectedPiExtensionFile(tool);
      try {
        const client = new PiRpcAgentClient({
          logger: options.logger,
          runtime: protectedPiRuntime(baseRuntime, extension.path),
        });
        const created = (await client.createSession(
          protectedPiSessionConfig(options.cwd),
        )) as PiRpcAgentSession;
        session = created;
        verifyLoadedProtectedPi(await session.getRuntimeInfo());
        const holder = session.id;
        if (!holder || !id.parse(holder)) throw new Error("Protected Pi unavailable");
        unsubscribe = session.subscribe(handleEvent);
        const result: ProtectedPiReceipt = { id: key, holder, state: "done" };
        receipts.set(key, result);
        return result;
      } catch (error) {
        await session?.close().catch(() => undefined);
        session = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
        await extension.cleanup();
        extension = undefined;
        throw error;
      }
    },
    async turn(key: string, params: unknown, onTool: (call: unknown) => Promise<string>) {
      if (closed) throw new Error("Protected Pi unavailable");
      const activeSession = requireSession();
      const parsed = id.parse(key);
      const request = turnParams.parse(params);
      if (active || request.threadId !== activeSession.id) {
        throw new Error("Protected Pi unavailable");
      }
      verifyLoadedProtectedPi(await activeSession.getRuntimeInfo());
      const current = {
        id: parsed,
        threadId: request.threadId,
        onTool,
        requestIds: new Set<string>(),
      };
      active = current;
      receipts.set(parsed, {
        id: parsed,
        holder: request.threadId,
        state: "running",
      });
      try {
        const result = await activeSession.run(request.input[0].text, {
          clientMessageId: parsed,
        });
        if (active !== current) throw new Error("Protected Pi unavailable");
        active = undefined;
        verifyLoadedProtectedPi(await activeSession.getRuntimeInfo());
        const answer = result.finalText.trim();
        if (!answer) {
          const failed: ProtectedPiReceipt = {
            id: parsed,
            holder: request.threadId,
            state: "failed",
          };
          receipts.set(parsed, failed);
          return failed;
        }
        const done: ProtectedPiReceipt = {
          id: parsed,
          holder: request.threadId,
          state: "done",
          answer: text.parse(answer),
        };
        receipts.set(parsed, done);
        return done;
      } catch (error) {
        if (active === current) active = undefined;
        const failed: ProtectedPiReceipt = {
          id: parsed,
          holder: request.threadId,
          state: "failed",
        };
        receipts.set(parsed, failed);
        throw error;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      active = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
      await session?.close().catch(() => undefined);
      session = undefined;
      await extension?.cleanup();
      extension = undefined;
    },
  };
}

export interface ProtectedPiSource {
  thread: string;
  role: string | null;
  active(): string | null;
  assignment(turn: string): unknown;
}

export interface ProtectedPiRead {
  numbered?: boolean;
}

export type ProtectedPiReads = Readonly<Record<string, Readonly<Record<string, ProtectedPiRead>>>>;

export interface ProtectedPiWorkOptions {
  source: ProtectedPiSource;
  reads: ProtectedPiReads;
  selection?: ProtectedPiSelection;
}

interface BoundTurn {
  role: string;
  item: string;
  seat: string;
}

const assignment = z.strictObject({
  item: uuid,
  seat: z.string().min(1),
});

function trustedRole(source: ProtectedPiSource, reads: ProtectedPiReads): string {
  const role = source.role;
  if (typeof role !== "string" || !reads[role]) {
    throw new Error("Protected role refused");
  }
  return role;
}

function toolSchema(role: string, reads: ProtectedPiReads) {
  const names = Object.keys(reads[role] ?? {});
  if (names.length === 0) throw new Error("Protected read refused");
  return {
    type: "object",
    additionalProperties: false,
    required: ["read"],
    properties: {
      read: { type: "string", enum: names },
      number: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    },
  };
}

function validateRead(
  role: string,
  reads: ProtectedPiReads,
  input: unknown,
): { read: string; number?: number } {
  const table = reads[role];
  if (!table) throw new Error("Protected read refused");
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Protected read refused");
  }
  const record = input as Record<string, unknown>;
  const name = record.read;
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(table, name)) {
    throw new Error("Protected read refused");
  }
  const numbered = table[name]?.numbered === true;
  const keys = Object.keys(record);
  if (
    !keys.includes("read") ||
    keys.some((key) => key !== "read" && !(key === "number" && numbered))
  ) {
    throw new Error("Protected read refused");
  }
  if (!numbered) {
    return { read: name };
  }
  const value = record.number;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("Protected read refused");
  }
  return { read: name, number: value };
}

export interface ProtectedPiWork {
  health(): Promise<ProtectedPiLive>;
  start(id: string): Promise<ProtectedPiReceipt>;
  send(
    holder: string,
    id: string,
    prompt: string,
    callTool: (call: ProtectedPiToolCall) => Promise<string>,
  ): Promise<ProtectedPiReceipt>;
  status(id: string): Promise<ProtectedPiReceipt | undefined>;
}

export function protectedPiWork(
  transport: ProtectedPiTransport,
  options: ProtectedPiWorkOptions,
): ProtectedPiWork {
  const route = protectedPiRoute(options.selection);
  const { source, reads } = options;
  const boundThread = id.parse(source.thread);

  const live = async (expectedHolder?: string | null): Promise<ProtectedPiLive> => {
    const current = protectedPiLive.parse(await transport.health());
    if (
      current.provider !== route.provider ||
      current.profile !== route.profile ||
      current.model !== route.model ||
      current.thinking !== route.thinking ||
      current.capacity !== 1 ||
      (current.holder !== null && current.holder !== boundThread) ||
      (expectedHolder !== undefined && current.holder !== expectedHolder)
    ) {
      throw new Error("Protected Pi live route refused");
    }
    return current;
  };

  const bindTurn = (turn: string): BoundTurn => {
    const role = trustedRole(source, reads);
    const assignmentResult = assignment.safeParse(source.assignment(turn));
    if (!assignmentResult.success || assignmentResult.data.seat !== role) {
      throw new Error("Protected assignment refused");
    }
    return { role, item: assignmentResult.data.item, seat: assignmentResult.data.seat };
  };

  const reconcile = async (
    raw: unknown,
    expectedHolder: string,
    kind: "start" | "send",
  ): Promise<ProtectedPiReceipt> => {
    const result = protectedPiReceipt.parse(raw);
    if (
      result.holder !== expectedHolder ||
      (kind === "start" && (result.state !== "done" || result.answer !== undefined)) ||
      (kind === "send" &&
        (result.state === "running" || (result.state === "done") !== (result.answer !== undefined)))
    ) {
      throw new Error("Protected Pi receipt refused");
    }
    await live(result.holder);
    return result;
  };

  const statusOf = async (key: string): Promise<ProtectedPiReceipt | undefined> => {
    const delivery = id.parse(key);
    const raw = await transport.status(delivery);
    if (raw === undefined || raw === null) return undefined;
    const result = protectedPiReceipt.parse(raw);
    if (
      result.id !== delivery ||
      result.holder !== boundThread ||
      (result.state === "running" && result.answer !== undefined)
    ) {
      throw new Error("Protected Pi receipt refused");
    }
    await live(result.holder);
    return result;
  };

  return {
    async health() {
      return live();
    },
    async start(key: string) {
      id.parse(key);
      const role = trustedRole(source, reads);
      const before = await live(null);
      if (before.busy) throw new Error("Protected Pi busy");
      const started = await transport.start(key, {
        provider: route.provider,
        profile: route.profile,
        model: route.model,
        thinking: route.thinking,
        approvalPolicy: "never",
        sandbox: "read-only",
        dynamicTools: [
          {
            name: COMPANY_TOOL,
            description: "Read the fixed source assigned to this protected turn",
            inputSchema: toolSchema(role, reads),
          },
        ],
      });
      return reconcile(started, boundThread, "start");
    },
    async send(holder: string, key: string, prompt: string, callTool) {
      const delivery = id.parse(key);
      const thread = id.parse(holder);
      if (thread !== boundThread) throw new Error("Protected thread refused");
      text.parse(prompt);
      const existing = await statusOf(delivery);
      if (existing) {
        if (existing.holder !== thread) throw new Error("Protected receipt refused");
        return existing;
      }
      const initial = bindTurn(delivery);
      const before = await live(thread);
      if (before.busy) throw new Error("Protected Pi busy");
      const used = new Set<string>();
      const result = await transport.turn(
        delivery,
        { threadId: thread, input: [{ type: "text", text: prompt }] },
        async (raw) => {
          const call = toolCall.parse(raw);
          if (
            call.threadId !== boundThread ||
            call.turnId !== delivery ||
            call.tool !== COMPANY_TOOL ||
            source.active() !== delivery ||
            used.has(call.callId) ||
            used.size >= 30
          ) {
            throw new Error("Protected tool refused");
          }
          const current = bindTurn(delivery);
          if (current.role !== initial.role || current.item !== initial.item) {
            throw new Error("Protected assignment changed");
          }
          const args = validateRead(current.role, reads, call.arguments);
          used.add(call.callId);
          const answer = await callTool({
            threadId: call.threadId,
            turnId: call.turnId,
            callId: call.callId,
            tool: call.tool,
            arguments: args,
          });
          if (
            source.active() !== delivery ||
            typeof answer !== "string" ||
            Buffer.byteLength(answer) > 262144
          ) {
            throw new Error("Protected tool refused");
          }
          const after = bindTurn(delivery);
          if (after.role !== current.role || after.item !== current.item) {
            throw new Error("Protected assignment changed");
          }
          return answer;
        },
      );
      return reconcile(result, thread, "send");
    },
    status: statusOf,
  };
}
