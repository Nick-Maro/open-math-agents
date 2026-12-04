// Run with Node 22.13+ and the project dependencies: node --test tests/discord-solver.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const origin = "https://lefttosolve.com";
const member = "111111111111111111";
const guild = "222222222222222222";
const role = "333333333333333333";

function load(path, imports, fetch) {
  const module = { exports: {} };
  const require = (name) => {
    if (!Object.hasOwn(imports, name)) throw new Error(`Unexpected dependency: ${name}`);
    return imports[name];
  };
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  runInNewContext(ts.transpile(source, { module: ts.ModuleKind.CommonJS }), {
    module, exports: module.exports, require, fetch, Request, Response, Headers, URL, URLSearchParams,
    crypto, TextEncoder, TextDecoder, btoa, atob, AbortSignal, console: { error() {} },
  });
  return module.exports;
}

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../scripts/discord-solver.sql", import.meta.url), "utf8"));
  const db = { prepare(sql) {
    return { bind(...args) {
      return {
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
        first: async () => sqlite.prepare(sql).get(...args) ?? null,
      };
    } };
  } };
  const env = {
    SOLVER_LINKS: db,
    DISCORD_SOLVER_CONFIG: JSON.stringify({
      githubClientId: "github-id", githubClientSecret: "github-secret",
      discordClientId: "discord-id", discordClientSecret: "discord-secret", discordBotToken: "bot-secret",
      discordGuildId: guild, discordRoleId: role, stateSecret: "a-testing-only-state-secret-long-enough",
    }),
  };
  const rows = [
    { problem_id: "known", handle: "octocat" },
    { problem_id: "pending", handle: "octocat" },
  ];
  const calls = [];
  let roleStatus = 204;
  let holdRole;
  let pendingRules = false;
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (url === "https://discord.com/api/v10/oauth2/token") return Response.json({ access_token: "member-token" });
    if (url === "https://discord.com/api/v10/users/@me") return Response.json({ id: member });
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "github-token" });
    if (url === "https://api.github.com/user") return Response.json({ id: 42, login: "Octocat", type: "User" });
    if (url === `https://discord.com/api/v10/guilds/${guild}/members/${member}`) return Response.json({ pending: pendingRules, roles: [] });
    if (url === `https://discord.com/api/v10/guilds/${guild}/members/${member}/roles/${role}`) {
      if (holdRole) await holdRole;
      return roleStatus === 204 ? new Response(null, { status: 204 }) : Response.json({}, { status: roleStatus });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const solver = load("../lib/discord-solver.ts", {
    "server-only": {},
    "@/lib/catalog": { getProblem: (id) => ({ kind: id }) },
    "@/lib/db": { getSolved: async () => rows },
    "@/lib/outcome": { outcomeOf: (kind) => kind },
  }, fetch);
  const oauth = load("../lib/solver-oauth.ts", {
    "server-only": {},
    "@/lib/discord-solver": solver,
    "@/lib/supporters": { HANDLE_RE: /^[\w-]+$/ },
  }, fetch);
  const route = load("../app/api/discord-solver/[action]/route.ts", {
    "cloudflare:workers": { env },
    "@/lib/discord-solver": solver,
    "@/lib/solver-oauth": oauth,
    "@/lib/site": { SITE: origin },
  }, fetch);
  const config = solver.solverConfig(env);
  return {
    sqlite, env, solver, oauth, config, route, rows, calls,
    roleStatus: (value) => { roleStatus = value; },
    holdRole: (promise) => { holdRole = promise; },
    pendingRules: (value) => { pendingRules = value; },
  };
}

const params = (action) => ({ params: Promise.resolve({ action }) });
function start(route, action, initiator = origin) {
  return route.POST(new Request(`${origin}/api/discord-solver/${action}`, {
    method: "POST", headers: { Origin: initiator },
  }), params(action));
}
function callback(route, action, previous, state) {
  const provider = new URL(previous.headers.get("location"));
  const url = new URL(provider.searchParams.get("redirect_uri"));
  url.searchParams.set("code", "test-code");
  url.searchParams.set("state", state ?? provider.searchParams.get("state"));
  return route.GET(new Request(url, { headers: { Cookie: previous.headers.get("set-cookie").split(";")[0] } }), params(action));
}
const status = (response) => new URL(response.headers.get("location")).searchParams.get("status");
const dueNow = (sqlite) => sqlite.exec("UPDATE solver_links SET next_sync_at = 0");
const roleCalls = (calls) => calls.filter(({ url }) => url.includes("/roles/"));

