-- ============================================================
-- Training: record in-person (classroom / group) training
--
-- A trainer can record that an employee completed a module in person:
-- they watched the video with the group and passed a paper quiz. The
-- trainer e-signs the record (password-verified, like a hands-on
-- sign-off) and it completes with a certificate.
--
-- The employee's own e-signature can come later: the signed paper is the
-- record until then. A completed in-person record stays open for exactly
-- one change, once: adding that employee signature (attested_name,
-- attested_at, attestation_path). Everything else stays locked.
-- ============================================================

begin;

alter table public.training_records
  add column if not exists in_person_on date,
  add column if not exists in_person_by uuid references auth.users(id) on delete set null,
  add column if not exists in_person_trainer_name text
    check (in_person_trainer_name is null or length(trim(in_person_trainer_name)) between 1 and 200),
  add column if not exists in_person_evidence text
    check (in_person_evidence is null or length(trim(in_person_evidence)) between 1 and 500);

alter table public.training_records drop constraint if exists training_records_in_person_complete;
alter table public.training_records add constraint training_records_in_person_complete
  check (in_person_on is null or ((in_person_by is not null or in_person_trainer_name is not null) and in_person_evidence is not null));

create or replace function private.training_records_lock_completed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  sig_cols text[] := array['attested_name', 'attested_at', 'attestation_path', 'updated_at'];
begin
  if old.completed_at is not null then
    -- In-person completion: the employee may add their e-signature once.
    if old.in_person_on is not null
       and old.attested_at is null
       and new.attested_at is not null
       and new.attested_name is not null
       and new.attestation_path is not null
       and (to_jsonb(new) - sig_cols) = (to_jsonb(old) - sig_cols) then
      return new;
    end if;
    raise exception 'training record % is completed and locked', old.id;
  end if;
  return new;
end;
$$;

commit;
