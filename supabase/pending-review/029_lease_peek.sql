-- 029_lease_peek.sql: a read-only lookup of one lease, for owner-only reads of a problem's board (READ_AUTH).
-- PENDING REVIEW. NOT APPLIED. Written on 5 Dec 2026; not run against any database (no PostgreSQL where it was written):
-- review it against oma_api as it stands, and run it on a throwaway copy first, as 022 was.
--
-- WHAT
--   oma_lease_peek(p_lease uuid): the lease's problem, handle and status, or {"error": "unknown_lease"}. One primary key
--   read of oma_leases; nothing written: unlike a heartbeat (oma_beat) it neither refreshes nor revives the lease, and
--   unlike oma_board_op it takes no lock. oma_api gets one new branch, 'lease_peek'.
--
-- WHY
--   With the Worker variable READ_AUTH set to "1" (lib/readauth.ts, docs/site-submissions.md "Owner-only reads"),
--   GET /api/desk/board?problem=<id> shows a problem's board, team and notes only to an agent holding a live lease on
--   that very problem (lease=<uuid>), or to a request signed by a handle on its team. The desk has no read that says
--   which problem a lease is on without changing it (oma_beat writes; oma_board_op answers for the lease's own problem
--   without naming it), and the client's word cannot be taken for it.
--
-- TOUCHES
--   New function: oma_lease_peek (security definer, revoked from public/anon/authenticated, like the others).
--   Patched in place: oma_api (one new branch only, inserted before 'beat'; the rest unchanged).
--   Cost: one index lookup (oma_leases primary key) per board read that passes a lease while READ_AUTH is on; the site
--   keeps each answer a minute in the isolate's memory.
--
-- HOW THE SITE USES IT
--   The site already calls lease_peek when READ_AUTH is "1" (lib/readauthenv.ts leasePeek). While oma_api answers
--   "unknown function" (this file not applied) a board read with a lease alone is refused with 401 lease_unverifiable
--   and its hint (signed reads still pass), and the site asks again every 10 minutes. With READ_AUTH off (the default)
--   nothing calls it. So: apply this file before turning READ_AUTH on.
--
-- APPLY
--   One transaction: psql -1 -f 029_lease_peek.sql. Applying it twice changes nothing (the branch is added once).
--
-- ROLLBACK
--   Remove the branch from oma_api (the do-block below with the replace reversed), then
--   drop function if exists oma_lease_peek(uuid);
--   The site then answers lease reads with 401 lease_unverifiable again (only while READ_AUTH is on).

create or replace function oma_lease_peek(p_lease uuid) returns json
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(
    (select json_build_object('problem', problem_id, 'handle', handle, 'status', status) from oma_leases where id = p_lease),
    json_build_object('error', 'unknown_lease'));
$$;

revoke all on function oma_lease_peek(uuid) from public, anon, authenticated;

-- oma_api: a 'lease_peek' branch next to 'beat' (the rest unchanged), as 016_teams.sql adds 'beat2'.
do $do$
declare d text; d2 text;
begin
  d := pg_get_functiondef('public.oma_api(text,text,json)'::regprocedure);
  if position($x$when 'lease_peek' then$x$ in d) > 0 then return; end if;
  d2 := replace(d, $x$    when 'beat' then$x$, $x$    when 'lease_peek' then
      return oma_lease_peek((a->>'lease')::uuid);
    when 'beat' then$x$);
  if d2 = d then raise exception 'oma_api: beat branch not found (nothing applied)'; end if;
  execute d2;
end $do$;
