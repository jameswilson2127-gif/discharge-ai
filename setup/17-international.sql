-- International use: country on the profile, USD orders/payments.
-- amount_paise stays in Indian rupee paise (USD orders store an INR equivalent there, so admin revenue
-- keeps adding up); currency + amount_minor keep what the doctor actually paid (cents for USD).
alter table public.profiles add column if not exists country text;
alter table public.orders   add column if not exists currency text not null default 'INR';
alter table public.orders   add column if not exists amount_minor int;
alter table public.payments add column if not exists currency text not null default 'INR';
alter table public.payments add column if not exists amount_minor int;

create or replace function public.grant_pro_for_order(p_order text, p_payment text)
 returns timestamptz language plpgsql security definer set search_path to 'public' as $function$
declare o public.orders; until timestamptz;
begin
  select * into o from public.orders where order_id = p_order for update;
  if not found then raise exception 'unknown order'; end if;
  if o.status = 'paid' then
    select pro_until into until from public.profiles where id = o.user_id;
    return until;
  end if;
  update public.orders set status = 'paid', payment_id = p_payment, paid_at = now() where order_id = p_order;
  insert into public.payments (user_id, razorpay_payment_id, plan, amount_paise, currency, amount_minor)
  values (o.user_id, p_payment, o.plan, o.amount_paise, o.currency, coalesce(o.amount_minor, o.amount_paise))
  on conflict (razorpay_payment_id) do nothing;
  update public.profiles
     set pro_until = greatest(coalesce(pro_until, now()), now()) + make_interval(days => o.days),
         plan = o.plan,
         pack_start = date_trunc('second', now())
   where id = o.user_id
  returning pro_until into until;
  return until;
end $function$;

-- Signed-in user records the country the app detected (first time only; never overwritten here).
create or replace function public.set_country(p_country text)
 returns void language sql security definer set search_path to 'public' as $$
  update public.profiles set country = upper(left(p_country, 2))
   where id = auth.uid() and country is null and p_country ~ '^[A-Za-z]{2}$';
$$;
grant execute on function public.set_country(text) to authenticated;

create or replace function public.my_activity(p_days integer default 90)
 returns jsonb language sql stable security definer set search_path to 'public' as $function$
  with me as (select auth.uid() as uid),
  ev as (
    select e.*,
      case when not e.ok or e.charged = false then 0
           when e.kind <> 'extract' then 0
           when coalesce(e.photos, 0) > 15 then 3
           when e.length = 'detailed' then 2
           else 1 end as units
    from usage_events e, me
    where e.user_id = me.uid and e.case_id is not null
      and e.created_at > now() - make_interval(days => least(greatest(coalesce(p_days, 90), 1), 365))
  ),
  c as (
    select case_id,
      min(created_at) as at,
      max(photos) filter (where kind = 'extract') as photos,
      (array_agg(length order by created_at desc) filter (where kind = 'extract' and ok))[1] as length,
      sum(units) as used,
      count(*) filter (where kind = 'extract' and ok and charged) as paid_reads,
      count(*) filter (where kind = 'extract' and ok and charged = false) as free_reads,
      count(*) filter (where kind = 'extract' and not ok) as failed_reads,
      count(*) filter (where kind = 'generate' and ok) as writes
    from ev group by case_id
  )
  select jsonb_build_object(
    'cases', coalesce((select jsonb_agg(jsonb_build_object(
        'case_id', case_id, 'at', at, 'photos', photos, 'length', length, 'used', used,
        'paid_reads', paid_reads, 'free_reads', free_reads, 'failed_reads', failed_reads, 'writes', writes)
        order by at desc) from c), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(jsonb_build_object(
        'at', y.created_at, 'plan', y.plan, 'amount_paise', y.amount_paise,
        'currency', y.currency, 'amount_minor', coalesce(y.amount_minor, y.amount_paise), 'days', o.days)
        order by y.created_at desc)
      from payments y left join orders o on o.payment_id = y.razorpay_payment_id, me
      where y.user_id = me.uid), '[]'::jsonb)
  )
$function$;

-- Dollar prices for doctors outside India (Pro 100 = $5, Pro 300 = $12).
update public.app_settings set data = jsonb_set(data, '{pricing}',
  (data->'pricing')
  || jsonb_build_object('pro100',  coalesce(data->'pricing'->'pro100',  '{}'::jsonb) || '{"usd": 5}'::jsonb)
  || jsonb_build_object('monthly', coalesce(data->'pricing'->'monthly', '{}'::jsonb) || '{"usd": 12}'::jsonb))
where id = 1 and data ? 'pricing';
