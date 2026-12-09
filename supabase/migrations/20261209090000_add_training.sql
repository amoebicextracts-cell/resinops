-- Training: video training modules, quizzes, hands-on sign-off, completion
-- records with certificates, timestamped feedback, and reviewer links.
--
-- Tables (all facility-scoped, section 'people_labor'):
--   training_modules         one row per module version: title, video in the
--                            private "training-media" bucket, quiz questions
--                            (WITHOUT answers), pass mark, optional link to
--                            the controlled document version it teaches.
--   training_quiz_keys       the answers. No client grants at all: grading
--                            happens in api/training.js with the service role,
--                            so learners can never read the key.
--   training_assignments     who must take which module, with a due date.
--   training_records         one per employee per module: watch progress,
--                            quiz result, hands-on sign-off (e-signature),
--                            completion and certificate code.
--   training_feedback        comments pinned to a moment in the video, from
--                            staff or from a reviewer link, with a review
--                            status (open / resolved / wont_fix).
--   training_review_links    private links for reviewers without a login.
--                            Only a SHA-256 of the token is stored.
--
-- Clients get SELECT only (RLS by facility and section scope). Every write
-- goes through api/training.js, which re-checks the caller with
-- public.training_me() first -- same model as Document Control.
--
-- Not applied automatically; review and run it through the disposable
-- database job (or `supabase test db`) first.

begin;

