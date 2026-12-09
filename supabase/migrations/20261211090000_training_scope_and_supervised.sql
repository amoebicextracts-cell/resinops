-- Training: its own permission scope, learners see only their own records,
-- and trainer-led (supervised) sessions for staff without a login.
--
-- 1. Scope 'training'. Training used to share 'people_labor' with the
--    employees table, so anyone allowed to take training could also read
--    the staff roster (positions, pay, licences). It is now its own
--    section: a facility can give someone Training (and Production) while
--    setting People & Labor to 'none'. Members without a 'training'
--    override keep falling back to their facility role, as before.
--
-- 2. Learner privacy. Below trainer level (owner/admin/manager), a member
--    reads only their OWN training records and assignments, and only the
--    feedback they wrote. Trainers still see everything in the facility.
--
-- 3. Supervised sessions. Some staff have no ResinOps login. A trainer
--    runs the module for them on the trainer's own device: the employee
--    watches, takes the quiz and signs an on-screen attestation; the
--    trainer then e-signs the hands-on part. Recorded on the same
--    training_records row (user_id stays null):
--      supervised_by     the trainer who ran the session
--      attested_name     the name the employee typed
--      attested_at       when they signed
--      attestation_path  their drawn signature (PNG) in training-media
--
-- 4. Audit history follows the same walls. audit_logs holds full copies of
--    changed rows and was readable by every facility member, which undid
--    any section set to 'none' (e.g. the employee roster). A member now
--    reads audit rows only for tables they can view, and training history
--    only if they are a trainer.
--
-- Not applied automatically; review and run it through the disposable
-- database job (or `supabase test db`) first.

begin;

-- 1. Scope ---------------------------------------------------------------------

alter table public.table_scopes drop constraint if exists table_scopes_scope_check;
alter table public.table_scopes add constraint table_scopes_scope_check check (scope in (
  'cultivation', 'processing', 'compliance', 'people_labor', 'business', 'facility', 'training'
));

update public.table_scopes set scope = 'training'
 where table_name in ('training_modules', 'training_quiz_keys', 'training_assignments',
                      'training_records', 'training_feedback', 'training_review_links');

-- 2. Learner privacy -------------------------------------------------------------

-- The caller's own employee row in a facility (null if their login isn't linked).
create or replace function private.training_my_employee(p_facility uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select e.id from public.employees e
   where e.facility_id = p_facility and e.user_id = (select auth.uid())
   limit 1
$$;

create or replace function private.training_is_trainer(p_facility uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.member_scope_role(p_facility, 'training_records') in ('owner', 'admin', 'manager')
$$;

revoke all on function private.training_my_employee(uuid) from public, anon;
revoke all on function private.training_is_trainer(uuid) from public, anon;
grant execute on function private.training_my_employee(uuid) to authenticated;
grant execute on function private.training_is_trainer(uuid) to authenticated;

drop policy if exists facility_isolation_select on public.training_records;
create policy facility_isolation_select on public.training_records for select to authenticated
  using (
    private.can_view_facility(facility_id, 'training_records')
    and (private.training_is_trainer(facility_id) or employee_id = private.training_my_employee(facility_id))
  );

drop policy if exists facility_isolation_select on public.training_assignments;
create policy facility_isolation_select on public.training_assignments for select to authenticated
  using (
    private.can_view_facility(facility_id, 'training_assignments')
    and (private.training_is_trainer(facility_id) or employee_id = private.training_my_employee(facility_id))
  );

drop policy if exists facility_isolation_select on public.training_feedback;
create policy facility_isolation_select on public.training_feedback for select to authenticated
  using (
    private.can_view_facility(facility_id, 'training_feedback')
    and (private.training_is_trainer(facility_id) or user_id = (select auth.uid()))
  );

-- 3. Supervised sessions -------------------------------------------------------------

alter table public.training_records
  add column if not exists supervised_by uuid references auth.users(id) on delete set null,
  add column if not exists attested_name text check (attested_name is null or length(trim(attested_name)) between 1 and 120),
  add column if not exists attested_at timestamptz,
  add column if not exists attestation_path text;

-- Drawn signatures are small PNGs in the same private bucket.
update storage.buckets
   set allowed_mime_types = array['video/mp4', 'video/webm', 'text/vtt', 'image/png']
 where id = 'training-media';

-- 4. Audit history ----------------------------------------------------------------

drop policy if exists audit_logs_select_member on public.audit_logs;
create policy audit_logs_select_member on public.audit_logs for select to authenticated
  using (
    private.is_facility_member(facility_id)
    and (
      not exists (select 1 from public.table_scopes s where s.table_name = audit_logs.table_name)
      or private.can_view_facility(facility_id, audit_logs.table_name)
    )
    and (audit_logs.table_name not like 'training\_%' or private.training_is_trainer(facility_id))
  );

commit;
