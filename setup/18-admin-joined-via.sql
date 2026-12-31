-- Admin → Users: show where each user joined from (signup source tag and, for referrals, who referred them).
create or replace function public.admin_users(p_q text, p_limit integer, p_offset integer)
 returns jsonb language sql stable security definer set search_path to 'public' as $function$
  with f as (
    select p.* from profiles p
    where coalesce(p_q, '') = '' or p.email ilike '%' || p_q || '%'
  ), page as (
    select * from f order by created_at desc limit greatest(least(p_limit, 100), 1) offset greatest(p_offset, 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from f),
    'rows', coalesce((select jsonb_agg(jsonb_build_object(
      'id', u.id, 'email', u.email, 'created_at', u.created_at,
      'pro_until', u.pro_until, 'plan', u.plan, 'blocked', u.blocked,
      'usage_month', u.usage_month, 'extract_count', u.extract_count, 'generate_count', u.generate_count,
      'period_used', case when u.usage_month = usage_key(u.pack_start, u.pro_until) then u.extract_count else 0 end,
      'pack_start', u.pack_start,
      'templates', (select count(*) from templates t where t.user_id = u.id),
      'discharges_total', (select count(*) from usage_events e where e.user_id = u.id and e.kind = 'extract' and e.ok),
      'cost_usd_total', (select coalesce(sum(cost_usd), 0) from usage_events e where e.user_id = u.id),
      'paid_paise_total', (select coalesce(sum(amount_paise), 0) from payments y where y.user_id = u.id),
      'last_active', (select max(created_at) from usage_events e where e.user_id = u.id),
      'signup_source', u.signup_source,
      'referred_by_email', (select r.email from profiles r where r.id = u.referred_by)
    ) order by u.created_at desc) from page u), '[]'::jsonb)
  )
$function$;