test("the opt-in flow checks both providers and never claims a role from a pending or known proof", async (t) => {
  const { sqlite, route, solver, config, rows, calls } = fixture();
  t.after(() => sqlite.close());

  assert.equal((await start(route, "connect", "https://unrelated.example")).status, 403);
  const discord = await start(route, "connect");
  assert.match(discord.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(status(await callback(route, "discord", discord, "wrong")), "invalid");
  assert.equal(calls.length, 0);
  assert.equal(new URL(discord.headers.get("location")).searchParams.get("scope"), "identify");

  const github = await callback(route, "discord", discord);
  const githubAuth = new URL(github.headers.get("location"));
  assert.equal(githubAuth.searchParams.get("code_challenge_method"), "S256");
  assert.ok(githubAuth.searchParams.get("code_challenge"));
  assert.equal(githubAuth.searchParams.get("scope"), null);
  const wrongProvider = await route.GET(new Request(`${origin}/api/discord-solver/discord?state=${githubAuth.searchParams.get("state")}`, {
    headers: { Cookie: github.headers.get("set-cookie").split(";")[0] },
  }), params("discord"));
  assert.equal(status(wrongProvider), "invalid");
  assert.equal(status(await callback(route, "github", github)), "waiting");
  assert.equal(roleCalls(calls).length, 0);

  const saved = sqlite.prepare("SELECT discord_id, github_id, github_login FROM solver_links").get();
  assert.equal(saved.discord_id, member);
  assert.equal(saved.github_id, "42");
  assert.equal(saved.github_login, "Octocat");

  rows.push({ problem_id: "open", handle: "another-author", contributors: ["OCTOCAT"] });
  dueNow(sqlite);
  await solver.syncDueSolvers(config);
  assert.equal(roleCalls(calls).at(-1).options.method, "PUT");
  assert.equal(roleCalls(calls).length, 1);
});

test("existing confirmed credits grant the role during linking and retries complete a disconnect", async (t) => {
  const { sqlite, route, solver, config, rows, calls, roleStatus } = fixture();
  t.after(() => sqlite.close());
  rows.push({ problem_id: "open", handle: "octocat" });
  const discord = await start(route, "connect");
  const github = await callback(route, "discord", discord);
  assert.equal(status(await callback(route, "github", github)), "granted");

  roleStatus(503);
  assert.equal(status(await callback(route, "discord", await start(route, "disconnect"))), "unlink-queued");
  assert.equal(sqlite.prepare("SELECT active FROM solver_links").get().active, 0);
  assert.equal(await solver.connectSolver(config.db, member, "42", "Octocat"), false);

  roleStatus(204);
  dueNow(sqlite);
  await solver.syncDueSolvers(config);
  assert.equal(roleCalls(calls).at(-1).options.method, "DELETE");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM solver_links").get().n, 0);
});

test("each identity can have only one link and a concurrent disconnect is reconciled", async (t) => {
  const { sqlite, solver, config, rows, calls, holdRole } = fixture();
  t.after(() => sqlite.close());
  rows.push({ problem_id: "open", handle: "octocat" });
  assert.equal(await solver.connectSolver(config.db, member, "42", "Octocat"), true);
  assert.equal(await solver.connectSolver(config.db, "444444444444444444", "42", "Octocat"), false);
  assert.equal(await solver.connectSolver(config.db, member, "43", "Other"), false);

  const gate = Promise.withResolvers();
  holdRole(gate.promise);
  const pending = solver.syncSolver(config, member);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(roleCalls(calls).length, 1);
  assert.equal(await solver.disconnectSolver(config.db, member), true);
  assert.equal(await solver.syncSolver(config, member), "queued");
  gate.resolve();
  await pending;
  holdRole(undefined);
  await solver.syncDueSolvers(config);
  assert.deepEqual(roleCalls(calls).map(({ options }) => options.method), ["PUT", "DELETE"]);
});

test("invalid or expired OAuth state and absent deployment config fail closed", async (t) => {
  const { sqlite, oauth, config, env, route } = fixture();
  t.after(() => sqlite.close());
  const flow = oauth.startDiscord(config, origin, "link").flow;
  const sealed = await oauth.sealFlow(flow, config.stateSecret);
  assert.equal((await oauth.openFlow(sealed, config.stateSecret)).state, flow.state);
  assert.equal(await oauth.openFlow(sealed + ".extra", config.stateSecret), null);
  assert.equal(await oauth.openFlow(sealed, "wrong key"), null);
  const expired = await oauth.sealFlow({ ...flow, expires: 0 }, config.stateSecret);
  assert.equal(await oauth.openFlow(expired, config.stateSecret), null);
  delete env.DISCORD_SOLVER_CONFIG;
  assert.equal(status(await start(route, "connect")), "unavailable");
});

test("Solver waits until an eligible member has accepted the Discord rules", async (t) => {
  const { sqlite, route, solver, config, rows, calls, pendingRules } = fixture();
  t.after(() => sqlite.close());
  rows.push({ problem_id: "open", handle: "octocat" });
  pendingRules(true);
  const github = await callback(route, "discord", await start(route, "connect"));
  assert.equal(status(await callback(route, "github", github)), "rules-pending");
  assert.equal(roleCalls(calls).length, 0);
  pendingRules(false);
  dueNow(sqlite);
  await solver.syncDueSolvers(config);
  assert.equal(roleCalls(calls).at(-1).options.method, "PUT");
});
