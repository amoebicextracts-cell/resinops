begin;

create extension if not exists pgtap with schema extensions;
select plan(6);

insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('17000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'ip-owner@resinops.test', '', now(), '{}', '{}', now(), now());

insert into public.facilities (id, facility_name, created_by) values
  ('c7000000-0000-0000-0000-000000000001', 'IP Facility', '17000000-0000-0000-0000-000000000001');

insert into public.employees (id, facility_id, name, user_id) values
  ('e7000000-0000-0000-0000-000000000001', 'c7000000-0000-0000-0000-000000000001', 'Paper Trainee', null),
  ('e7000000-0000-0000-0000-000000000002', 'c7000000-0000-0000-0000-000000000001', 'Online Trainee', null),
  ('e7000000-0000-0000-0000-000000000003', 'c7000000-0000-0000-0000-000000000001', 'No Paper Trainee', null);

insert into public.training_modules (id, facility_id, code, title, status) values
  ('a7000000-0000-0000-0000-000000000001', 'c7000000-0000-0000-0000-000000000001', 'IP-1', 'In person module', 'active');

insert into public.training_records (id, facility_id, module_id, employee_id, completed_at, quiz_score,
                                     in_person_on, in_person_by, in_person_trainer_name, in_person_evidence) values
  ('b7000000-0000-0000-0000-000000000001', 'c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000001',
   'e7000000-0000-0000-0000-000000000001', now(), 100, current_date, '17000000-0000-0000-0000-000000000001', 'Trainer', 'Signed paper quiz on file');
insert into public.training_records (id, facility_id, module_id, employee_id, completed_at, quiz_score) values
  ('b7000000-0000-0000-0000-000000000002', 'c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000001',
   'e7000000-0000-0000-0000-000000000002', now(), 100);

select throws_ok(
  $$ insert into public.training_records (facility_id, module_id, employee_id, in_person_on)
     values ('c7000000-0000-0000-0000-000000000001', 'a7000000-0000-0000-0000-000000000001', 'e7000000-0000-0000-0000-000000000003', current_date) $$,
  '23514', null, 'an in-person record needs a trainer and the paper record on file');

select lives_ok(
  $$ update public.training_records set attested_name = 'Paper Trainee', attested_at = now(), attestation_path = 'x/attest.png'
     where id = 'b7000000-0000-0000-0000-000000000001' $$,
  'the employee can add their e-signature to a completed in-person record');

select throws_ok(
  $$ update public.training_records set attested_name = 'Paper Trainee', attested_at = now(), attestation_path = 'x/again.png'
     where id = 'b7000000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'the employee signature can only be added once');

select throws_ok(
  $$ update public.training_records set quiz_score = 50 where id = 'b7000000-0000-0000-0000-000000000001' $$,
  'P0001', null, 'everything else on a completed in-person record stays locked');

select throws_ok(
  $$ update public.training_records set attested_name = 'Online Trainee', attested_at = now(), attestation_path = 'x/y.png'
     where id = 'b7000000-0000-0000-0000-000000000002' $$,
  'P0001', null, 'completed online records stay fully locked');

select is((select attestation_path from public.training_records where id = 'b7000000-0000-0000-0000-000000000001'),
  'x/attest.png', 'the first signature is the one kept');

select * from finish();
rollback;
