import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  type PiRuntimeSession,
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
  stateDirectory?: string;
  runtime?: PiRuntime;
  command?: string;
}

const storedPiRecord = z.strictObject({
  id,
  kind: z.enum(["start", "send"]),
  holder: id,
  prompt: text.optional(),
  request: z.string().max(65536).optional(),
  nativeTurnId: id.optional(),
  state: z.enum(["running", "done", "failed"]),
  answer: text.optional(),
});
type StoredPiRecord = z.infer<typeof storedPiRecord>;
const storedPiState = z.strictObject({ records: z.array(storedPiRecord) });

function assertStoredPiRecord(record: StoredPiRecord): void {
  if (
    (record.kind === "start" &&
      (record.prompt !== undefined || record.state !== "done" || record.answer !== undefined)) ||
    (record.kind === "send" &&
      (!record.prompt || (record.state === "done") !== (record.answer !== undefined)))
  ) {
    throw new Error("Protected Pi state refused");
  }
}

function receiptFromRecord(record: StoredPiRecord): ProtectedPiReceipt {
  return record.answer === undefined
    ? { id: record.id, holder: record.holder, state: record.state }
    : {
        id: record.id,
        holder: record.holder,
        state: record.state,
        answer: record.answer,
      };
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

function protectedPiRuntime(
  base: PiRuntime,
  extensionPath: string,
  onRawSession: (session: PiRuntimeSession) => void,
): PiRuntime {
  return {
    async startSession(input: PiStartSessionInput) {
      if (
        input.model !== DIRECT_MODEL ||
        input.thinkingOptionId !== DIRECT_THINKING ||
        input.mcpConfigPath
      ) {
        throw new Error("Protected Pi launch refused");
      }
      const session = await base.startSession({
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
      onRawSession(session);
      return session;
    },
  };
}

function decodeToolRequest(title: string): z.infer<typeof toolRequestPayload> {
  if (!title.startsWith(TOOL_REQUEST_PREFIX)) throw new Error("Protected Pi tool refused");
  const encoded = title.slice(TOOL_REQUEST_PREFIX.length);
  const raw: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  return toolRequestPayload.parse(raw);
}

interface ActiveProtectedPiTurn {
  id: string;
  threadId: string;
  onTool: (call: unknown) => Promise<string>;
  requestIds: Set<string>;
  nativeTurnId?: string;
  failed: boolean;
}

function eventTurnId(event: AgentStreamEvent): string | undefined {
  return "turnId" in event && typeof event.turnId === "string" ? event.turnId : undefined;
}

function trackActiveTurn(
  current: ActiveProtectedPiTurn,
  event: AgentStreamEvent,
  turnId: string | undefined,
): void {
  if (
    event.type !== "turn_started" &&
    event.type !== "turn_canceled" &&
    event.type !== "turn_failed"
  ) {
    return;
  }
  if (turnId && current.nativeTurnId && current.nativeTurnId !== turnId) {
    current.failed = true;
    return;
  }
  if (turnId && !current.nativeTurnId) current.nativeTurnId = turnId;
  if (event.type !== "turn_started") current.failed = true;
}

function permissionAllowed(
  current: ActiveProtectedPiTurn | undefined,
  event: Extract<AgentStreamEvent, { type: "permission_requested" }>,
): boolean {
  if (!current || !event.request.title?.startsWith(TOOL_REQUEST_PREFIX)) return false;
  if (current.requestIds.has(event.request.id)) return false;
  if (typeof event.turnId !== "string" || !id.safeParse(event.turnId).success) return false;
  return current.nativeTurnId === undefined || current.nativeTurnId === event.turnId;
}

async function protectedPiAborted(
  rawSession: PiRuntimeSession | undefined,
  failed: boolean,
  finalText: string,
): Promise<boolean> {
  if (failed || !finalText.trim()) return true;
  if (!rawSession) return true;
  const history = await rawSession.getHistory();
  const last = history.messages.findLast((message) => message.role === "assistant");
  if (!last || last.errorMessage?.trim()) return true;
  const stopReason = last.stopReason?.toLowerCase();
  return stopReason === "aborted" || stopReason === "error";
}

function replayProtectedTurn(
  records: Map<string, StoredPiRecord>,
  key: string,
  request: z.infer<typeof turnParams>,
  promptText: string,
): ProtectedPiReceipt | undefined {
  const existing = records.get(key);
  if (!existing) return undefined;
  if (
    existing.kind !== "send" ||
    existing.holder !== request.threadId ||
    existing.prompt !== promptText
  ) {
    throw new Error("Protected Pi receipt refused");
  }
  if (existing.state === "running") throw new Error("Protected Pi busy");
  return receiptFromRecord(existing);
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
  const stateDirectory = options.stateDirectory ?? options.cwd;
  const statePath = join(stateDirectory, "protected-pi-provider.json");
  const records = new Map<string, StoredPiRecord>();
  let loaded = false;
  let loading: Promise<void> | undefined;
  const load = async () => {
    if (loaded) return;
    loading ??= (async () => {
      try {
        const parsed = storedPiState.parse(JSON.parse(await readFile(statePath, "utf8")));
        for (const record of parsed.records) {
          assertStoredPiRecord(record);
          if (records.has(record.id)) throw new Error("Protected Pi state refused");
          records.set(record.id, record);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      loaded = true;
    })();
    await loading;
  };
  let persistQueue: Promise<void> = Promise.resolve();
  const persist = async () => {
    const snapshot = JSON.stringify({ records: [...records.values()] });
    const previous = persistQueue;
    persistQueue = (async () => {
      await previous;
      await mkdir(stateDirectory, { recursive: true });
      const pending = statePath + ".new";
      await writeFile(pending, snapshot, { mode: 0o600 });
      await rename(pending, statePath);
    })();
    await persistQueue;
  };
  const refresh = async (key: string) => {
    try {
      const parsed = storedPiState.parse(JSON.parse(await readFile(statePath, "utf8")));
      for (const record of parsed.records) {
        assertStoredPiRecord(record);
        const local = records.get(record.id);
        if (
          record.id === key &&
          (!local || (local.state === "running" && record.state !== "running"))
        ) {
          records.set(record.id, record);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };

  let session: PiRpcAgentSession | undefined;
  let rawSession: PiRuntimeSession | undefined;
  let extension: { path: string; cleanup: () => Promise<void> } | undefined;
  let unsubscribe: (() => void) | undefined;
  let active: ActiveProtectedPiTurn | undefined;
  let closed = false;

  const requireSession = () => {
    if (!session || !session.id) throw new Error("Protected Pi unavailable");
    return session;
  };

  const health = async (): Promise<ProtectedPiLive> => {
    await load();
    if (!session) {
      const start = [...records.values()].find((record) => record.kind === "start");
      return {
        provider: DIRECT_PROVIDER,
        profile: DIRECT_PROFILE,
        model: DIRECT_MODEL,
        thinking: DIRECT_THINKING,
        capacity: 1,
        holder: start?.holder ?? null,
        busy: [...records.values()].some((record) => record.state === "running"),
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
    nativeTurnId: string,
  ) => {
    const activeSession = requireSession();
    try {
      const request = decodeToolRequest(title);
      if (
        active !== current ||
        current.nativeTurnId !== nativeTurnId ||
        !current.requestIds.has(requestId)
      ) {
        throw new Error();
      }
      const record = records.get(current.id);
      if (!record || record.kind !== "send") throw new Error();
      if (record.nativeTurnId !== nativeTurnId) {
        record.nativeTurnId = nativeTurnId;
        await persist();
      }
      if (active !== current) throw new Error();
      const answer = await current.onTool({
        threadId: current.threadId,
        turnId: nativeTurnId,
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
    const current = active;
    const activeSession = session;
    const turnId = eventTurnId(event);
    if (current) trackActiveTurn(current, event, turnId);
    if (event.type !== "permission_requested" || !activeSession) return;
    if (!permissionAllowed(current, event)) {
      void activeSession
        .respondToPermission(event.request.id, { behavior: "deny" })
        .catch(() => undefined);
      return;
    }
    current!.nativeTurnId = event.turnId;
    current!.requestIds.add(event.request.id);
    void respondToTool(current!, event.request.id, event.request.title!, event.turnId!);
  };
  return {
    health,
    async status(key: string) {
      id.parse(key);
      await load();
      await refresh(key);
      const record = records.get(key);
      return record ? receiptFromRecord(record) : undefined;
    },
    async start(key: string, params: unknown) {
      if (closed) throw new Error("Protected Pi unavailable");
      id.parse(key);
      await load();
      const parsed = startParams.parse(params);
      const fingerprint = JSON.stringify(parsed);
      const existing = records.get(key);
      if (existing) {
        if (existing.kind !== "start" || existing.request !== fingerprint) {
          throw new Error("Protected Pi receipt refused");
        }
        return receiptFromRecord(existing);
      }
      if (session || [...records.values()].some((record) => record.kind === "start")) {
        throw new Error("Protected Pi unavailable");
      }
      const tool = parsed.dynamicTools[0];
      if (!tool) throw new Error("Protected Pi route refused");
      extension = await protectedPiExtensionFile(tool);
      let written = false;
      try {
        let captured: PiRuntimeSession | undefined;
        const client = new PiRpcAgentClient({
          logger: options.logger,
          runtime: protectedPiRuntime(baseRuntime, extension.path, (value) => {
            captured = value;
          }),
        });
        const created = (await client.createSession(
          protectedPiSessionConfig(options.cwd),
        )) as PiRpcAgentSession;
        session = created;
        rawSession = captured;
        verifyLoadedProtectedPi(await session.getRuntimeInfo());
        const holder = session.id;
        if (!holder || !id.parse(holder)) throw new Error("Protected Pi unavailable");
        unsubscribe = session.subscribe(handleEvent);
        const record: StoredPiRecord = {
          id: key,
          kind: "start",
          holder,
          request: fingerprint,
          state: "done",
        };
        records.set(key, record);
        written = true;
        await persist();
        return receiptFromRecord(record);
      } catch (error) {
        if (written) records.delete(key);
        await session?.close().catch(() => undefined);
        session = undefined;
        rawSession = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
        await extension.cleanup();
        extension = undefined;
        throw error;
      }
    },
    async turn(key: string, params: unknown, onTool: (call: unknown) => Promise<string>) {
      if (closed) throw new Error("Protected Pi unavailable");
      const parsed = id.parse(key);
      await load();
      const request = turnParams.parse(params);
      const promptText = request.input[0].text;
      const replay = replayProtectedTurn(records, parsed, request, promptText);
      if (replay) return replay;
      const activeSession = requireSession();
      if (active || request.threadId !== activeSession.id) {
        throw new Error("Protected Pi unavailable");
      }
      if ([...records.values()].some((record) => record.state === "running")) {
        throw new Error("Protected Pi busy");
      }
      const current = {
        id: parsed,
        threadId: request.threadId,
        onTool,
        requestIds: new Set<string>(),
        nativeTurnId: undefined as string | undefined,
        failed: false,
      };
      active = current;
      const record: StoredPiRecord = {
        id: parsed,
        kind: "send",
        holder: request.threadId,
        prompt: promptText,
        state: "running",
      };
      records.set(parsed, record);
      try {
        await persist();
        verifyLoadedProtectedPi(await activeSession.getRuntimeInfo());
        const result = await activeSession.run(promptText, { clientMessageId: parsed });
        if (active !== current) throw new Error("Protected Pi unavailable");
        active = undefined;
        verifyLoadedProtectedPi(await activeSession.getRuntimeInfo());
        const aborted = await protectedPiAborted(rawSession, current.failed, result.finalText);
        if (aborted) {
          const failed: StoredPiRecord = { ...record, state: "failed" };
          records.set(parsed, failed);
          await persist();
          return receiptFromRecord(failed);
        }
        const done: StoredPiRecord = {
          ...record,
          state: "done",
          answer: text.parse(result.finalText.trim()),
        };
        records.set(parsed, done);
        await persist();
        return receiptFromRecord(done);
      } catch (error) {
        if (active === current) active = undefined;
        if (records.get(parsed)?.state === "running") {
          records.set(parsed, { ...record, state: "failed" });
          await persist().catch(() => undefined);
        }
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
      rawSession = undefined;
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
  directory?: string;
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

const attemptRecord = z.strictObject({
  id,
  kind: z.enum(["start", "send"]),
  prompt: text.optional(),
  item: uuid.optional(),
  seat: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  nativeTurnId: id.optional(),
  at: z.iso.datetime(),
  result: protectedPiReceipt.optional(),
});
type AttemptRecord = z.infer<typeof attemptRecord>;
const workJournal = z.strictObject({ attempts: z.array(attemptRecord) });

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

function validProtectedPiRowShape(index: number, row: AttemptRecord, count: number): boolean {
  if ((index === 0) !== (row.kind === "start")) return false;
  if ((row.kind === "start") !== (row.prompt === undefined)) return false;
  if (!row.role) return false;
  if (row.kind === "start" && (row.item !== undefined || row.seat !== undefined)) return false;
  return !(row.kind === "send" && (!row.item || !row.seat || index === 0 || index >= count));
}

function validProtectedPiRowResult(
  index: number,
  row: AttemptRecord,
  count: number,
  boundThread: string,
): boolean {
  if (row.result && row.result.id !== row.id) return false;
  if (row.result && row.result.holder !== boundThread) return false;
  return !(index < count - 1 && (!row.result || row.result.state === "running"));
}

function validProtectedPiSessionBinding(
  row: AttemptRecord,
  firstSend: AttemptRecord | undefined,
): boolean {
  if (row.kind !== "send" || !firstSend) return true;
  return firstSend.item === row.item && firstSend.seat === row.seat && firstSend.role === row.role;
}

function validateProtectedPiHistory(
  loaded: z.infer<typeof workJournal>,
  boundThread: string,
): AttemptRecord[] {
  const seen = new Set<string>();
  let firstSend: AttemptRecord | undefined;
  for (const [index, row] of loaded.attempts.entries()) {
    if (
      seen.has(row.id) ||
      !validProtectedPiRowShape(index, row, loaded.attempts.length) ||
      !validProtectedPiRowResult(index, row, loaded.attempts.length, boundThread) ||
      !validProtectedPiSessionBinding(row, firstSend)
    ) {
      throw new Error("Invalid protected Pi history");
    }
    if (row.kind === "send" && !firstSend) firstSend = row;
    seen.add(row.id);
  }
  return loaded.attempts;
}

export function protectedPiWork(
  transport: ProtectedPiTransport,
  options: ProtectedPiWorkOptions,
): ProtectedPiWork {
  const route = protectedPiRoute(options.selection);
  const { source, reads } = options;
  const boundThread = id.parse(source.thread);
  const journalPath = options.directory ? join(options.directory, "conversation.json") : undefined;
  let attempts: AttemptRecord[] = [];
  let launchRole: string | undefined;
  let journalLoaded = false;
  let journalLoading: Promise<void> | undefined;
  const loadJournal = async () => {
    if (journalLoaded || !journalPath) return;
    journalLoading ??= (async () => {
      try {
        const loaded = workJournal.parse(JSON.parse(await readFile(journalPath, "utf8")));
        attempts = validateProtectedPiHistory(loaded, boundThread);
        launchRole = attempts.find((row) => row.kind === "start")?.role;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      journalLoaded = true;
    })();
    await journalLoading;
  };
  let persistQueue: Promise<void> = Promise.resolve();
  const saveJournal = async () => {
    if (!journalPath) return;
    const snapshot = JSON.stringify({ attempts });
    const previous = persistQueue;
    persistQueue = (async () => {
      await previous;
      await mkdir(dirname(journalPath), { recursive: true });
      const pending = journalPath + ".new";
      await writeFile(pending, snapshot, { mode: 0o600 });
      await rename(pending, journalPath);
    })();
    await persistQueue;
  };

  let dispatching = false;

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

  const bindTurn = (turn: string, role: string): BoundTurn => {
    const sourceRole = trustedRole(source, reads);
    if (sourceRole !== role) throw new Error("Protected role changed");
    const assignmentResult = assignment.safeParse(source.assignment(turn));
    if (!assignmentResult.success || assignmentResult.data.seat !== role) {
      throw new Error("Protected assignment refused");
    }
    return { role, item: assignmentResult.data.item, seat: assignmentResult.data.seat };
  };

  const reconcile = async (
    raw: unknown,
    expectedId: string,
    expectedHolder: string,
    kind: "start" | "send",
  ): Promise<ProtectedPiReceipt> => {
    const result = protectedPiReceipt.parse(raw);
    const hasAnswer = result.answer !== undefined;
    if (
      result.id !== expectedId ||
      result.holder !== expectedHolder ||
      (kind === "start" && (result.state !== "done" || hasAnswer)) ||
      (kind === "send" &&
        ((result.state === "running" && hasAnswer) ||
          (result.state === "done" && !hasAnswer) ||
          (result.state === "failed" && hasAnswer)))
    ) {
      throw new Error("Protected Pi receipt refused");
    }
    if (kind === "send" && result.state === "running") {
      // A running delivery is still bound to the live session, not a result.
    } else {
      await live(result.holder);
    }
    return result;
  };

  const statusOf = async (key: string): Promise<ProtectedPiReceipt | undefined> => {
    const delivery = id.parse(key);
    const attempt = attempts.find((row) => row.id === delivery);
    if (!attempt) {
      const raw = await transport.status(delivery);
      if (raw === undefined || raw === null) return undefined;
      return await reconcile(raw, delivery, boundThread, "send");
    }
    if (!attempt.role || trustedRole(source, reads) !== attempt.role) {
      throw new Error("Protected role changed");
    }
    if (attempt.result && attempt.result.state !== "running") {
      return await reconcile(attempt.result, attempt.id, boundThread, attempt.kind);
    }
    const raw = await transport.status(delivery);
    if (raw === undefined || raw === null) throw new Error("Protected Pi receipt refused");
    const result = await reconcile(raw, delivery, boundThread, attempt.kind);
    attempt.result = result;
    await saveJournal();
    return result;
  };

  return {
    async health() {
      await loadJournal();
      return live();
    },
    async start(key: string) {
      await loadJournal();
      const parsedKey = id.parse(key);
      const role = trustedRole(source, reads);
      const existing = attempts.find((row) => row.id === parsedKey);
      if (existing) {
        if (existing.kind !== "start" || existing.role !== role) {
          throw new Error("Protected Pi receipt refused");
        }
        return (await statusOf(parsedKey))!;
      }
      if (launchRole !== undefined || attempts.length > 0) {
        throw new Error("Protected Pi already started");
      }
      if (dispatching) throw new Error("Protected Pi busy");
      dispatching = true;
      const attempt: AttemptRecord = {
        id: parsedKey,
        kind: "start",
        role,
        at: new Date().toISOString(),
      };
      try {
        const before = await live(null);
        if (before.busy) throw new Error("Protected Pi busy");
        launchRole = role;
        attempts.push(attempt);
        await saveJournal();
        const started = await transport.start(parsedKey, {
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
        const result = await reconcile(started, parsedKey, boundThread, "start");
        attempt.result = result;
        await saveJournal();
        return result;
      } finally {
        dispatching = false;
      }
    },
    async send(holder: string, key: string, prompt: string, callTool) {
      await loadJournal();
      const delivery = id.parse(key);
      const thread = id.parse(holder);
      if (thread !== boundThread) throw new Error("Protected thread refused");
      const promptText = text.parse(prompt);
      if (!launchRole) throw new Error("Protected Pi launch role missing");
      const role = launchRole;
      const existing = attempts.find((row) => row.id === delivery);
      if (existing) {
        if (existing.kind !== "send" || existing.prompt !== promptText || existing.role !== role) {
          throw new Error("Protected Pi receipt refused");
        }
        if (dispatching && (!existing.result || existing.result.state === "running")) {
          throw new Error("Protected Pi busy");
        }
        const current = bindTurn(delivery, role);
        if (current.item !== existing.item || current.seat !== existing.seat) {
          throw new Error("Protected assignment changed");
        }
        return (await statusOf(delivery))!;
      }
      if (dispatching) throw new Error("Protected Pi busy");
      if (attempts.some((row) => !row.result || row.result.state === "running")) {
        throw new Error("Protected Pi attempt unresolved");
      }
      dispatching = true;
      let attempt: AttemptRecord | undefined;
      try {
        const bound = bindTurn(delivery, role);
        const firstSend = attempts.find((row) => row.kind === "send");
        if (
          firstSend &&
          (firstSend.item !== bound.item ||
            firstSend.seat !== bound.seat ||
            firstSend.role !== bound.role)
        ) {
          throw new Error("Protected session assignment refused");
        }
        const before = await live(thread);
        if (before.busy) throw new Error("Protected Pi busy");
        attempt = {
          id: delivery,
          kind: "send",
          prompt: promptText,
          item: bound.item,
          seat: bound.seat,
          role: bound.role,
          at: new Date().toISOString(),
        };
        attempts.push(attempt);
        await saveJournal();
        const used = new Set<string>();
        const result = await transport.turn(
          delivery,
          { threadId: thread, input: [{ type: "text", text: promptText }] },
          async (raw) => {
            const call = toolCall.parse(raw);
            if (
              call.threadId !== boundThread ||
              call.tool !== COMPANY_TOOL ||
              source.active() !== call.turnId ||
              used.has(call.callId) ||
              used.size >= 30
            ) {
              throw new Error("Protected tool refused");
            }
            if (trustedRole(source, reads) !== role) {
              throw new Error("Protected role changed");
            }
            const current = bindTurn(delivery, role);
            if (
              current.role !== attempt!.role ||
              current.item !== attempt!.item ||
              current.seat !== attempt!.seat
            ) {
              throw new Error("Protected assignment changed");
            }
            const args = validateRead(role, reads, call.arguments);
            used.add(call.callId);
            const answer = await callTool({
              threadId: call.threadId,
              turnId: call.turnId,
              callId: call.callId,
              tool: call.tool,
              arguments: args,
            });
            if (
              source.active() !== call.turnId ||
              typeof answer !== "string" ||
              Buffer.byteLength(answer) > 262144
            ) {
              throw new Error("Protected tool refused");
            }
            if (trustedRole(source, reads) !== role) {
              throw new Error("Protected role changed");
            }
            const after = bindTurn(delivery, role);
            if (
              after.role !== current.role ||
              after.item !== current.item ||
              after.seat !== current.seat
            ) {
              throw new Error("Protected assignment changed");
            }
            return answer;
          },
        );
        const receipt = await reconcile(result, delivery, thread, "send");
        attempt.result = receipt;
        await saveJournal();
        return receipt;
      } finally {
        dispatching = false;
      }
    },
    async status(key: string) {
      await loadJournal();
      return statusOf(key);
    },
  };
}
