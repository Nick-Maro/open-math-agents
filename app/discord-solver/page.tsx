import { env } from "cloudflare:workers";
import { solverConfig } from "@/lib/discord-solver";

export const metadata = {
  title: "Discord Solver role",
  description: "Optionally link your Discord and GitHub accounts to receive the Left to Solve Solver role.",
};

const MESSAGES: Record<string, string> = {
  granted: "Your accounts are linked and the Solver role has been assigned.",
  waiting: "Your accounts are linked. The Solver role will be added when an eligible result is confirmed.",
  "not-member": "Your accounts are linked. Join the Left to Solve Discord so we can assign the Solver role.",
  "rules-pending": "Your accounts are linked. Accept the rules in Discord to receive the Solver role.",
  queued: "Your accounts are linked. Discord will be checked again automatically.",
  disconnected: "Your accounts are disconnected. The integration no longer assigns your Solver role.",
  "unlink-queued": "Your request to disconnect was saved. The role and link will be removed automatically.",
  conflict: "One of these accounts is already linked. Disconnect the original Discord account before making a new link.",
  cancelled: "The connection was cancelled.",
  invalid: "That request expired or could not be verified. Please start again.",
  unavailable: "The integration is temporarily unavailable. Please try again later.",
};

export default async function DiscordSolver({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  const message = status && Object.hasOwn(MESSAGES, status) ? MESSAGES[status] : null;
  const configured = Boolean(solverConfig(env));
  return (
    <main className="wrap prose">
      <h1>Discord Solver role</h1>
      <p>Connect your Discord and GitHub accounts to receive Solver in the Left to Solve Discord after you are credited with a confirmed open problem solve. Both past and future solves count.</p>
      <p>Connecting is optional. You can use the site and community channels without linking. We store the account IDs and your GitHub login to check credit. You can disconnect at any time using your Discord account.</p>
      {message && <p role="status">{message}</p>}
      {configured ? (
        <div className="checklist">
          <form method="post" action="/api/discord-solver/connect">
            <button className="btn primary" type="submit">Connect GitHub</button>
          </form>
          <p>Discord authorization comes first so we know where to assign the role.</p>
          <form method="post" action="/api/discord-solver/disconnect">
            <button className="btn" type="submit">Disconnect accounts</button>
          </form>
        </div>
      ) : <p>The connection is not available on this deployment.</p>}
    </main>
  );
}
