import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import {
  isPiAgentSessionEvent,
  PiRpcAgentClient,
  type PiRpcAgentSession,
} from "../agent/providers/pi/agent.js";
import type { PiRuntime, PiRuntimeSession } from "../agent/providers/pi/runtime.js";

export const PROTECTED_PI_ROUTE = {
  provider: "pi",
  model: "deepseek/deepseek-flash",
  thinking: "low",
} as const;
export const PROTECTED_PI_PROFILE = "direct";
/** The most characters of a message to the seat, and of its answer. */
export const PROTECTED_PI_MESSAGE_LIMIT = 8192;
export const PROTECTED_PI_TOOL = "source";
export const PROTECTED_PI_TOOL_PREFIX = "PASEO_PROTECTED_TOOL ";

/** Said after the seat's brief, which may ask for tools that this turn does not have. */
const ONE_TOOL = [
  `Your only tool is ${PROTECTED_PI_TOOL}, which reads. You have no shell, no files and no other tool, whatever the text above says.`,
  `Your last message is the answer that the asker gets, at most ${PROTECTED_PI_MESSAGE_LIMIT} characters.`,
  "Say plainly what you could not read.",
].join(" ");

export interface ProtectedPiCall {
  callId: string;
  /** The id that Pi's side gave this turn. */
  piTurn: string;
  input: unknown;
}

export interface ProtectedPiTurn {
  logger: Logger;
  runtime: PiRuntime;
  brief: string;
  prompt: string;
  tool: { description: string; inputSchema: unknown };
  /** Ends the turn and its process, also one that hangs. */
  signal: AbortSignal;
  /** One call of the tool. A call that throws is refused. */
  read(call: ProtectedPiCall): Promise<string>;
}

const toolRequest = z.strictObject({ callId: z.string().min(1).max(512), input: z.unknown() });

// The extension is the whole of what the turn gets: it sets the system prompt and the one tool.
function extensionSource(turn: ProtectedPiTurn): string {
  const config = JSON.stringify({
    name: PROTECTED_PI_TOOL,
    description: turn.tool.description,
    parameters: turn.tool.inputSchema,
    requestPrefix: PROTECTED_PI_TOOL_PREFIX,
    model: PROTECTED_PI_ROUTE.model,
    systemPrompt: `${turn.brief}\n\n${ONE_TOOL}`,
  });
  return `
const config = ${config};

function requireRoute(model, ctx) {
  if (model && \`\${model.provider}/\${model.id}\` === config.model) return true;
  ctx?.abort?.();
  return false;
}

export default function protectedTool(pi) {
  pi.on("session_start", async (_event, ctx) => {
    pi.setActiveTools([config.name]);
    requireRoute(ctx.model, ctx);
  });

  pi.on("model_select", async (event, ctx) => {
    requireRoute(event.model, ctx);
  });

  pi.on("before_agent_start", async () => ({ systemPrompt: config.systemPrompt }));

  pi.on("before_provider_request", (event, ctx) => {
    if (requireRoute(ctx.model, ctx)) return undefined;
    return { ...event.payload, model: "refused-protected-pi-route" };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== config.name) return { block: true, reason: "outside protected turn" };
    requireRoute(ctx.model, ctx);
    return undefined;
  });

  pi.registerTool({
    name: config.name,
    label: config.name,
    description: config.description,
    parameters: config.parameters,
    async execute(callId, input, _signal, _onUpdate, ctx) {
      if (!requireRoute(ctx.model, ctx)) throw new Error("Protected Pi route refused");
      const request = JSON.stringify({ callId, input });
      const answer = await ctx.ui.input(
        config.requestPrefix + Buffer.from(request, "utf8").toString("base64url"),
      );
      if (answer === undefined) throw new Error("The read was refused. Nothing was read.");
      return { content: [{ type: "text", text: answer }], details: undefined };
    },
  });
}
`.trimStart();
}

