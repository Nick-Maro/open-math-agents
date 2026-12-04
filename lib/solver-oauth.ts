import "server-only";
import { DISCORD_API, DISCORD_ID, type SolverConfig } from "@/lib/discord-solver";
import { HANDLE_RE } from "@/lib/supporters";

export const FLOW_COOKIE = "__Host-lts-solver-flow";
export const FLOW_LIFETIME = 600;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const text = new TextEncoder();
const readText = new TextDecoder();

type Intent = "link" | "unlink";
type FlowBase = { state: string; expires: number; intent: Intent };
export type SolverFlow =
  | (FlowBase & { provider: "discord" })
  | (FlowBase & { provider: "github"; discordId: string; verifier: string });

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function unbase64url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
}

function randomState(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function sealFlow(flow: SolverFlow, secret: string): Promise<string> {
  const payload = base64url(text.encode(JSON.stringify(flow)));
  const signature = await crypto.subtle.sign("HMAC", await signingKey(secret), text.encode(payload));
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

export async function openFlow(cookie: string, secret: string): Promise<SolverFlow | null> {
  const [payload, signature, extra] = cookie.split(".");
  if (!payload || !signature || extra !== undefined || cookie.length > 1024 ||
      !BASE64URL.test(payload) || !BASE64URL.test(signature)) return null;
  try {
    if (!await crypto.subtle.verify("HMAC", await signingKey(secret), unbase64url(signature), text.encode(payload))) return null;
    const flow = JSON.parse(readText.decode(unbase64url(payload))) as SolverFlow;
    if (!flow.state || flow.expires <= Date.now() ||
        (flow.intent !== "link" && flow.intent !== "unlink")) return null;
    if (flow.provider === "discord") return flow;
    return flow.provider === "github" && flow.intent === "link" && DISCORD_ID.test(flow.discordId) && flow.verifier ? flow : null;
  } catch {
    return null;
  }
}

function redirectUri(origin: string, provider: SolverFlow["provider"]): string {
  return `${origin}/api/discord-solver/${provider}`;
}

export function startDiscord(config: SolverConfig, origin: string, intent: Intent) {
  const flow: SolverFlow = { provider: "discord", intent, state: randomState(), expires: Date.now() + FLOW_LIFETIME * 1000 };
  const url = new URL("https://discord.com/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: config.discordClientId,
    redirect_uri: redirectUri(origin, flow.provider),
    response_type: "code",
    scope: "identify",
    state: flow.state,
  }).toString();
  return { flow, url };
}

export async function startGitHub(config: SolverConfig, origin: string, discordId: string) {
  const flow: SolverFlow = {
    provider: "github", intent: "link", discordId, state: randomState(), verifier: randomState(),
    expires: Date.now() + FLOW_LIFETIME * 1000,
  };
  const url = new URL("https://github.com/login/oauth/authorize");
  const challenge = await crypto.subtle.digest("SHA-256", text.encode(flow.verifier));
  url.search = new URLSearchParams({
    client_id: config.githubClientId,
    redirect_uri: redirectUri(origin, flow.provider),
    prompt: "select_account",
    state: flow.state,
    code_challenge_method: "S256",
    code_challenge: base64url(new Uint8Array(challenge)),
  }).toString();
  return { flow, url };
}

async function tokenRequest(url: string, params: Record<string, string>): Promise<string> {
  const response = await fetch(url, {
    method: "POST",
    body: new URLSearchParams(params),
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  const result = await response.json() as { access_token?: unknown };
  if (!response.ok || typeof result.access_token !== "string" || !result.access_token) {
    throw new Error("OAuth token exchange failed");
  }
  return result.access_token;
}

export async function discordIdentity(config: SolverConfig, origin: string, code: string): Promise<string> {
  const token = await tokenRequest(`${DISCORD_API}/oauth2/token`, {
    client_id: config.discordClientId,
    client_secret: config.discordClientSecret,
    redirect_uri: redirectUri(origin, "discord"),
    grant_type: "authorization_code",
    code,
  });
  const response = await fetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  const user = await response.json() as { id?: unknown };
  if (!response.ok || typeof user.id !== "string" || !DISCORD_ID.test(user.id)) throw new Error("Discord identity unavailable");
  return user.id;
}

export async function githubIdentity(
  config: SolverConfig, origin: string, code: string, verifier: string,
): Promise<{ id: string; login: string }> {
  const token = await tokenRequest("https://github.com/login/oauth/access_token", {
    client_id: config.githubClientId,
    client_secret: config.githubClientSecret,
    redirect_uri: redirectUri(origin, "github"),
    code_verifier: verifier,
    code,
  });
  const response = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "left-to-solve" },
    signal: AbortSignal.timeout(8_000),
  });
  const user = await response.json() as { id?: unknown; login?: unknown; type?: string };
  if (!response.ok || user.type !== "User" || typeof user.login !== "string" || !HANDLE_RE.test(user.login) ||
      typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id < 1) {
    throw new Error("GitHub identity unavailable");
  }
  return { id: String(user.id), login: user.login };
}
