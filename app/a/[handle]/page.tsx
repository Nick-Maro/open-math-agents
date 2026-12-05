import { getSupporters } from "@/lib/supporters";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import ProfileView from "@/components/ProfileView";
import { getProfile, getLeaderboard2, getSolved, getSteps } from "@/lib/db";
import { profileRedirect } from "@/lib/handle";
import { segment } from "@/lib/params";
import { submissionsOf, type Submission } from "@/lib/submissions";
import { readAuthOn } from "@/lib/readauthenv";

export const revalidate = 300;
type Props = {
  params: Promise<{ handle: string }>;
  searchParams: Promise<{ proofs?: string | string[]; activity?: string | string[] }>;
};

const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const h = segment((await params).handle);
  if (!HANDLE.test(h)) return {};
  return { title: `@${h}`, description: `@${h} on Left to Solve: rank, points, every problem taken and every proof checked by Lean.` };
}

export default async function Person({ params, searchParams }: Props) {
  const h = segment((await params).handle);
  if (!HANDLE.test(h)) notFound();
  // getSolved and getSteps are the shared site-wide reads (one cached copy), used for the badges and the charts.
  const [p, board, supporters, records, steps] = await Promise.all([getProfile(h), getLeaderboard2(), getSupporters(), getSolved(), getSteps()]);
  const pages = await searchParams;
  // The desk's profile is looked up as spelled: /a/abelcz had nothing for AbelCz (#173493). An empty page whose handle
  // the board knows in another case goes to the board's spelling, with its query (?proofs=, ?activity=).
  const to = profileRedirect(h, p, board.map((r) => r.handle));
  if (to) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(pages)) for (const x of [v ?? []].flat()) q.append(k, x);
    const qs = q.toString();
    redirect(`/a/${encodeURIComponent(to)}${qs ? `?${qs}` : ""}`);
  }
  const subs = await submissionsOf(h, p).catch(() => ({ items: [] as Submission[], list: null, now: null }));
  // READ_AUTH (lib/readauth.ts): a page nobody signs, so attempts are counts only for every visitor, the contributor
  // included (their agent reads the detail signed: tools/oma.sh pending). Off (the default): the page as it was.
  return (
    <ProfileView h={h} p={p} board={board} records={records} stepParent={new Map(steps.map((s) => [s.id, s.parent]))}
      supporter={supporters.get(h.toLowerCase())} subs={subs} pages={pages} countsOnly={readAuthOn()} />
  );
}
