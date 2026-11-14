-- Kiku accounts: each user's library.
--
-- One private bucket holds everyone's songs, studio projects and scores, in the
-- same layout the Hugging Face datasets use (see lib/library.ts), each under a
-- folder named by the owner's user id:
--
--   <user id>/songs/<id>.json, <user id>/projects/<id>/project.json, ...
--
-- The browser reads and writes these files itself with the signed-in user's
-- access token (lib/kiku-storage.ts), so these policies are what keeps one
-- user out of another's library. Run this once in the project's SQL editor,
-- or with `supabase db push`. It is safe to run again.

insert into storage.buckets (id, name, public)
values ('library', 'library', false)
on conflict (id) do update set public = false;

drop policy if exists "library: read your own" on storage.objects;
create policy "library: read your own" on storage.objects
  for select to authenticated
  using (bucket_id = 'library' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "library: add to your own" on storage.objects;
create policy "library: add to your own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'library' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Saving over a file (a renamed song, a project saved again) is an update.
drop policy if exists "library: change your own" on storage.objects;
create policy "library: change your own" on storage.objects
  for update to authenticated
  using (bucket_id = 'library' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'library' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "library: delete your own" on storage.objects;
create policy "library: delete your own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'library' and (storage.foldername(name))[1] = (select auth.uid())::text);