create table if not exists public.training_modules (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities(id) on delete cascade,
  code text not null check (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$'),
  title text not null check (length(trim(title)) between 1 and 200),
  description text check (description is null or length(description) <= 4000),
  version_label text not null default '1.0' check (version_label ~ '^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$'),
  status text not null default 'draft' check (status in ('draft', 'active', 'retired')),
  -- The procedure this module teaches (9 NYCRR 125.13(c)(4): training
  -- tied to the SOP version in force).
  document_id uuid references public.controlled_documents(id) on delete set null,
  document_version_label text check (document_version_label is null or length(document_version_label) <= 20),
  video_path text,
  video_size bigint,
  video_sha256 text check (video_sha256 is null or video_sha256 ~ '^[0-9a-f]{64}$'),
  captions_path text,
  duration_seconds integer check (duration_seconds is null or duration_seconds between 1 and 36000),
  -- [{ "id": "q1", "prompt": "...", "options": ["...", "..."] }] -- no answers here.
  quiz jsonb not null default '[]'::jsonb check (jsonb_typeof(quiz) = 'array'),
  pass_mark integer not null default 80 check (pass_mark between 1 and 100),
  requires_signoff boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (facility_id, code, version_label)
);

create table if not exists public.training_quiz_keys (
  module_id uuid primary key references public.training_modules(id) on delete cascade,
  facility_id uuid not null references public.facilities(id) on delete cascade,
  -- { "q1": 2, "q2": 0 } : question id -> index of the correct option
  answers jsonb not null default '{}'::jsonb check (jsonb_typeof(answers) = 'object'),
  updated_at timestamptz not null default now()
);

create table if not exists public.training_assignments (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities(id) on delete cascade,
  module_id uuid not null references public.training_modules(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  due_date date,
  assigned_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (module_id, employee_id)
);

create table if not exists public.training_records (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities(id) on delete cascade,
  module_id uuid not null references public.training_modules(id) on delete restrict,
  employee_id uuid not null references public.employees(id) on delete restrict,
  user_id uuid references auth.users(id) on delete set null,
  watched_seconds integer not null default 0 check (watched_seconds >= 0),
  video_completed_at timestamptz,
  quiz_attempts integer not null default 0 check (quiz_attempts >= 0),
  quiz_score integer check (quiz_score is null or quiz_score between 0 and 100),
  quiz_passed_at timestamptz,
  signoff_by uuid references auth.users(id) on delete set null,
  signoff_name text,
  signoff_at timestamptz,
  signoff_signature_id uuid references public.signature_records(id) on delete restrict,
  signoff_notes text check (signoff_notes is null or length(signoff_notes) <= 2000),
  completed_at timestamptz,
  certificate_code text unique check (certificate_code is null or certificate_code ~ '^TRN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (module_id, employee_id)
);

create table if not exists public.training_review_links (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities(id) on delete cascade,
  module_id uuid not null references public.training_modules(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  label text not null check (length(trim(label)) between 1 and 120),
  created_by uuid references auth.users(id) on delete set null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.training_feedback (
  id uuid primary key default gen_random_uuid(),
  facility_id uuid not null references public.facilities(id) on delete cascade,
  module_id uuid not null references public.training_modules(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  review_link_id uuid references public.training_review_links(id) on delete set null,
  author_name text not null check (length(trim(author_name)) between 1 and 120),
  at_seconds numeric(8, 1) check (at_seconds is null or at_seconds >= 0),
  rating text check (rating is null or rating in ('clear', 'confusing')),
  comment text check (comment is null or length(comment) <= 4000),
  status text not null default 'open' check (status in ('open', 'resolved', 'wont_fix')),
  resolved_by uuid references auth.users(id) on delete set null,
  resolved_at timestamptz,
  resolution_note text check (resolution_note is null or length(resolution_note) <= 2000),
  created_at timestamptz not null default now(),
  check (rating is not null or (comment is not null and length(trim(comment)) > 0))
);

create index if not exists training_modules_facility_idx on public.training_modules (facility_id);
create index if not exists training_assignments_facility_idx on public.training_assignments (facility_id);
create index if not exists training_assignments_employee_idx on public.training_assignments (employee_id);
create index if not exists training_records_facility_idx on public.training_records (facility_id);
create index if not exists training_records_employee_idx on public.training_records (employee_id);
create index if not exists training_feedback_module_idx on public.training_feedback (module_id, status);
create index if not exists training_review_links_module_idx on public.training_review_links (module_id);

-- Cross-facility guard: every child row's module (and employee) must be in
-- the same facility as the row itself, whoever writes it.
create or replace function private.training_validate_facility()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.training_modules where id = new.module_id and facility_id = new.facility_id) then
    raise exception 'module % does not belong to facility %', new.module_id, new.facility_id;
  end if;
  if tg_table_name in ('training_assignments', 'training_records') then
    if not exists (select 1 from public.employees where id = new.employee_id and facility_id = new.facility_id) then
      raise exception 'employee % does not belong to facility %', new.employee_id, new.facility_id;
    end if;
  end if;
  return new;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['training_quiz_keys', 'training_assignments', 'training_records', 'training_review_links', 'training_feedback'] loop
    execute format('drop trigger if exists training_validate_facility on public.%I', t);
    execute format('create trigger training_validate_facility before insert or update on public.%I for each row execute function private.training_validate_facility()', t);
  end loop;
end $$;

-- A linked document must be in the same facility too.
create or replace function private.training_validate_document()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.document_id is not null and not exists (
    select 1 from public.controlled_documents where id = new.document_id and facility_id = new.facility_id
  ) then
    raise exception 'document % does not belong to facility %', new.document_id, new.facility_id;
  end if;
  return new;
end;
$$;

drop trigger if exists training_validate_document on public.training_modules;
create trigger training_validate_document before insert or update on public.training_modules
for each row execute function private.training_validate_document();

-- A completion is final: once signed off it can't be edited or un-signed.
create or replace function private.training_records_lock_completed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.completed_at is not null then
    raise exception 'training record % is completed and locked', old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists training_records_lock_completed on public.training_records;
create trigger training_records_lock_completed before update on public.training_records
for each row execute function private.training_records_lock_completed();

drop trigger if exists set_updated_at on public.training_modules;
create trigger set_updated_at before update on public.training_modules
for each row execute function public.handle_updated_at();
drop trigger if exists set_updated_at on public.training_records;
create trigger set_updated_at before update on public.training_records
for each row execute function public.handle_updated_at();

-- Sign-offs are e-signatures.
alter table public.signature_records drop constraint if exists signature_records_document_type_check;
alter table public.signature_records add constraint signature_records_document_type_check
  check (document_type in ('batch_record', 'sop', 'deviation', 'qc_test', 'controlled_document', 'training_signoff'));

-- RLS: read-only for clients, scoped like the Employees section.
insert into public.table_scopes (table_name, scope) values
  ('training_modules', 'people_labor'),
  ('training_quiz_keys', 'people_labor'),
  ('training_assignments', 'people_labor'),
  ('training_records', 'people_labor'),
  ('training_feedback', 'people_labor'),
  ('training_review_links', 'people_labor')
on conflict (table_name) do update set scope = excluded.scope;

do $$
declare t text;
begin
  foreach t in array array['training_modules', 'training_quiz_keys', 'training_assignments', 'training_records', 'training_feedback', 'training_review_links'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
  -- Audit everything EXCEPT the answer key: audit_facility_change copies
  -- whole rows into audit_logs, which facility members can read, so
  -- auditing training_quiz_keys would publish the answers. Changes to a
  -- quiz are still audited through training_modules.quiz (questions only).
  foreach t in array array['training_modules', 'training_assignments', 'training_records', 'training_feedback', 'training_review_links'] loop
    execute format('drop trigger if exists audit_facility_change on public.%I', t);
    execute format('create trigger audit_facility_change after insert or update or delete on public.%I for each row execute function private.audit_facility_change()', t);
  end loop;
  -- Everything except the answer key is readable by members of the section.
  foreach t in array array['training_assignments', 'training_records', 'training_feedback'] loop
    execute format('grant select on public.%I to authenticated', t);
    execute format('drop policy if exists facility_isolation_select on public.%I', t);
    execute format('create policy facility_isolation_select on public.%I for select to authenticated using (private.can_view_facility(facility_id, %L))', t, t);
  end loop;
end $$;

-- Modules: drafts are for trainers only (unreleased content and quizzes).
grant select on public.training_modules to authenticated;
drop policy if exists facility_isolation_select on public.training_modules;
create policy facility_isolation_select on public.training_modules for select to authenticated
  using (
    private.can_view_facility(facility_id, 'training_modules')
    and (status <> 'draft' or private.member_scope_role(facility_id, 'training_modules') in ('owner', 'admin', 'manager'))
  );

-- Content lock: once anyone has finished the video or attempted the quiz,
-- what they were trained on (video, quiz, pass mark, length, sign-off rule,
-- code/version) is fixed; changes go into a new version. Enforced here so
-- no API path (including an upload confirmed later) can get around it.
-- Record updates that mark progress take a share lock on the module row,
-- so a content change and a learner finishing can't interleave.
create or replace function private.training_content_locked(p_module uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.training_records
    where module_id = p_module and (video_completed_at is not null or quiz_attempts > 0 or completed_at is not null)
  )
$$;

create or replace function private.training_modules_lock_content()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.video_path, new.quiz, new.duration_seconds, new.pass_mark, new.requires_signoff, new.code, new.version_label)
     is distinct from
     (old.video_path, old.quiz, old.duration_seconds, old.pass_mark, old.requires_signoff, old.code, old.version_label)
     and private.training_content_locked(old.id) then
    raise exception 'training module % content is locked: people have already trained on it; save the change as a new version', old.id;
  end if;
  return new;
end;
$$;

drop trigger if exists training_modules_lock_content on public.training_modules;
create trigger training_modules_lock_content before update on public.training_modules
for each row execute function private.training_modules_lock_content();

create or replace function private.training_quiz_keys_lock_content()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare m uuid := coalesce(new.module_id, old.module_id);
begin
  perform 1 from public.training_modules where id = m for update;
  if private.training_content_locked(m) then
    raise exception 'training module % content is locked: people have already trained on it; save the change as a new version', m;
  end if;
  return coalesce(new, old);
end;
$$;

drop trigger if exists training_quiz_keys_lock_content on public.training_quiz_keys;
create trigger training_quiz_keys_lock_content before insert or update or delete on public.training_quiz_keys
for each row execute function private.training_quiz_keys_lock_content();

create or replace function private.training_records_share_module()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.video_completed_at is distinct from old.video_completed_at) or (new.quiz_attempts is distinct from old.quiz_attempts) then
    perform 1 from public.training_modules where id = new.module_id for share;
  end if;
  return new;
end;
$$;

drop trigger if exists training_records_share_module on public.training_records;
create trigger training_records_share_module before update on public.training_records
for each row execute function private.training_records_share_module();

-- One quiz attempt, atomically: concurrent attempts serialize on the row,
-- and once passed, a later (failing) attempt can't overwrite the score.
create or replace function public.training_record_quiz_attempt(p_record uuid, p_score integer, p_passed boolean)
returns public.training_records
language plpgsql
security definer
set search_path = ''
as $$
declare r public.training_records;
begin
  update public.training_records
     set quiz_attempts = quiz_attempts + 1,
         quiz_score = p_score,
         quiz_passed_at = case when p_passed then now() else null end
   where id = p_record and completed_at is null and quiz_passed_at is null and video_completed_at is not null
  returning * into r;
  if not found then
    raise exception 'training record % is not open for a quiz attempt', p_record;
  end if;
  return r;
end;
$$;

revoke all on function public.training_record_quiz_attempt(uuid, integer, boolean) from public, anon, authenticated;
grant execute on function public.training_record_quiz_attempt(uuid, integer, boolean) to service_role;

-- Save a quiz's questions and answer key together, in one transaction,
-- under the module row lock: either both change or neither does, so a
-- learner finishing the video mid-save can't leave new questions graded
-- against old answers. The content-lock triggers still apply.
create or replace function public.training_save_quiz(p_module uuid, p_quiz jsonb, p_answers jsonb)
returns public.training_modules
language plpgsql
security definer
set search_path = ''
as $$
declare m public.training_modules;
begin
  if jsonb_typeof(p_quiz) <> 'array' or jsonb_typeof(p_answers) <> 'object' then
    raise exception 'quiz must be an array and answers an object';
  end if;
  select * into m from public.training_modules where id = p_module for update;
  if not found then
    raise exception 'module % not found', p_module;
  end if;
  update public.training_modules set quiz = p_quiz where id = p_module returning * into m;
  insert into public.training_quiz_keys (module_id, facility_id, answers, updated_at)
  values (p_module, m.facility_id, p_answers, now())
  on conflict (module_id) do update set answers = excluded.answers, updated_at = excluded.updated_at;
  return m;
end;
$$;

revoke all on function public.training_save_quiz(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.training_save_quiz(uuid, jsonb, jsonb) to service_role;

-- Append a completion to employees.trainings in one statement, so two
-- trainers finishing different modules at once can't drop each other's
-- entry (no read-modify-write of the array in the API).
create or replace function public.training_append_employee_training(p_employee uuid, p_entry jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.employees
     set trainings = coalesce(trainings, '[]'::jsonb) || jsonb_build_array(p_entry)
   where id = p_employee;
end;
$$;

revoke all on function public.training_append_employee_training(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.training_append_employee_training(uuid, jsonb) to service_role;

-- Review links: trainers only (the token hash is useless, but the list of
-- who was invited is a trainer's business).
grant select on public.training_review_links to authenticated;
drop policy if exists facility_isolation_select on public.training_review_links;
create policy facility_isolation_select on public.training_review_links for select to authenticated
  using (private.member_scope_role(facility_id, 'training_review_links') in ('owner', 'admin', 'manager'));

-- training_quiz_keys: no client access at all, whatever the project's
-- default privileges are. Other tables: never writable from a client.
revoke all on public.training_quiz_keys from anon, authenticated;
do $$
declare t text;
begin
  foreach t in array array['training_modules', 'training_assignments', 'training_records', 'training_feedback', 'training_review_links'] loop
    execute format('revoke insert, update, delete, truncate on public.%I from anon, authenticated', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- Who is calling, as far as Training is concerned. 'manage' = trainer
-- (owner/admin/manager in the People & Labor section), 'learn' = any other
-- member who can see the section, plus their linked employee record.
create or replace function public.training_me(p_facility uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'access', case
      when private.member_scope_role(p_facility, 'training_modules') in ('owner', 'admin', 'manager') then 'manage'
      when private.can_view_facility(p_facility, 'training_modules') then 'learn'
      else 'none'
    end,
    'employee_id', (select e.id from public.employees e where e.facility_id = p_facility and e.user_id = (select auth.uid()) limit 1),
    'employee_name', (select e.name from public.employees e where e.facility_id = p_facility and e.user_id = (select auth.uid()) limit 1)
  )
$$;

revoke all on function public.training_me(uuid) from public, anon;
grant execute on function public.training_me(uuid) to authenticated;

-- Private bucket for training videos and captions. No client policy: all
-- access through api/training.js (signed URLs). 300 MB covers a 15-minute
-- 1080p slide video with room to spare; the project-wide upload limit in
-- Supabase settings must be at least this high.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('training-media', 'training-media', false, 314572800,
        array['video/mp4', 'video/webm', 'text/vtt'])
on conflict (id) do nothing;

commit;
