import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { conversation, requestBytes } from "./conversation.js";

const hash = (value: string) => createHash("sha256").update(value).digest();
const issue = () => randomBytes(32).toString("hex");

// Mount only on the protected operator's HTTPS origin. Neither listener nor grants
// are registered with the ordinary daemon, its pairing service or its plugins.
export async function endpoint(
  operator: Omit<Parameters<typeof conversation>[0], "grant">,
  runnerDigest: Buffer,
) {
  if (runnerDigest.length !== 32) throw new Error("Invalid runner grant");
  const runner = Buffer.from(runnerDigest);
  let invitation: { digest: Buffer; expires: number } | undefined;
  let device: Buffer | undefined;
  const call = await conversation({
    ...operator,
    grant: (role) => (role === "runner" ? runner : device),
  });
  return {
    invite() {
      const code = issue();
      invitation = { digest: hash(code), expires: Date.now() + 300000 };
      return code;
    },
    revoke() {
      invitation = undefined;
      device = undefined;
    },
    async request(path: string, authorization: string, body: unknown) {
      const match = /^Bearer ([a-f0-9]{64})$/.exec(authorization);
      if (!match) throw new Error("Unavailable");
      const credential = match[1];
      if (
        path === "/pair" &&
        body === null &&
        invitation &&
        invitation.expires > Date.now() &&
        timingSafeEqual(invitation.digest, hash(credential))
      ) {
        invitation = undefined;
        const session = issue();
        device = hash(session);
        return { session };
      }
      if (path === "/chat") return call("device", credential, body);
      if (path === "/runner") return call("runner", credential, body);
      throw new Error("Unavailable");
    },
  };
}

export function handler(port: Awaited<ReturnType<typeof endpoint>>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    try {
      if (
        req.method !== "POST" ||
        req.headers["content-type"] !== "application/json" ||
        !req.headers.authorization ||
        !req.url
      )
        throw new Error();
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > requestBytes) throw new Error();
        parts.push(part);
      }
      const data = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
      const answer = await port.request(req.url, req.headers.authorization, JSON.parse(data));
      res.end(JSON.stringify(answer));
    } catch {
      res.statusCode = 403;
      res.end('{"error":"Unavailable"}');
    }
  };
}
