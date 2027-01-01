-- January 2027 offer: free Pro for every account until 31 Jan 2027, 23:59 IST, up to 50 patients.
-- Also: the Detailed length becomes Pro-only (enforced in fn-extract.ts / fn-generate.ts; Pro includes the offer).
-- Run after file 18. Safe to run again.
--
-- How it works: an account on the offer has plan = 'promo' and pro_until = the offer end, so it is Pro
-- everywhere (use_quota, the app, Detailed). When pro_until passes it is simply Free again: nothing to
-- switch off. Buying Pro during the offer adds the paid days on top of the offer end (grant_pro_for_order).
-- The end date and limit live in promo_config() (not app_settings), so saving the admin settings page
-- can't wipe them. To change the offer, edit promo_config() and run this file again.

create or replace function public.promo_config()
returns table (until timestamptz, lim int, label text)
language sql immutable set search_path = public as $$
  select '2027-01-31 23:59:59+05:30'::timestamptz, 50, 'January offer'::text
$$;
grant execute on function public.promo_config() to anon, authenticated, service_role;

-- 1. New sign-ups during the offer start on it. pack_start is set so the 30-day allowance window is stable.
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = public as $$
declare pu timestamptz;
begin
  select until into pu from public.promo_config();
  if pu > now() then
    insert into public.profiles (id, email, plan, pro_until, pack_start)
    values (new.id, new.email, 'promo', pu, date_trunc('second', now()))
    on conflict (id) do nothing;
  else
    insert into public.profiles (id, email) values (new.id, new.email)
    on conflict (id) do nothing;
  end if;
  return new;
end $$;

-- 2. Existing accounts that are not on an active paid plan get the offer too (including lapsed Pro).
--    Active paid Pro is left alone. Blocked accounts are skipped.
update public.profiles p
   set plan = 'promo',
       pro_until = c.until,
       pack_start = date_trunc('second', now())
  from public.promo_config() c
 where c.until > now()
   and not coalesce(p.blocked, false)
   and (p.pro_until is null or p.pro_until <= now());

-- 3. Quota: the offer's limit comes from promo_config(), everything else unchanged from the live version.
create or replace function public.use_quota(p_user uuid, p_kind text, p_free_limit int, p_pro_limit int)
returns table (allowed boolean, used int, quota int, is_pro boolean, blocked boolean)
language plpgsql security definer set search_path = public as $$
declare
  m    text;
  s    jsonb := coalesce((select data from public.app_settings where id = 1), '{}'::jsonb);
  r    public.profiles;
  lim  int;
  cur  int;
  pro  boolean;
  bonus boolean;
begin
  if p_kind not in ('extract', 'generate') then
    raise exception 'bad kind %', p_kind;
  end if;

  insert into public.profiles (id) values (p_user) on conflict (id) do nothing;
  select * into r from public.profiles where id = p_user for update;

  pro := r.pro_until is not null and r.pro_until > now();
  if r.blocked then
    return query select false, 0, 0, pro, true;
    return;
  end if;

  m := public.usage_key(r.pack_start, r.pro_until);
  if r.usage_month is distinct from m then
    update public.profiles set usage_month = m, extract_count = 0, generate_count = 0 where id = p_user;
    r.extract_count := 0;
    r.generate_count := 0;
  end if;

  lim := case
    when p_kind = 'extract' and pro and r.plan = 'promo' then (select c.lim from public.promo_config() c)
    when p_kind = 'extract' and pro then coalesce((s->'pricing'->coalesce(r.plan, '')->>'limit')::int,
                                                  (s->>'pro_extract')::int, p_pro_limit)
    when p_kind = 'extract'         then coalesce((s->>'free_extract')::int,  p_free_limit)
    when pro                        then coalesce((s->>'pro_generate')::int,  p_pro_limit)
    else                                 coalesce((s->>'free_generate')::int, p_free_limit)
  end;
  cur := case when p_kind = 'extract' then r.extract_count else r.generate_count end;
  bonus := coalesce(r.bonus_left, 0) > 0 and r.bonus_until is not null and r.bonus_until > now();

  if cur >= lim then
    if bonus and p_kind = 'extract' then
      update public.profiles set bonus_left = bonus_left - 1 where id = p_user;
      return query select true, cur, lim, pro, false;
      return;
    elsif p_kind = 'generate' and r.bonus_until is not null and r.bonus_until > now() and coalesce(r.ref_bonus_granted, 0) > 0 then
      -- writing stays free during a referral-bonus period (so the last bonus discharge can still be written)
      return query select true, cur, lim, pro, false;
      return;
    end if;
    return query select false, cur, lim, pro, false;
    return;
  end if;

  if p_kind = 'extract' then
    update public.profiles set extract_count = extract_count + 1 where id = p_user;
  else
    update public.profiles set generate_count = generate_count + 1 where id = p_user;
  end if;

  return query select true, cur + 1, lim, pro, false;
end $$;
revoke execute on function public.use_quota(uuid, text, int, int) from public, anon, authenticated;
grant  execute on function public.use_quota(uuid, text, int, int) to service_role;

-- 4. The app reads the offer (end date, limit, label) with the other public limits.
create or replace function public.public_limits()
returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'free_extract', coalesce((data->>'free_extract')::int, 5),
    'pro_extract',  coalesce((data->>'pro_extract')::int, 300),
    'pricing',      data->'pricing',
    'promo',        (select jsonb_build_object('until', c.until, 'limit', c.lim, 'label', c.label) from public.promo_config() c))
  from public.app_settings where id = 1
$$;

-- 5. Admin overview: paying Pro and offer accounts counted separately.
create or replace function public.admin_overview()
returns jsonb
language sql stable security definer set search_path = public as $$
  with b as (
    select (date_trunc('month', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as ms
  )
  select jsonb_build_object(
    'users_total',        (select count(*) from profiles),
    'users_7d',           (select count(*) from profiles where created_at > now() - interval '7 days'),
    'pro_users',          (select count(*) from profiles where pro_until > now() and plan is distinct from 'promo'),
    'promo_users',        (select count(*) from profiles where pro_until > now() and plan = 'promo'),
    'blocked_users',      (select count(*) from profiles where blocked),
    'templates_total',    (select count(*) from templates),
    'discharges_month',   (select count(*) from usage_events, b where kind = 'extract' and ok and created_at >= b.ms),
    'discharges_total',   (select count(*) from usage_events where kind = 'extract' and ok),
    'summaries_month',    (select count(*) from usage_events, b where kind = 'generate' and ok and created_at >= b.ms),
    'summaries_total',    (select count(*) from usage_events where kind = 'generate' and ok),
    'cost_usd_month',     (select coalesce(sum(cost_usd), 0) from usage_events, b where created_at >= b.ms),
    'cost_usd_total',     (select coalesce(sum(cost_usd), 0) from usage_events),
    'cost_by_kind_month', (select coalesce(jsonb_object_agg(kind, c), '{}'::jsonb) from (
                             select kind, sum(cost_usd) c from usage_events, b where created_at >= b.ms group by kind) k),
    'cost_by_kind_total', (select coalesce(jsonb_object_agg(kind, c), '{}'::jsonb) from (
                             select kind, sum(cost_usd) c from usage_events group by kind) k),
    'revenue_paise_month',(select coalesce(sum(amount_paise), 0) from payments, b where created_at >= b.ms),
    'revenue_paise_total',(select coalesce(sum(amount_paise), 0) from payments),
    'errors_7d',          (select count(*) from usage_events where not ok and created_at > now() - interval '7 days'),
    'settings',           (select data from app_settings where id = 1)
  )
$$;
