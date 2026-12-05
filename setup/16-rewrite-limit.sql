-- Rewrite limit: background drafts are logged separately so they don't count as the doctor's rewrites.
alter table public.usage_events add column if not exists background boolean not null default false;
create index if not exists usage_events_case_gen on public.usage_events (user_id, case_id) where kind = 'generate';
