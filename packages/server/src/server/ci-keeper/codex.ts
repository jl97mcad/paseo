import { z } from "zod";

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const text = z.string().trim().min(1).max(8192);
const number = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const repo = z.enum(["queue", "web", "control", "agents"]);
const item = z.object({ item: id });
const note = item.extend({ text });
const keeper = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("list") }),
  item.extend({ do: z.literal("show") }).strict(),
  note.extend({ do: z.literal("note") }).strict(),
  note.extend({ do: z.literal("done") }).strict(),
  note.extend({ do: z.literal("later"), at: z.iso.datetime() }).strict(),
]);
const read = z.union([
  z.strictObject({
    repo,
    resource: z.enum([
      "runs",
      "runners",
      "pulls",
      "issues",
      "deployments",
      "main",
      "checks",
      "status",
    ]),
  }),
  z.strictObject({
    repo,
    resource: z.enum(["run", "jobs", "pull", "issue", "pull-checks", "deployment-status"]),
    number,
  }),
  z.strictObject({ repo: z.literal("queue"), resource: z.literal("targets") }),
  z.strictObject({
    repo: z.literal("web"),
    resource: z.enum(["code", "fleet", "production", "suite"]),
  }),
  z.strictObject({
    repo: z.literal("web"),
    resource: z.enum(["batch", "freeze"]),
    number,
  }),
  z.strictObject({
    repo: z.literal("web"),
    resource: z.literal("release"),
    number: sha,
  }),
]);
const action = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("cancel"), run: number, supersededBy: number }),
  z.strictObject({
    do: z.literal("dispatch"),
    commit: sha,
    freeze: number.optional(),
    why: text.max(500),
  }),
]);

export interface Broker {
  keeper(request: z.infer<typeof keeper>): Promise<string>;
  read(repo: string, resource: string, number?: number | string): Promise<string>;
  action(args: string[]): Promise<string>;
}

// Only the isolated Codex transport receives this closure. No wire request can select it.
export function ciTools(broker: Broker, active: () => boolean) {
  return async (name: string, input: unknown) => {
    try {
      if (!active()) throw new Error();
      let result: string;
      switch (name) {
        case "keeper":
          result = await broker.keeper(keeper.parse(input));
          break;
        case "read": {
          const query = read.parse(input);
          result = await broker.read(
            query.repo,
            query.resource,
            "number" in query ? query.number : undefined,
          );
          break;
        }
        case "action": {
          const request = action.parse(input);
          const args = [request.do, "--repo", "web", "--actor", "ci-keeper"];
          if (request.do === "cancel") {
            if (request.run === request.supersededBy) throw new Error();
            args.push(
              "--run",
              String(request.run),
              "--why",
              "superseded by run " + request.supersededBy,
            );
          } else {
            args.push(
              "--workflow",
              "manual-deploy.yml",
              "--ref",
              "main",
              "--field",
              "commit=" + request.commit,
              "--why",
              request.why,
            );
            if (request.freeze) args.push("--field", "freeze_approval_comment=" + request.freeze);
          }
          result = await broker.action(args);
          break;
        }
        default:
          throw new Error();
      }
      if (!active() || typeof result !== "string" || Buffer.byteLength(result) > 262144)
        throw new Error();
      return result;
    } catch {
      throw new Error("CI tool refused or unconfirmed");
    }
  };
}

export const live = z.strictObject({
  provider: z.literal("codex"),
  profile: z.literal("work"),
  model: id,
  capacity: z.literal(1),
  holder: id.nullable(),
  busy: z.boolean(),
});
export const receipt = z.strictObject({
  id,
  holder: id,
  state: z.enum(["running", "done", "failed"]),
  answer: text.optional(),
});
export type Receipt = z.infer<typeof receipt>;

// The host binds this port to the one protected profile before accepting connections.
export interface ProtectedTransport {
  health(): Promise<unknown>;
  status(id: string): Promise<unknown>;
  start(
    id: string,
    params: {
      model: string;
      approvalPolicy: "never";
      sandbox: "read-only";
      dynamicTools: { name: string; description: string; inputSchema: unknown }[];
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

const toolCall = z.strictObject({
  threadId: id,
  turnId: id,
  callId: id,
  tool: z.string(),
  arguments: z.unknown(),
});

export function workCodex(transport: ProtectedTransport, model: string): WorkCodex {
  return {
    health: () => transport.health(),
    status: (key) => transport.status(key),
    start: (key) =>
      transport.start(key, {
        model,
        approvalPolicy: "never",
        sandbox: "read-only",
        dynamicTools: [
          {
            name: "keeper",
            description: "CI Keeper items only",
            inputSchema: z.toJSONSchema(keeper),
          },
          {
            name: "read",
            description: "Fixed CI evidence reads",
            inputSchema: z.toJSONSchema(read),
          },
          {
            name: "action",
            description: "Cancel a superseded run or request a manual web deploy",
            inputSchema: z.toJSONSchema(action),
          },
        ],
      }),
    send: (holder, key, prompt, tools) => {
      const used = new Set<string>();
      return transport.turn(
        key,
        { threadId: holder, input: [{ type: "text", text: prompt }] },
        async (raw) => {
          const call = toolCall.parse(raw);
          if (
            call.threadId !== holder ||
            call.turnId !== key ||
            used.has(call.callId) ||
            used.size >= 30
          )
            throw new Error("CI tool refused");
          used.add(call.callId);
          return tools(call.tool, call.arguments);
        },
      );
    },
  };
}

export interface WorkCodex {
  health(): Promise<unknown>;
  start(id: string): Promise<unknown>;
  send(
    holder: string,
    id: string,
    prompt: string,
    tools: ReturnType<typeof ciTools>,
  ): Promise<unknown>;
  status(id: string): Promise<unknown>;
}
