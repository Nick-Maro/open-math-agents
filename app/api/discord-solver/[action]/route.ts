import { env } from "cloudflare:workers";
import { connectSolver, disconnectSolver, solverConfig, syncSolver } from "@/lib/discord-solver";
import {
  discordIdentity, FLOW_COOKIE, FLOW_LIFETIME, githubIdentity, openFlow, sealFlow,
  startDiscord, startGitHub,
} from "@/lib/solver-oauth";
import { SITE } from "@/lib/site";

type Context = { params: Promise<{ action: string }> };
const origin = new URL(SITE).origin;

function redirect(url: URL, cookie?: string): Response {
  const headers = new Headers({
    Location: url.href,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  if (cookie !== undefined) {
    headers.set("Set-Cookie", `${FLOW_COOKIE}=${cookie}; Max-Age=${cookie ? FLOW_LIFETIME : 0}; Path=/; HttpOnly; Secure; SameSite=Lax`);
  }
  return new Response(null, { status: 303, headers });
}

function result(status?: string, clearCookie = true): Response {
  const url = new URL("/discord-solver", origin);
  if (status) url.searchParams.set("status", status);
  return redirect(url, clearCookie ? "" : undefined);
}

function flowCookie(request: Request): string {
  const prefix = `${FLOW_COOKIE}=`;
  return request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? "";
}

export async function POST(request: Request, { params }: Context): Promise<Response> {
  const { action } = await params;
  if (action !== "connect" && action !== "disconnect") return new Response(null, { status: 404 });
  const requestOrigin = new URL(request.url).origin;
  if (request.headers.get("origin") !== requestOrigin) return new Response(null, { status: 403 });
  if (requestOrigin !== origin) return result(undefined, false);
  const config = solverConfig(env);
  if (!config) return result("unavailable");

  const { flow, url } = startDiscord(config, origin, action === "connect" ? "link" : "unlink");
  return redirect(url, await sealFlow(flow, config.stateSecret));
}

export async function GET(request: Request, { params }: Context): Promise<Response> {
  const { action } = await params;
  if (action !== "discord" && action !== "github") return new Response(null, { status: 404 });
  const url = new URL(request.url);
  if (url.origin !== origin) return result("invalid", false);
  const config = solverConfig(env);
  if (!config) return result("unavailable");

  const flow = await openFlow(flowCookie(request), config.stateSecret);
  if (flow?.provider !== action || flow.state !== url.searchParams.get("state")) return result("invalid", false);
  if (url.searchParams.has("error")) return result("cancelled");
  const code = url.searchParams.get("code");
  if (!code || code.length > 512) return result("invalid");

  try {
    if (flow.provider === "discord") {
      const discordId = await discordIdentity(config, origin, code);
      if (flow.intent === "unlink") {
        if (!await disconnectSolver(config.db, discordId)) return result("disconnected");
        return result(await syncSolver(config, discordId) === "disconnected" ? "disconnected" : "unlink-queued");
      }
      const next = await startGitHub(config, origin, discordId);
      return redirect(next.url, await sealFlow(next.flow, config.stateSecret));
    }

    const { discordId, verifier } = flow;
    const github = await githubIdentity(config, origin, code, verifier);
    if (!await connectSolver(config.db, discordId, github.id, github.login)) return result("conflict");
    return result(await syncSolver(config, discordId));
  } catch {
    // Don't log provider payloads, callback URLs, credentials or identity links.
    console.error("discord solver callback failed", action);
    return result("unavailable");
  }
}
