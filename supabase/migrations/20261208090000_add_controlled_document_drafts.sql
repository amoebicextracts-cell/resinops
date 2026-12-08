-- Document Control: draft versions and signed approval.
--
-- Until now a confirmed upload always became the document's 'current'
-- version. SOPs and forms under review need to live in the library first
-- (so reviewers read the same file everyone else will) without being the
-- version in force. This adds:
--
--   status 'draft'     an uploaded, hashed version that is NOT approved for
--                      use. At most one per document; a newer draft
--                      supersedes the older one. Its label must be higher
--                      than the current version's.
--   intended_status    chosen when the upload starts ('draft' or 'current')
--                      so the confirm step can't be talked into the other.
--   approval           a draft becomes current only through
--                      approve_controlled_document_draft(), which requires a
--                      password-verified e-signature (signature_records,
--                      document_type 'controlled_document') made by the
--                      approver, for this version, whose signed label quotes
--                      the draft file's SHA-256 -- so the signature binds the
--                      exact bytes that were reviewed.
--
-- Uploading a new current version directly (the existing path) still works
-- and also supersedes any draft at or below its label.
--
-- All three status-changing functions are service_role only; the browser
-- goes through api/controlled-documents.js, as before.
--
-- Not applied automatically; review and run it through the disposable
-- database job (or `supabase test db`) first.

begin;

-- 1. Version status and approval columns -----------------------------------

alter table public.controlled_document_versions
  drop constraint if exists controlled_document_versions_status_check;
alter table public.controlled_document_versions
  add constraint controlled_document_versions_status_check
  check (status in ('pending', 'draft', 'current', 'superseded'));

alter table public.controlled_document_versions
  add column if not exists intended_status text not null default 'current'
    check (intended_status in ('draft', 'current')),
  add column if not exists approved_by uuid references auth.users(id) on delete set null,
  add column if not exists approved_at timestamptz,
  add column if not exists approval_signature_id uuid references public.signature_records(id) on delete restrict;

-- One signature approves one version, ever.
create unique index if not exists controlled_document_versions_approval_signature_idx
  on public.controlled_document_versions (approval_signature_id) where approval_signature_id is not null;

-- At most one draft per document.
create unique index if not exists controlled_document_versions_one_draft_idx
  on public.controlled_document_versions (document_id) where status = 'draft';

-- 2. E-signatures can now sign a controlled document version --------------

alter table public.signature_records drop constraint if exists signature_records_document_type_check;
alter table public.signature_records add constraint signature_records_document_type_check
  check (document_type in ('batch_record', 'sop', 'deviation', 'qc_test', 'controlled_document'));

-- 3. Version ordering helper: '1.10' > '1.9', '0.3' < '1.0', '1.0' = '1.0.0'

create or replace function private.controlled_document_version_key(p_label text)
returns int[]
language sql
immutable
set search_path = ''
as $$
  -- Always three parts, missing ones as 0, so 1 = 1.0 = 1.0.0 -- the same
  -- rule as compareVersionLabels() in src/lib/documentControl.js. Labels
  -- are validated to at most three numeric parts.
  select array[coalesce(p[1], '0')::int, coalesce(p[2], '0')::int, coalesce(p[3], '0')::int]
  from (select string_to_array(p_label, '.') as p) as parts
$$;

-- 4. Promotion to current (existing path), now also retiring stale drafts --

create or replace function public.promote_controlled_document_version(p_version_id uuid, p_file_size bigint, p_sha256 text)
returns public.controlled_document_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.controlled_document_versions;
begin
  -- Lock the parent document first: two editors confirming different
  -- versions of the same document must serialize, or both could supersede
  -- the old current row and one would then hit the one-current index.
  perform 1 from public.controlled_documents
   where id = (select document_id from public.controlled_document_versions where id = p_version_id)
   for update;
  select * into v from public.controlled_document_versions where id = p_version_id for update;
  if not found then
    raise exception 'version % not found', p_version_id;
  end if;
  if v.status <> 'pending' then
    raise exception 'version % is not pending', p_version_id;
  end if;
  if v.intended_status <> 'current' then
    raise exception 'version % was uploaded as a draft; approve it instead', p_version_id;
  end if;

  update public.controlled_document_versions
     set status = 'superseded'
   where document_id = v.document_id and status = 'current';

  -- A draft at or below the new current version is now stale.
  update public.controlled_document_versions
     set status = 'superseded'
   where document_id = v.document_id and status = 'draft'
     and private.controlled_document_version_key(version_label)
         <= private.controlled_document_version_key(v.version_label);

  update public.controlled_document_versions
     set status = 'current', file_size = p_file_size, sha256 = p_sha256, promoted_at = now()
   where id = p_version_id
  returning * into v;

  update public.controlled_documents set updated_at = now() where id = v.document_id;
  return v;
