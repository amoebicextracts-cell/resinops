-- Training: a module can play a YouTube video instead of an uploaded file.
--
-- Some required courses must be shown exactly as published (New York's
-- Responsible Workforce Training parts 1 and 2 are the state's own YouTube
-- videos, 9 NYCRR 125.5(c)). Until now a module could only go active with an
-- uploaded video, so those courses needed a stand-in "launcher" video.
--
-- external_video_url holds one canonical YouTube watch link. A module has one
-- video source: an upload (video_path) or a link, never both. The link joins
-- the content-lock fields, so a version people trained on keeps its video.
--
-- Not applied automatically; review and run it through the disposable
-- database job (or `supabase test db`) first.

begin;

alter table public.training_modules
  add column if not exists external_video_url text;

alter table public.training_modules
  drop constraint if exists training_modules_external_video_url_check;
alter table public.training_modules
  add constraint training_modules_external_video_url_check
  check (external_video_url is null or external_video_url ~ '^https://www\.youtube\.com/watch\?v=[A-Za-z0-9_-]{11}$');

alter table public.training_modules
  drop constraint if exists training_modules_one_video_source;
alter table public.training_modules
  add constraint training_modules_one_video_source
  check (video_path is null or external_video_url is null);

create or replace function private.training_modules_lock_content()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.video_path, new.external_video_url, new.quiz, new.duration_seconds, new.pass_mark, new.requires_signoff,
      new.code, new.version_label, new.document_id, new.document_version_label)
     is distinct from
     (old.video_path, old.external_video_url, old.quiz, old.duration_seconds, old.pass_mark, old.requires_signoff,
      old.code, old.version_label, old.document_id, old.document_version_label)
     and private.training_content_locked(old.id) then
    raise exception 'training module % content is locked: people have already trained on it; save the change as a new version', old.id;
  end if;
  return new;
end;
$$;

commit;
