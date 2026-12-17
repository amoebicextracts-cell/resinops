begin;

create extension if not exists pgtap with schema extensions;
select plan(43);

insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('16000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tr-owner-a@resinops.test', '', now(), '{}', '{}', now(), now()),
  ('26000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tr-owner-b@resinops.test', '', now(), '{}', '{}', now(), now()),
  ('36000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tr-member-a@resinops.test', '', now(), '{}', '{}', now(), now()),
  ('46000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tr-scoped-a@resinops.test', '', now(), '{}', '{}', now(), now()),
  ('56000000-0000-0000-0000-000000000005', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tr-floor-a@resinops.test', '', now(), '{}', '{}', now(), now());

insert into public.facilities (id, facility_name, created_by) values
  ('c6000000-0000-0000-0000-000000000001', 'TR Facility A', '16000000-0000-0000-0000-000000000001'),
  ('d6000000-0000-0000-0000-000000000002', 'TR Facility B', '26000000-0000-0000-0000-000000000002');

insert into public.facility_members (facility_id, user_id, role, accepted_at) values
  ('c6000000-0000-0000-0000-000000000001', '16000000-0000-0000-0000-000000000001', 'owner', now()),
  ('c6000000-0000-0000-0000-000000000001', '36000000-0000-0000-0000-000000000003', 'member', now()),
  ('d6000000-0000-0000-0000-000000000002', '26000000-0000-0000-0000-000000000002', 'owner', now());
-- A manager whose Training section is switched off.
insert into public.facility_members (facility_id, user_id, role, scope_roles, accepted_at)
values ('c6000000-0000-0000-0000-000000000001', '46000000-0000-0000-0000-000000000004', 'manager', '{"training": "none"}', now());
-- Floor staff: Training yes, People & Labor (the roster) walled off.
insert into public.facility_members (facility_id, user_id, role, scope_roles, accepted_at)
values ('c6000000-0000-0000-0000-000000000001', '56000000-0000-0000-0000-000000000005', 'member', '{"people_labor": "none"}', now());

insert into public.employees (id, facility_id, name, user_id) values
  ('e6000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'Member A', '36000000-0000-0000-0000-000000000003'),
  ('e6000000-0000-0000-0000-000000000002', 'c6000000-0000-0000-0000-000000000001', 'Unlinked A', null),
  ('f6000000-0000-0000-0000-000000000003', 'd6000000-0000-0000-0000-000000000002', 'Staff B', null);

select ok(not has_table_privilege('authenticated', 'public.training_quiz_keys', 'SELECT'), 'clients have no access to quiz answers');
select is((select scope from public.table_scopes where table_name = 'training_records'), 'training', 'training has its own permission scope');
select ok(not has_table_privilege('authenticated', 'public.training_records', 'UPDATE'), 'clients cannot write training records');
select ok(has_table_privilege('service_role', 'public.training_records', 'UPDATE'), 'the service-role API can write training records');

-- Seeded as the API would (service role / owner).
insert into public.training_modules (id, facility_id, code, title, status, quiz, video_path, duration_seconds) values
  ('a9000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'M12-VAPECAP', 'Capping', 'active', '[{"id":"q1","prompt":"x","options":["a","b"]}]', 'p/v.mp4', 600),
  ('b9000000-0000-0000-0000-000000000002', 'd6000000-0000-0000-0000-000000000002', 'B-MOD', 'B module', 'active', '[]', 'p/b.mp4', 300);
insert into public.training_quiz_keys (module_id, facility_id, answers)
values ('a9000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', '{"q1": 1}');
insert into public.training_records (id, facility_id, module_id, employee_id, user_id, watched_seconds)
values ('aa000000-0000-0000-0000-000000000001', 'c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'e6000000-0000-0000-0000-000000000001', '36000000-0000-0000-0000-000000000003', 120);
insert into public.training_review_links (facility_id, module_id, token_hash, label, expires_at)
values ('c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', repeat('a', 64), 'Luke', now() + interval '14 days');
insert into public.training_feedback (facility_id, module_id, author_name, at_seconds, rating)
values ('c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'Member A', 75, 'confusing');

select throws_ok(
  $$insert into public.training_records (facility_id, module_id, employee_id)
    values ('d6000000-0000-0000-0000-000000000002', 'a9000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000003')$$,
  'P0001', null, 'a record cannot use another facility''s module'
);
select throws_ok(
  $$insert into public.training_assignments (facility_id, module_id, employee_id)
    values ('c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000003')$$,
  'P0001', null, 'a module cannot be assigned to another facility''s employee'
);
select throws_ok(
  $$update public.training_records set certificate_code = 'TRN-1' where id = 'aa000000-0000-0000-0000-000000000001'$$,
  '23514', null, 'certificate codes must match the TRN-XXXX-XXXX-XXXX format'
);
select throws_ok(
  $$insert into public.training_feedback (facility_id, module_id, author_name) values ('c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'Empty')$$,
  '23514', null, 'feedback needs a comment or a rating'
);
select lives_ok(
  $$insert into public.signature_records (facility_id, signed_by, document_type, document_id, document_label, sha256, storage_path)
    values ('c6000000-0000-0000-0000-000000000001', '16000000-0000-0000-0000-000000000001', 'training_signoff', 'aa000000-0000-0000-0000-000000000001', 'Hands-on sign-off', repeat('c', 64), 's/x')$$,
  'sign-offs can be recorded as e-signatures'
);

select is(
  (select count(*) from public.audit_logs where table_name = 'training_quiz_keys'),
  0::bigint, 'quiz answers are never copied into the (member-readable) audit log'
);

-- A draft module in facility A, for the visibility checks below.
insert into public.training_modules (id, facility_id, code, title, status)
values ('a9000000-0000-0000-0000-000000000003', 'c6000000-0000-0000-0000-000000000001', 'M99-DRAFT', 'Unreleased', 'draft');

-- Content lock: once someone has finished the video, the video and quiz are fixed.
insert into public.training_modules (id, facility_id, code, title, status, quiz, video_path, duration_seconds)
values ('a9000000-0000-0000-0000-000000000004', 'c6000000-0000-0000-0000-000000000001', 'M50-LOCK', 'Locked', 'active', '[{"id":"q1","prompt":"x","options":["a","b"]}]', 'p/lock.mp4', 300);
insert into public.training_quiz_keys (module_id, facility_id, answers)
values ('a9000000-0000-0000-0000-000000000004', 'c6000000-0000-0000-0000-000000000001', '{"q1": 0}');
insert into public.training_records (id, facility_id, module_id, employee_id, watched_seconds, video_completed_at)
values ('aa000000-0000-0000-0000-000000000004', 'c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000004', 'e6000000-0000-0000-0000-000000000002', 300, now());
select throws_ok(
  $$update public.training_modules set video_path = 'p/other.mp4' where id = 'a9000000-0000-0000-0000-000000000004'$$,
  'P0001', null, 'a video cannot be replaced once someone has trained on the version'
);
select throws_ok(
  $$update public.training_quiz_keys set answers = '{"q1": 1}' where module_id = 'a9000000-0000-0000-0000-000000000004'$$,
  'P0001', null, 'quiz answers cannot change once someone has trained on the version'
);
select lives_ok(
  $$update public.training_modules set status = 'retired', title = 'Locked (retired)' where id = 'a9000000-0000-0000-0000-000000000004'$$,
  'a locked version can still be renamed or retired'
);

-- Questions and answers are saved together, or not at all.
select public.training_save_quiz('a9000000-0000-0000-0000-000000000003', '[{"id":"q1","prompt":"new","options":["a","b"]}]', '{"q1": 1}');
select results_eq(
  $$select m.quiz -> 0 ->> 'prompt', k.answers ->> 'q1' from public.training_modules m
    join public.training_quiz_keys k on k.module_id = m.id where m.id = 'a9000000-0000-0000-0000-000000000003'$$,
  $$values ('new', '1')$$,
  'saving a quiz writes the questions and the answer key together'
);
select throws_ok(
  $$select public.training_save_quiz('a9000000-0000-0000-0000-000000000004', '[{"id":"q1","prompt":"changed","options":["a","b"]}]', '{"q1": 1}')$$,
  'P0001', null, 'a quiz save on a locked version is refused'
);
select is(
  (select quiz -> 0 ->> 'prompt' from public.training_modules where id = 'a9000000-0000-0000-0000-000000000004'),
  'x', 'a refused quiz save leaves the questions unchanged'
);
select throws_ok(
  $$update public.training_modules set document_version_label = '9.9' where id = 'a9000000-0000-0000-0000-000000000004'$$,
  'P0001', null, 'the SOP version a module teaches is locked once people have trained on it'
);
select throws_ok(
  $$update public.training_modules set video_path = null, external_video_url = 'https://www.youtube.com/watch?v=ZctmImdCdOA' where id = 'a9000000-0000-0000-0000-000000000004'$$,
  'P0001', null, 'a version people trained on cannot switch to a YouTube video'
);

-- YouTube videos: one canonical link, and never alongside an uploaded file.
select throws_ok(
  $$update public.training_modules set external_video_url = 'https://example.com/watch?v=ZctmImdCdOA' where id = 'a9000000-0000-0000-0000-000000000003'$$,
  '23514', null, 'only a canonical YouTube watch link is stored'
);
select throws_ok(
  $$update public.training_modules set external_video_url = 'https://www.youtube.com/watch?v=ZctmImdCdOA', video_path = 'p/x.mp4' where id = 'a9000000-0000-0000-0000-000000000003'$$,
  '23514', null, 'a module cannot have both an uploaded video and a YouTube link'
);

-- Quiz attempts are atomic and a pass can't be overwritten.
select public.training_record_quiz_attempt('aa000000-0000-0000-0000-000000000004', 90, true);
select throws_ok(
  $$select public.training_record_quiz_attempt('aa000000-0000-0000-0000-000000000004', 40, false)$$,
  'P0001', null, 'a later attempt cannot overwrite a recorded pass'
);
select is(
  (select quiz_score from public.training_records where id = 'aa000000-0000-0000-0000-000000000004'),
  90, 'the passing score is kept'
);

-- Completing a record locks it.
update public.training_records set completed_at = now(), certificate_code = 'TRN-ABCD-EFGH-JKMN' where id = 'aa000000-0000-0000-0000-000000000001';
select throws_ok(
  $$update public.training_records set quiz_score = 100 where id = 'aa000000-0000-0000-0000-000000000001'$$,
  'P0001', null, 'a completed training record cannot be changed'
);

set local role authenticated;
select set_config('request.jwt.claim.role', 'authenticated', true);

-- Learner (member) in facility A.
select set_config('request.jwt.claim.sub', '36000000-0000-0000-0000-000000000003', true);
select is((select count(*) from public.training_modules where status <> 'draft'), 2::bigint, 'a learner sees their facility''s released modules');
select is((select count(*) from public.training_modules where status = 'draft'), 0::bigint, 'a learner cannot read draft modules');
select throws_ok(
  $$select public.training_record_quiz_attempt('aa000000-0000-0000-0000-000000000004', 100, true)$$,
  '42501', null, 'clients cannot record quiz attempts directly'
);
select is(public.training_me('c6000000-0000-0000-0000-000000000001') ->> 'access', 'learn', 'a member is a learner');
select is((select count(*) from public.training_records), 1::bigint, 'a learner sees only their own training records');
select is((select count(*) from public.training_feedback), 0::bigint, 'a learner sees only feedback they wrote');
select is((select count(*) from public.audit_logs where table_name like 'training\_%'), 0::bigint, 'a learner cannot read training audit history');
select is(public.training_me('c6000000-0000-0000-0000-000000000001') ->> 'employee_id', 'e6000000-0000-0000-0000-000000000001', 'training_me returns the caller''s linked employee');
select throws_ok($$select * from public.training_quiz_keys$$, '42501', null, 'a learner cannot read the quiz answers');
select is((select count(*) from public.training_review_links), 0::bigint, 'a learner cannot list review links');
select throws_ok(
  $$insert into public.training_feedback (facility_id, module_id, author_name, rating) values ('c6000000-0000-0000-0000-000000000001', 'a9000000-0000-0000-0000-000000000001', 'forged', 'clear')$$,
  '42501', null, 'clients cannot write feedback directly'
);

-- Owner A: trainer.
select set_config('request.jwt.claim.sub', '16000000-0000-0000-0000-000000000001', true);
select is(public.training_me('c6000000-0000-0000-0000-000000000001') ->> 'access', 'manage', 'an owner is a trainer');
select is((select count(*) from public.training_review_links), 1::bigint, 'a trainer lists their facility''s review links');
select is((select count(*) from public.training_modules where status = 'draft'), 1::bigint, 'a trainer can read draft modules');
select ok((select count(*) from public.audit_logs where table_name = 'training_records') > 0, 'a trainer can read training audit history');

-- Manager with People & Labor switched off.
select set_config('request.jwt.claim.sub', '46000000-0000-0000-0000-000000000004', true);
select is(public.training_me('c6000000-0000-0000-0000-000000000001') ->> 'access', 'none', 'a Training override of none blocks Training');

-- Floor staff with the roster walled off can still train.
select set_config('request.jwt.claim.sub', '56000000-0000-0000-0000-000000000005', true);
select is(public.training_me('c6000000-0000-0000-0000-000000000001') ->> 'access', 'learn', 'People & Labor set to none does not block Training');
select is((select count(*) from public.employees), 0::bigint, 'with People & Labor set to none the employee roster stays hidden');
select is((select count(*) from public.audit_logs where table_name = 'employees'), 0::bigint, 'nor can the roster be read through audit history');

-- Owner B sees nothing of facility A.
select set_config('request.jwt.claim.sub', '26000000-0000-0000-0000-000000000002', true);
select is((select count(*) from public.training_records), 0::bigint, 'another facility cannot see training records');

select * from finish();
rollback;
