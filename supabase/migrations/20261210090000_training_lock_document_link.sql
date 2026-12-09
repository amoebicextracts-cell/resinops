-- Training: lock the SOP link once people have trained on a module version.
--
-- A completion certificate names the procedure (document + version) the
-- module teaches. If a trainer could re-point a module that people already
-- completed, the same certificate code would later name an SOP version the
-- employee never trained on. document_id and document_version_label join
-- the content-lock fields; a different SOP means a new module version.
--
-- Not applied automatically; review and run it through the disposable
-- database job (or `supabase test db`) first.

begin;

create or replace function private.training_modules_lock_content()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.video_path, new.quiz, new.duration_seconds, new.pass_mark, new.requires_signoff, new.code, new.version_label,
      new.document_id, new.document_version_label)
     is distinct from
     (old.video_path, old.quiz, old.duration_seconds, old.pass_mark, old.requires_signoff, old.code, old.version_label,
      old.document_id, old.document_version_label)
     and private.training_content_locked(old.id) then
    raise exception 'training module % content is locked: people have already trained on it; save the change as a new version', old.id;
  end if;
  return new;
end;
$$;

commit;