end;
$$;

revoke all on function public.promote_controlled_document_version(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.promote_controlled_document_version(uuid, bigint, text) to service_role;

-- 5. Confirm an uploaded draft (pending -> draft) ---------------------------

create or replace function public.confirm_controlled_document_draft(p_version_id uuid, p_file_size bigint, p_sha256 text)
returns public.controlled_document_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.controlled_document_versions;
  cur_label text;
begin
  perform 1 from public.controlled_documents
   where id = (select document_id from public.controlled_document_versions where id = p_version_id)
   for update;
  select * into v from public.controlled_document_versions where id = p_version_id for update;
  if not found then
    raise exception 'version % not found', p_version_id;
  end if;
  if v.status <> 'pending' or v.intended_status <> 'draft' then
    raise exception 'version % is not a pending draft', p_version_id;
  end if;

  select version_label into cur_label from public.controlled_document_versions
   where document_id = v.document_id and status = 'current';
  if cur_label is not null
     and private.controlled_document_version_key(v.version_label)
         <= private.controlled_document_version_key(cur_label) then
    raise exception 'draft % must be a higher version than current %', v.version_label, cur_label;
  end if;

  -- A newer draft replaces the one under review.
  update public.controlled_document_versions
     set status = 'superseded'
   where document_id = v.document_id and status = 'draft';

  update public.controlled_document_versions
     set status = 'draft', file_size = p_file_size, sha256 = p_sha256
   where id = p_version_id
  returning * into v;

  update public.controlled_documents set updated_at = now() where id = v.document_id;
  return v;
end;
$$;

revoke all on function public.confirm_controlled_document_draft(uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.confirm_controlled_document_draft(uuid, bigint, text) to service_role;

-- 6. Approve a draft with an e-signature (draft -> current) ----------------

create or replace function public.approve_controlled_document_draft(
  p_version_id uuid, p_approved_by uuid, p_signature_id uuid, p_effective_date date)
returns public.controlled_document_versions
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.controlled_document_versions;
  s public.signature_records;
begin
  perform 1 from public.controlled_documents
   where id = (select document_id from public.controlled_document_versions where id = p_version_id)
   for update;
  select * into v from public.controlled_document_versions where id = p_version_id for update;
  if not found then
    raise exception 'version % not found', p_version_id;
  end if;
  if v.status <> 'draft' then
    raise exception 'version % is not a draft', p_version_id;
  end if;
  if v.sha256 is null then
    raise exception 'version % has no file hash', p_version_id;
  end if;

  select * into s from public.signature_records where id = p_signature_id;
  if not found
     or s.facility_id <> v.facility_id
     or s.document_type <> 'controlled_document'
     or s.document_id <> v.id::text
     or s.signed_by is distinct from p_approved_by
     or position(v.sha256 in s.document_label) = 0 then
    raise exception 'signature % does not approve version %', p_signature_id, p_version_id;
  end if;

  update public.controlled_document_versions
     set status = 'superseded'
   where document_id = v.document_id and status = 'current';

  update public.controlled_document_versions
     set status = 'current',
         approved_by = p_approved_by,
         approved_at = now(),
         approval_signature_id = p_signature_id,
         promoted_at = now(),
         effective_date = coalesce(p_effective_date, current_date)
   where id = p_version_id
  returning * into v;

  update public.controlled_documents set updated_at = now() where id = v.document_id;
  return v;
end;
$$;

revoke all on function public.approve_controlled_document_draft(uuid, uuid, uuid, date) from public, anon, authenticated;
grant execute on function public.approve_controlled_document_draft(uuid, uuid, uuid, date) to service_role;

commit;