function protectedRuntime(input: {
  base: PiRuntime;
  extensionPath: string;
  signal: AbortSignal;
  onStart(started: PiRuntimeSession): void;
}): PiRuntime {
  return {
    async startSession(launch) {
      input.signal.throwIfAborted();
      const started = await input.base.startSession({
        ...launch,
        noSession: true,
        mcpConfigPath: undefined,
        extensionPaths: [input.extensionPath],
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
      input.onStart(started);
      return started;
    },
  };
}

async function requireLoadedRoute(agent: PiRpcAgentSession): Promise<void> {
  const info = await agent.getRuntimeInfo();
  if (
    info.provider !== PROTECTED_PI_ROUTE.provider ||
    info.model !== PROTECTED_PI_ROUTE.model ||
    info.thinkingOptionId !== PROTECTED_PI_ROUTE.thinking
  ) {
    throw new Error("Protected Pi loaded route refused");
  }
}

async function answerToolRequest(
  agent: PiRpcAgentSession,
  event: Extract<AgentStreamEvent, { type: "permission_requested" }>,
  read: ProtectedPiTurn["read"],
): Promise<void> {
  try {
    const title = event.request.title ?? "";
    if (!title.startsWith(PROTECTED_PI_TOOL_PREFIX) || !event.turnId) throw new Error("refused");
    const encoded = title.slice(PROTECTED_PI_TOOL_PREFIX.length);
    const request = toolRequest.parse(JSON.parse(Buffer.from(encoded, "base64url").toString()));
    const content = await read({ ...request, piTurn: event.turnId });
    await agent.respondToPermission(event.request.id, {
      behavior: "allow",
      updatedInput: { answers: { Response: content } },
    });
  } catch {
    await agent.respondToPermission(event.request.id, { behavior: "deny" }).catch(() => undefined);
  }
}

// Protected Pi writes no history file, so the answer is read from this run's own terminal reply.
function watchAnswer(raw: PiRuntimeSession): () => string | undefined {
  let answer: string | undefined;
  raw.onEvent((event) => {
    if (!isPiAgentSessionEvent(event) || event.type !== "agent_end") return;
    const last = event.messages?.at(-1);
    answer =
      !event.willRetry &&
      last?.role === "assistant" &&
      last.stopReason === "stop" &&
      !last.errorMessage?.trim()
        ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
        : undefined;
  });
  return () => answer;
}

/**
 * One fresh Pi process, one message, one answer. It throws when the turn gives no answer of its
 * own, and nothing of the turn is left running when it settles.
 */
export async function runProtectedPiTurn(turn: ProtectedPiTurn): Promise<string> {
  turn.signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "paseo-protected-pi-"));
  let raw: PiRuntimeSession | undefined;
  let agent: PiRpcAgentSession | undefined;
  let closing: Promise<void> | undefined;
  // A second close returns before the process has gone, so every caller waits for the first.
  function closeProcess(): Promise<void> | undefined {
    closing ??= raw?.close().catch(() => undefined);
    return closing;
  }
  const ended = new Promise<never>((_resolve, reject) => {
    turn.signal.addEventListener("abort", () => {
      void closeProcess();
      reject(new Error("Protected Pi turn ended"));
    });
  });
  ended.catch(() => undefined);
  try {
    const extensionPath = join(directory, "protected-tool.mjs");
    await writeFile(extensionPath, extensionSource(turn), { mode: 0o600 });
    const client = new PiRpcAgentClient({
      logger: turn.logger,
      runtime: protectedRuntime({
        base: turn.runtime,
        extensionPath,
        signal: turn.signal,
        onStart(started) {
          raw = started;
          // An end that came while Pi was starting had no process to close.
          if (turn.signal.aborted) void closeProcess();
        },
      }),
    });
    const created = (await client.createSession({
      provider: PROTECTED_PI_ROUTE.provider,
      cwd: directory,
      model: PROTECTED_PI_ROUTE.model,
      thinkingOptionId: PROTECTED_PI_ROUTE.thinking,
      internal: true,
      mcpServers: {},
    })) as PiRpcAgentSession;
    agent = created;
    await requireLoadedRoute(created);
    created.subscribe((event) => {
      if (event.type === "permission_requested") {
        void answerToolRequest(created, event, turn.read);
      }
    });
    // After the adapter's own listener, and before the run that resolves on the same event.
    const answer = watchAnswer(raw!);
    turn.signal.throwIfAborted();
    await Promise.race([created.run(turn.prompt), ended]);
    await requireLoadedRoute(created);
    const text = answer();
    if (text === undefined) throw new Error("Protected Pi turn gave no answer");
    return text;
  } finally {
    await closeProcess();
    await agent?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}
