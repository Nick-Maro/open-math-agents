# Discord Solver role

The optional connection page is `/discord-solver`. A linked member qualifies when the site credits their GitHub login as the solver of record or a contributor on a confirmed open problem. The same catalogue, reviews and merged credit records drive the site's badges. Known results, warm-ups, reduction steps and proofs awaiting review do not qualify.

Linking checks existing credits immediately. The bot waits for new members to accept the Discord rules before it grants the role. The Worker checks new credits with a five-minute Cron Trigger. Each run processes a bounded batch, with granted links checked daily so the role can be restored after a member rejoins. Disconnecting requires the same Discord account. The role and the link are removed together as the Discord API allows, with retries for transient errors. The service stores the Discord ID, GitHub ID and GitHub login. User OAuth tokens are used during the callback and are never persisted.

## Set up the integration

1. In GitHub, create a dedicated OAuth app with homepage `https://lefttosolve.com/discord-solver` and callback `https://lefttosolve.com/api/discord-solver/github`. The app requests no GitHub scopes.
2. In the Discord Developer Portal, create an application with a bot and add `https://lefttosolve.com/api/discord-solver/discord` as its OAuth2 redirect. Discord users authorize the `identify` scope only.
3. Install the bot on Left To Solve with **Manage Roles**. Put its role immediately above **Solver** and below the staff roles. Reserve **Solver** for this integration and keep it cosmetic. Discord needs to let the bot add and remove this role.
4. Create a D1 database named `oma-discord-solver`, separate from the public catalogue, and apply [the schema](../scripts/discord-solver.sql) to it.
5. Set the Worker secret `DISCORD_SOLVER_CONFIG` to a JSON object with the following fields. Generate a random secret for `stateSecret` with at least 32 bytes of entropy. Keep this object in Worker secrets.

```json
{
  "githubClientId": "GitHub OAuth app client ID",
  "githubClientSecret": "GitHub OAuth app client secret",
  "discordClientId": "Discord app client ID",
  "discordClientSecret": "Discord app client secret",
  "discordBotToken": "Discord bot token",
  "discordGuildId": "Discord server ID",
  "discordRoleId": "Solver role ID",
  "stateSecret": "Random signing secret"
}
```

6. Only after the database and the secret exist, add the bindings and the Cron Trigger to `cloudflare.config.ts` in a separate change. Use the database ID, like the other D1 bindings, because the hourly forced deploy replaces anything that is set only in the dashboard:

```ts
import { bindings, defineConfig, defineWorker, triggers } from "cf/config";
// in defineWorker({ ... }):
triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
// in env: { ... }:
DISCORD_SOLVER_CONFIG: bindings.secret(),
SOLVER_LINKS: bindings.d1({ id: "<oma-discord-solver database ID>", name: "oma-discord-solver" }),
```

This change ships without those lines, so merging it cannot break the deploy. Until they are added, the code is deployed but inactive: `/discord-solver` says the connection is not available, the link on `/join` stays hidden and the scheduled handler is not called.

The OAuth redirect host comes from `NEXT_PUBLIC_SITE_URL`. Use the same HTTPS origin on both provider registrations. Linking and the scheduled job stay inactive without the configuration secret. To suspend new linking and scheduled updates, remove the secret. Existing roles remain assigned until the bot or a moderator removes them.

After deployment, try linking with a current member who has a confirmed solve and one who is still waiting for a solve. Check the first member gets the role, complete the disconnect flow, and check the role is removed.

Solve history is keyed by GitHub login today. Reconnecting the same accounts refreshes the stored login after a GitHub rename. The older credited login will still need to be updated at the source if the site has not moved that history yet.
