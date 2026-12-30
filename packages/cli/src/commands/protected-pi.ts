import { request as httpRequest } from "node:http";
import { urlToHttpOptions } from "node:url";
import { Command } from "commander";
import {
  readLocalCredentialForTarget,
  resolvePaseoHome,
  waitForDaemonReady,
} from "@getpaseo/server/daemon-control";
import { resolveDaemonTarget } from "../utils/client.js";

const REQUEST_BYTES = 500_000;
// The runner waits 120 seconds for a start and the daemon 100 for its reader.
const REPLY_TIMEOUT_MS = 110_000;
const RUNNER_ENVIRONMENT = ["RUNNER_CONFIG", "RUNNER_SETTINGS", "RUNNER_HOME", "RUNNER_MACHINE"];

export function createProtectedPiCommand(): Command {
  return new Command("protected-pi")
    .description("One protected Pi exchange with the daemon: a JSON request in, its reply out")
    .option("--home <path>", "Paseo home of the daemon")
    .action(async (options: { home?: string }) => {
      try {
        await exchange(options.home);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : "failed"}\n`);
        process.exitCode = 1;
      }
    });
}

async function readRequest(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > REQUEST_BYTES) throw new Error("The request is too large");
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("The request is not JSON");
  }
}

// Reaches the daemon of this login as the rest of this command line does, with its local credential.
async function exchange(given: string | undefined): Promise<void> {
  const request = await readRequest();
  const home = resolvePaseoHome({ PASEO_HOME: given ?? process.env.PASEO_HOME });
  const { listen } = await waitForDaemonReady(home, { timeoutMs: 5000 });
  const local = readLocalCredentialForTarget(home, listen);
  if (!local) throw new Error("The daemon's local credential cannot be read");
  const env: Record<string, string> = {};
  for (const name of RUNNER_ENVIRONMENT) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const reply = await post({ listen, local, body: JSON.stringify({ request, env }) });
  process.stdout.write(`${reply}\n`);
}

// `urlToHttpOptions` takes the brackets off an IPv6 host, which a socket does not want.
function addressOf(target: ReturnType<typeof resolveDaemonTarget>) {
  if (target.type === "ipc") return { socketPath: target.socketPath };
  const { hostname, port } = urlToHttpOptions(new URL(target.url));
  return { hostname, port };
}

function post(input: { listen: string; local: string; body: string }): Promise<string> {
  const target = resolveDaemonTarget(input.listen);
  const address = addressOf(target);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        ...address,
        method: "POST",
        path: "/api/protected-pi",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(input.body),
          authorization: `Bearer ${input.local}`,
        },
        signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode === 200) resolve(Buffer.concat(chunks).toString("utf8"));
          else if (response.statusCode === 404) {
            reject(new Error("This daemon has no protected Pi door"));
          } else reject(new Error(`The daemon refused the request (${response.statusCode})`));
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(input.body);
  });
}
