import "server-only";
import { getProblem } from "@/lib/catalog";
import { getSolved } from "@/lib/db";
import { outcomeOf } from "@/lib/outcome";

export type SolverConfig = {
  githubClientId: string;
  githubClientSecret: string;
  discordClientId: string;
  discordClientSecret: string;
  discordBotToken: string;
  discordGuildId: string;
  discordRoleId: string;
  stateSecret: string;
  db: D1Database;
};

const configKeys = [
  "githubClientId", "githubClientSecret", "discordClientId", "discordClientSecret",
  "discordBotToken", "discordGuildId", "discordRoleId", "stateSecret",
] as const;
export const DISCORD_ID = /^\d{17,20}$/;
export const DISCORD_API = "https://discord.com/api/v10";

export function solverConfig(env: Record<string, unknown>): SolverConfig | null {
  if (!env.SOLVER_LINKS || typeof env.DISCORD_SOLVER_CONFIG !== "string") return null;
  try {
    const value = JSON.parse(env.DISCORD_SOLVER_CONFIG) as Partial<SolverConfig> | null;
    if (!value || !configKeys.every((key) => typeof value[key] === "string" && value[key].trim())) return null;
    if (!DISCORD_ID.test(value.discordGuildId!) || !DISCORD_ID.test(value.discordRoleId!) || value.stateSecret!.length < 32) return null;
    return { ...value, db: env.SOLVER_LINKS as D1Database } as SolverConfig;
  } catch {
    return null;
  }
}

type Link = {
  discord_id: string;
  github_id: string;
  github_login: string;
  active: 0 | 1;
};

const LINK_COLUMNS = "discord_id, github_id, github_login, active";

export async function connectSolver(db: D1Database, discordId: string, githubId: string, login: string): Promise<boolean> {
  const inserted = await db.prepare(`
    INSERT INTO solver_links (discord_id, github_id, github_login)
    VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING discord_id
  `).bind(discordId, githubId, login).first();
  if (inserted) return true;
  // Re-verifying the same pair can refresh a renamed login. A different pair requires an explicit disconnect.
  return Boolean(await db.prepare(`
    UPDATE solver_links SET github_login = ?, next_sync_at = 0
    WHERE discord_id = ? AND github_id = ? AND active = 1 RETURNING discord_id
  `).bind(login, discordId, githubId).first());
}

export async function disconnectSolver(db: D1Database, discordId: string): Promise<boolean> {
  return Boolean(await db.prepare(`
    UPDATE solver_links SET active = 0, next_sync_at = 0
    WHERE discord_id = ? RETURNING discord_id
  `).bind(discordId).first());
}

async function creditedSolvers(): Promise<Set<string>> {
  const handles = new Set<string>();
  for (const row of await getSolved()) {
    if (outcomeOf(getProblem(row.problem_id)?.kind, row.problem_id) !== "open") continue;
    handles.add(row.handle.toLowerCase());
    for (const contributor of row.contributors ?? []) handles.add(contributor.toLowerCase());
  }
  return handles;
}

function memberUrl(config: SolverConfig, discordId: string): string {
  return `${DISCORD_API}/guilds/${config.discordGuildId}/members/${discordId}`;
}

async function memberRequest(
  config: SolverConfig, url: string, method: "GET" | "PUT" | "DELETE",
): Promise<Response | null> {
  const headers = new Headers({ Authorization: `Bot ${config.discordBotToken}` });
  if (method !== "GET") {
    headers.set("X-Audit-Log-Reason", method === "PUT" ? "Verified Left to Solve contribution" : "Disconnected Left to Solve accounts");
  }
  const response = await fetch(url, { method, headers, signal: AbortSignal.timeout(8_000) });
  if (response.ok) return response;
  if (response.status === 404 && (await response.json().catch(() => null))?.code === 10007) return null;
  if (!response.bodyUsed) await response.body?.cancel();
  throw new Error(`Discord member API returned HTTP ${response.status}`);
}

async function grantRole(config: SolverConfig, url: string): Promise<SyncResult> {
  const response = await memberRequest(config, url, "GET");
  if (!response) return "not-member";
  const member = await response.json() as { pending?: boolean; roles: string[] };
  // Granting a role can let users pass Discord onboarding before acknowledging the server rules.
  if (member.pending) return "rules-pending";
  if (member.roles.includes(config.discordRoleId)) return "granted";
  return await memberRequest(config, `${url}/roles/${config.discordRoleId}`, "PUT") ? "granted" : "not-member";
}

export type SyncResult = "granted" | "waiting" | "not-member" | "rules-pending" | "disconnected" | "queued";
const CHECK_AGAIN = 5 * 60_000;
const GRANTED_CHECK = 24 * 60 * 60_000;

export async function syncSolver(
  config: SolverConfig,
  discordId: string,
  eligibility: () => Promise<Set<string>> = creditedSolvers,
): Promise<SyncResult> {
  const token = crypto.randomUUID();
  const now = Date.now();
  // Callbacks and cron can run on separate isolates. Only the lease owner may change this member's role.
  const link = await config.db.prepare(`
    UPDATE solver_links SET lease_token = ?, lease_until = ?
    WHERE discord_id = ? AND lease_until <= ? RETURNING ${LINK_COLUMNS}
  `).bind(token, now + 60_000, discordId, now).first<Link>();
  if (!link) return "queued";

  let delay = CHECK_AGAIN;
  const url = memberUrl(config, discordId);
  try {
    if (!link.active) {
      // Unknown Member also means there is no role left to remove.
      await memberRequest(config, `${url}/roles/${config.discordRoleId}`, "DELETE");
      await config.db.prepare("DELETE FROM solver_links WHERE discord_id = ? AND lease_token = ? AND active = 0 RETURNING discord_id")
        .bind(discordId, token).first();
      return "disconnected";
    }
    // A degraded read may omit credits. Only a positive solve can confer a role, and absence never revokes it.
    if (!(await eligibility()).has(link.github_login.toLowerCase())) return "waiting";
    const result = await grantRole(config, url);
    if (result === "granted") delay = GRANTED_CHECK;
    return result;
  } catch (error) {
    console.error("discord solver sync", error instanceof Error ? error.message : "request failed");
    return "queued";
  } finally {
    await config.db.prepare(`
      UPDATE solver_links
      SET lease_token = NULL, lease_until = 0,
        next_sync_at = CASE WHEN active = ? AND github_login = ? THEN ? ELSE 0 END
      WHERE discord_id = ? AND lease_token = ? RETURNING discord_id
    `).bind(link.active, link.github_login, Date.now() + delay, discordId, token).first();
  }
}

export async function syncDueSolvers(config: SolverConfig): Promise<void> {
  const now = Date.now();
  const { results } = await config.db.prepare(`
    SELECT discord_id FROM solver_links
    WHERE next_sync_at <= ? AND lease_until <= ?
    ORDER BY next_sync_at, discord_id LIMIT 32
  `).bind(now, now).all<Pick<Link, "discord_id">>();

  let eligible: Promise<Set<string>> | undefined;
  const getEligibility = () => eligible ??= creditedSolvers();
  for (let i = 0; i < results.length; i += 4) {
    await Promise.all(results.slice(i, i + 4).map(({ discord_id }) => syncSolver(config, discord_id, getEligibility)));
  }
}
