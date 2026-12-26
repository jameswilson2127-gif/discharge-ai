-- 18 — Storage for the free Study PDFs (dischargeai.in/study/).
-- Public by link; no storage policies, so visitors can't list, upload, change or delete files.
-- Paid PDFs must NOT go here: they need a separate private bucket with signed links.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('study-free', 'study-free', true, 20971520, array['application/pdf'])
on conflict (id) do nothing;
