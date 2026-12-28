import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkSignoffSignature,
  createCertificateCode,
  createReviewToken,
  gradeQuiz,
  hashToken,
  isReviewToken,
  isVideoComplete,
  joinQuiz,
  nextWatchedSeconds,
  buildMediaPath,
  splitQuiz,
  validateAssign,
  validateFeedback,
  validateMediaUpload,
  validateModuleSave,
  validateProgress,
  validateQuizSubmit,
  validateReviewLinkCreate,
  validateSignoff,
  SIGNOFF_SIGNATURE_MAX_AGE_MS,
  decodeSignaturePng, namesMatch, needsAttestation, validateAttest,
  inPersonProblem, inPersonTimestamp, validateInPersonAttest, validateInPersonPrepare, validateInPersonRecord,
  needsEmployeeEsign as apiNeedsEmployeeEsign,
} from '../api/_training.js';
import {
  certificateFacts,
  certificateFileName,
  cleanQuestions,
  dueState,
  feedbackSummary,
  fmtClock, parseClock,
  quizProblems,
  reviewTokenFromPath,
  signoffQueue, supervisableStaff,
  needsEmployeeEsign, inPersonCandidates,
  sortFeedback,
  trainingStatus,
  watchPercent,
} from '../src/lib/training.js';

const MOD = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const REC = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const SIG = '9b2d6e1c-1f6a-4c3e-8a7b-2d4c6e8f0a1b';
const USER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

const editorQuiz = [
  { prompt: 'When do you stop the line?', options: ['Never', 'Two consecutive fails', 'End of shift'], answer: 1 },
  { id: 'temp', prompt: 'Sealer setpoint?', options: ['93 C', '200 C'], answer: 1 },
];

test('the quiz splits into public questions and a private key', () => {
  const { quiz, answers, error } = splitQuiz(editorQuiz);
  assert.equal(error, undefined);
  assert.deepEqual(quiz.map(q => q.id), ['q1', 'temp']);
  assert.ok(quiz.every(q => !('answer' in q)), 'answers never leave the key');
  assert.deepEqual(answers, { q1: 1, temp: 1 });
  assert.deepEqual(joinQuiz(quiz, answers).map(q => q.answer), [1, 1]);
});

test('quiz validation catches unmarked answers, too few options and duplicates', () => {
  assert.match(splitQuiz([{ prompt: 'x', options: ['a', 'b'] }]).error, /correct option/);
  assert.match(splitQuiz([{ prompt: 'x', options: ['a'], answer: 0 }]).error, /2 to 6/);
  assert.match(splitQuiz([{ prompt: '', options: ['a', 'b'], answer: 0 }]).error, /prompt/);
  assert.match(splitQuiz('nope').error, /list/);
  const dup = splitQuiz([{ id: 'a', prompt: 'x', options: ['a', 'b'], answer: 0 }, { id: 'a', prompt: 'y', options: ['a', 'b'], answer: 1 }]);
  assert.equal(new Set(dup.quiz.map(q => q.id)).size, 2);
});

test('grading scores against the key and reports missed questions only', () => {
  const { quiz, answers } = splitQuiz(editorQuiz);
  assert.deepEqual(gradeQuiz(quiz, answers, { q1: 1, temp: 1 }), { total: 2, correct: 2, score: 100, missed: [] });
  assert.deepEqual(gradeQuiz(quiz, answers, { q1: 0, temp: 1 }), { total: 2, correct: 1, score: 50, missed: ['q1'] });
  assert.equal(gradeQuiz(quiz, answers, {}).score, 0);
  assert.equal(gradeQuiz([], {}, {}).score, 100);
});

test('watch progress never goes back, never passes the end, and can\'t be skipped ahead', () => {
  assert.equal(nextWatchedSeconds({ previous: 100, reported: 50, duration: 600, secondsSinceLastReport: 10 }), 100);
  assert.equal(nextWatchedSeconds({ previous: 100, reported: 110, duration: 600, secondsSinceLastReport: 10 }), 110);
  // Seeking to the end after 10 s only credits ~2x real time plus slack.
  assert.equal(nextWatchedSeconds({ previous: 100, reported: 600, duration: 600, secondsSinceLastReport: 10 }), 135);
  assert.equal(nextWatchedSeconds({ previous: 590, reported: 700, duration: 600, secondsSinceLastReport: 30 }), 600);
  assert.equal(isVideoComplete(570, 600), true);
  assert.equal(isVideoComplete(569, 600), false);
  assert.equal(isVideoComplete(500, null), false);
});

test('review tokens are random, hashed for storage and path-safe', () => {
  const a = createReviewToken(), b = createReviewToken();
  assert.notEqual(a, b);
  assert.ok(isReviewToken(a));
  assert.equal(hashToken(a).length, 64);
  assert.notEqual(hashToken(a), a);
  assert.equal(reviewTokenFromPath(`/review/${a}`), a);
  assert.equal(reviewTokenFromPath(`/review/${a}/`), a);
  assert.equal(reviewTokenFromPath('/review/short'), null);
  assert.equal(reviewTokenFromPath('/'), null);
  assert.equal(isReviewToken('../../etc'), false);
});

test('certificate codes match the database format and avoid ambiguous characters', () => {
  for (let i = 0; i < 50; i++) {
    const c = createCertificateCode();
    assert.match(c, /^TRN-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.doesNotMatch(c.slice(4), /[01OIL]/);
  }
});

test('module save validation', () => {
  const ok = { facilityId: 'f', module: { code: 'M12-VAPECAP', title: 'Capping', versionLabel: '1.0', questions: editorQuiz, passMark: 80 } };
  assert.equal(validateModuleSave(ok), null);
  assert.match(validateModuleSave({ ...ok, module: { ...ok.module, code: '../x' } }), /code/);
  assert.match(validateModuleSave({ ...ok, module: { ...ok.module, versionLabel: 'v1' } }), /Version/);
  assert.match(validateModuleSave({ ...ok, module: { ...ok.module, passMark: 0 } }), /Pass mark/);
  assert.match(validateModuleSave({ ...ok, module: { ...ok.module, status: 'live' } }), /status/);
  assert.match(validateModuleSave({ ...ok, module: { ...ok.module, questions: [{ prompt: 'x', options: ['a', 'b'] }] } }), /correct option/);
  assert.match(validateModuleSave({ ...ok, moduleId: 'abc' }), /moduleId/);
});

test('media uploads are limited to video/captions types and sizes', () => {
  const v = { facilityId: 'f', moduleId: MOD, kind: 'video', fileName: 'M12.mp4', mimeType: 'video/mp4', fileSize: 40 * 1024 * 1024 };
  assert.equal(validateMediaUpload(v), null);
  assert.match(validateMediaUpload({ ...v, mimeType: 'application/pdf' }), /MP4/);
  assert.match(validateMediaUpload({ ...v, fileSize: 301 * 1024 * 1024 }), /under 300 MB/);
  assert.equal(validateMediaUpload({ ...v, kind: 'captions', fileName: 'M12.vtt', mimeType: 'text/vtt', fileSize: 2000 }), null);
  assert.match(validateMediaUpload({ ...v, kind: 'captions', mimeType: 'video/mp4' }), /WebVTT/);
  assert.match(buildMediaPath('fac', MOD, 'video', '../../x y.mp4'), new RegExp(`^fac/${MOD}/video-\\d+-x-y\\.mp4$`));
});

test('learner payloads', () => {
  assert.equal(validateProgress({ facilityId: 'f', moduleId: MOD, position: 12.5 }), null);
  assert.match(validateProgress({ facilityId: 'f', moduleId: MOD, position: -1 }), /position/);
  assert.equal(validateQuizSubmit({ facilityId: 'f', moduleId: MOD, answers: { q1: 1 } }), null);
  assert.match(validateQuizSubmit({ facilityId: 'f', moduleId: MOD, answers: { q1: 'b' } }), /option/);
  assert.match(validateQuizSubmit({ facilityId: 'f', moduleId: MOD, answers: [] }), /object/);
});

test('feedback needs a comment or rating; review-link feedback needs a name', () => {
  const staff = { facilityId: 'f', moduleId: MOD, atSeconds: 75, comment: 'Lever is different on our press' };
  assert.equal(validateFeedback(staff), null);
  assert.equal(validateFeedback({ facilityId: 'f', moduleId: MOD, rating: 'confusing' }), null);
  assert.match(validateFeedback({ facilityId: 'f', moduleId: MOD }), /comment or a rating/);
  assert.match(validateFeedback({ ...staff, rating: 'meh' }), /rating/);
  const token = createReviewToken();
  assert.equal(validateFeedback({ token, authorName: 'Luke', comment: 'ok' }), null);
  assert.match(validateFeedback({ token, comment: 'ok' }), /name/);
  assert.match(validateFeedback({ token: 'bad', authorName: 'Luke', comment: 'ok' }), /review link/);
});

test('assign, review links and sign-off payloads', () => {
  assert.equal(validateAssign({ facilityId: 'f', moduleId: MOD, employeeIds: [REC], dueDate: '2026-12-31' }), null);
  assert.match(validateAssign({ facilityId: 'f', moduleId: MOD, employeeIds: [] }), /employeeIds/);
  assert.match(validateAssign({ facilityId: 'f', moduleId: MOD, employeeIds: [REC], dueDate: '12/31' }), /dueDate/);
  assert.equal(validateReviewLinkCreate({ facilityId: 'f', moduleId: MOD, label: 'Luke', days: 14 }), null);
  assert.match(validateReviewLinkCreate({ facilityId: 'f', moduleId: MOD, label: 'Luke', days: 365 }), /days/);
  assert.equal(validateSignoff({ facilityId: 'f', recordId: REC, signatureId: SIG }), null);
  assert.match(validateSignoff({ facilityId: 'f', recordId: REC }), /signatureId/);
});

test('a sign-off signature must be the trainer\'s, for this record, and fresh', () => {
  const now = Date.parse('2026-12-09T15:00:00Z');
  const sig = { facility_id: 'f', document_type: 'training_signoff', document_id: REC, signed_by: USER, signed_at: '2026-12-09T14:59:00Z' };
  const ctx = { facilityId: 'f', recordId: REC, userId: USER, now };
  assert.equal(checkSignoffSignature(sig, ctx), null);
  assert.match(checkSignoffSignature(null, ctx), /not found/);
  assert.match(checkSignoffSignature({ ...sig, document_type: 'sop' }, ctx), /different record/);
  assert.match(checkSignoffSignature({ ...sig, document_id: MOD }, ctx), /different record/);
  assert.match(checkSignoffSignature({ ...sig, signed_by: 'x' }, ctx), /signer/);
  assert.match(checkSignoffSignature({ ...sig, facility_id: 'g' }, ctx), /facility/);
  assert.match(checkSignoffSignature(sig, { ...ctx, now: Date.parse(sig.signed_at) + SIGNOFF_SIGNATURE_MAX_AGE_MS + 1 }), /expired/);
});

test('status, progress and queues', () => {
  const m = { id: 'm', quiz: [{ id: 'q1' }], requires_signoff: true, duration_seconds: 600 };
  assert.equal(trainingStatus(null, m), 'not_started');
  assert.equal(trainingStatus({ watched_seconds: 30 }, m), 'watching');
  assert.equal(trainingStatus({ video_completed_at: 'x' }, m), 'quiz');
  assert.equal(trainingStatus({ video_completed_at: 'x', quiz_passed_at: 'y' }, m), 'awaiting_signoff');
  assert.equal(trainingStatus({ video_completed_at: 'x' }, { ...m, quiz: [] }), 'awaiting_signoff');
  assert.equal(trainingStatus({ completed_at: 'z' }, m), 'complete');
  assert.equal(watchPercent({ watched_seconds: 300 }, m), 50);
  const recs = [
    { id: 1, module_id: 'm', video_completed_at: 'x', quiz_passed_at: 'y' },
    { id: 2, module_id: 'm', video_completed_at: 'x' },
    { id: 3, module_id: 'm', video_completed_at: 'x', quiz_passed_at: 'y', completed_at: 'z' },
  ];
  assert.deepEqual(signoffQueue(recs, [m]).map(r => r.id), [1]);
  assert.deepEqual(signoffQueue(recs, [{ ...m, requires_signoff: false }]), []);
});

test('due dates, feedback summaries and ordering', () => {
  assert.equal(dueState({ due_date: '2026-12-01' }, null, '2026-12-09'), 'overdue');
  assert.equal(dueState({ due_date: '2026-12-12' }, null, '2026-12-09'), 'due_soon');
  assert.equal(dueState({ due_date: '2027-01-30' }, null, '2026-12-09'), null);
  assert.equal(dueState({ due_date: '2026-12-01' }, { completed_at: 'x' }, '2026-12-09'), null);
  const fb = [
    { id: 'a', module_id: 'm', status: 'resolved', at_seconds: 10, rating: 'clear', created_at: '1' },
    { id: 'b', module_id: 'm', status: 'open', at_seconds: 90, rating: 'confusing', created_at: '2' },
    { id: 'c', module_id: 'm', status: 'open', at_seconds: 30, created_at: '3', comment: 'x' },
  ];
  assert.deepEqual(feedbackSummary(fb).m, { open: 2, confusing: 1, clear: 1, total: 3 });
  assert.deepEqual(sortFeedback(fb).map(f => f.id), ['c', 'b', 'a']);
});

test('quiz editor helpers clean options and remap the answer', () => {
  const cleaned = cleanQuestions([{ prompt: ' Q ', options: ['', 'a', ' ', 'b'], answer: 3 }]);
  assert.deepEqual(cleaned, [{ prompt: 'Q', options: ['a', 'b'], answer: 1 }]);
  assert.deepEqual(quizProblems(cleaned), []);
  assert.equal(quizProblems([{ prompt: 'Q', options: ['a', 'b'], answer: null }]).length, 1);
  assert.equal(fmtClock(75), '1:15');
  assert.equal(fmtClock(3725), '1:02:05');
});

test('certificate facts and file names', () => {
  const facts = certificateFacts({
    record: { completed_at: '2026-12-09T15:00:00Z', video_completed_at: '2026-12-08T15:00:00Z', quiz_score: 90, quiz_attempts: 1, signoff_at: '2026-12-09T15:00:00Z', signoff_name: 'Alex Marzec', certificate_code: 'TRN-ABCD-EFGH-JKMN' },
    module: { title: 'Vape Cartridge Capping', code: 'M12-VAPECAP', version_label: '1.0', quiz: [{ id: 'q1' }], pass_mark: 80, document_version_label: '1.0' },
    employee: { name: 'Mary Plano' },
    document: { doc_key: 'GCC-NY-VAPECAP-001', title: 'Vape Capping' },
  });
  assert.equal(facts.employee, 'Mary Plano');
  assert.match(facts.procedure, /GCC-NY-VAPECAP-001 v1.0/);
  assert.match(facts.quiz, /90% \(pass mark 80%, 1 attempt\)/);
  assert.match(facts.signoff, /Alex Marzec/);
  assert.equal(certificateFileName('Mary Plano', 'M12-VAPECAP', 'TRN-ABCD-EFGH-JKMN'), 'Training-Certificate_Mary-Plano_M12-VAPECAP_TRN-ABCD-EFGH-JKMN.pdf');
});

test('a certificate renders to a one-page landscape PDF', async () => {
  const { jsPDF } = await import('jspdf');
  const { drawCertificate } = await import('../src/lib/training.js');
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'letter' });
  drawCertificate(pdf, {
    employee: 'Mary Plano', title: 'Vape Cartridge Capping', code: 'M12-VAPECAP', version: '1.0',
    procedure: 'GCC-NY-VAPECAP-001 v1.0 - Vape Capping', completed: 'December 9, 2026', watched: 'December 8, 2026',
    quiz: '90% (pass mark 80%, 1 attempt)', signoff: 'Alex Marzec on December 9, 2026', certificateCode: 'TRN-ABCD-EFGH-JKMN',
  }, 'GCC Operations NY');
  const bytes = pdf.output('arraybuffer');
  assert.ok(bytes.byteLength > 1000);
  assert.equal(pdf.getNumberOfPages(), 1);
  assert.match(new TextDecoder('latin1').decode(new Uint8Array(bytes)), /TRN-ABCD-EFGH-JKMN/);
});

// ---- Review fixes ----

test('a missing or partial answer key never lets anyone pass', async () => {
  const { quizKeyComplete, quizFullyAnswered } = await import('../api/_training.js');
  const { quiz, answers } = splitQuiz(editorQuiz);
  assert.equal(quizKeyComplete(quiz, answers), true);
  assert.equal(quizKeyComplete(quiz, {}), false);
  assert.equal(quizKeyComplete(quiz, { q1: 1 }), false);
  assert.equal(quizKeyComplete(quiz, { q1: 1, temp: 7 }), false, 'answer index out of range');
  // Unanswered questions against an empty key used to compare undefined === undefined.
  assert.equal(gradeQuiz(quiz, {}, {}).score, 0);
  assert.equal(gradeQuiz(quiz, answers, {}).score, 0);
  assert.equal(quizFullyAnswered(quiz, { q1: 1 }), false);
  assert.equal(quizFullyAnswered(quiz, { q1: 1, temp: 0 }), true);
});

test('an unchanged quiz is recognised, so status-only saves are not content changes', async () => {
  const { sameQuiz } = await import('../api/_training.js');
  const a = splitQuiz(editorQuiz);
  const b = splitQuiz(editorQuiz.map(q => ({ ...q })));
  assert.equal(sameQuiz(a.quiz, a.answers, b.quiz, b.answers), true);
  const c = splitQuiz(editorQuiz.map((q, i) => (i === 0 ? { ...q, answer: 2 } : q)));
  assert.equal(sameQuiz(a.quiz, a.answers, c.quiz, c.answers), false, 'a changed answer is a change');
  const d = splitQuiz(editorQuiz.map((q, i) => (i === 1 ? { ...q, prompt: 'Sealer setpoint (F)?' } : q)));
  assert.equal(sameQuiz(a.quiz, a.answers, d.quiz, d.answers), false, 'a changed prompt is a change');
});

test('CSV export neutralises formulas in feedback', async () => {
  const { csvCell } = await import('../src/lib/training.js');
  assert.equal(csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  for (const lead of ['+', '-', '@', '\t']) assert.ok(csvCell(`${lead}1`).startsWith(`"'`), lead);
  assert.equal(csvCell('Lever is different'), '"Lever is different"');
  assert.equal(csvCell(null), '""');
});

test('parseClock reads typed video lengths', () => {
  assert.equal(parseClock('12:34'), 754);
  assert.equal(parseClock('1:02:05'), 3725);
  assert.equal(parseClock('90'), 90);
  assert.equal(parseClock('0'), null);
  assert.equal(parseClock('1:75'), null);
  assert.equal(parseClock('abc'), null);
  assert.equal(parseClock(''), null);
});

test('trainer-led records need the employee attestation before sign-off', () => {
  const m = { quiz: [], requires_signoff: true };
  const base = { video_completed_at: '2026-12-10T10:00:00Z', watched_seconds: 300 };
  assert.equal(trainingStatus({ ...base, supervised_by: 'u1', user_id: null }, m), 'attest');
  assert.equal(trainingStatus({ ...base, supervised_by: 'u1', user_id: null, attested_at: '2026-12-10T10:05:00Z' }, m), 'awaiting_signoff');
  assert.equal(trainingStatus({ ...base }, m), 'awaiting_signoff');
  assert.deepEqual(signoffQueue([{ ...base, module_id: 'm', supervised_by: 'u1', user_id: null }], [{ id: 'm', ...m }]), []);
});

test('supervisableStaff lists active staff without a login', () => {
  const list = supervisableStaff([
    { id: 1, name: 'Utah Perham', user_id: 'u', status: 'active' },
    { id: 2, name: 'Mary Plano', user_id: null, status: 'active' },
    { id: 3, name: 'Christine Gardner', user_id: null, status: 'active' },
    { id: 4, name: 'Old Hand', user_id: null, status: 'inactive' },
  ]);
  assert.deepEqual(list.map(e => e.id), [3, 2]);
});

test('attestation names and signatures are checked', () => {
  assert.equal(namesMatch('christine  gardner', 'Christine Gardner'), true);
  assert.equal(namesMatch('Mary Plano.', 'Mary Plano'), true);
  assert.equal(namesMatch('Mary', 'Mary Plano'), false);
  assert.equal(namesMatch('', ''), false);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100)]);
  const url = 'data:image/png;base64,' + png.toString('base64');
  assert.ok(decodeSignaturePng(url));
  assert.equal(decodeSignaturePng('data:image/png;base64,' + Buffer.alloc(100).toString('base64')), null);
  assert.equal(decodeSignaturePng('data:image/jpeg;base64,' + png.toString('base64')), null);
  assert.equal(decodeSignaturePng('data:image/png;base64,' + Buffer.concat([png, Buffer.alloc(210 * 1024)]).toString('base64')), null);
  const ok = { facilityId: 'f', moduleId: '11111111-1111-1111-1111-111111111111', employeeId: '22222222-2222-2222-2222-222222222222', attestedName: 'Mary Plano', signaturePng: url };
  assert.equal(validateAttest(ok), null);
  assert.ok(validateAttest({ ...ok, signaturePng: 'x' }));
  assert.ok(validateAttest({ ...ok, employeeId: 'nope' }));
  assert.equal(needsAttestation({ supervised_by: 'u', user_id: null }), true);
  assert.equal(needsAttestation({ supervised_by: 'u', user_id: null, attested_at: 'x' }), false);
});

// ---- in-person training ----------------------------------------------------

const EMP = 'a1b2c3d4-0000-4000-8000-000000000001';
const PNG = 'data:image/png;base64,' + Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(80)]).toString('base64');

test('in-person payloads: date, score, evidence', () => {
  const ok = { facilityId: 'f', recordId: REC, signatureId: SIG, trainedOn: '2026-12-28', quizScore: 100, evidence: 'Signed paper quiz on file' };
  const today = '2026-12-28';
  assert.equal(validateInPersonPrepare({ facilityId: 'f', moduleId: MOD, employeeId: EMP }), null);
  assert.match(validateInPersonPrepare({ facilityId: 'f', moduleId: MOD }), /employeeId/);
  assert.equal(validateInPersonRecord(ok, today), null);
  assert.match(validateInPersonRecord({ ...ok, trainedOn: '2026-12-29' }, today), /future/);
  assert.match(validateInPersonRecord({ ...ok, trainedOn: '2025-12-01' }, today), /last 365 days/);
  assert.match(validateInPersonRecord({ ...ok, trainedOn: '12/28/2026' }, today), /YYYY-MM-DD/);
  assert.match(validateInPersonRecord({ ...ok, quizScore: 101 }, today), /0 to 100/);
  assert.match(validateInPersonRecord({ ...ok, quizScore: 92.5 }, today), /whole number/);
  assert.match(validateInPersonRecord({ ...ok, evidence: '  ' }, today), /paper record/);
  assert.match(validateInPersonRecord({ ...ok, signatureId: 'x' }, today), /signatureId/);
  assert.equal(validateInPersonRecord({ ...ok, quizScore: undefined }, today), null);
});

test('in-person training must meet the pass mark and any hands-on requirement', () => {
  const quizMod = { quiz: [{ id: 'q1' }], pass_mark: 100, requires_signoff: false };
  assert.equal(inPersonProblem(quizMod, { quizScore: 100 }), null);
  assert.match(inPersonProblem(quizMod, { quizScore: 93 }), /below the 100% pass mark/);
  assert.match(inPersonProblem(quizMod, {}), /quiz score/);
  const handsOn = { quiz: [], pass_mark: 80, requires_signoff: true };
  assert.match(inPersonProblem(handsOn, {}), /hands-on/);
  assert.equal(inPersonProblem(handsOn, { handsOnObserved: true }), null);
});

test('in-person timestamps: now if today, else midday that day', () => {
  const now = new Date('2026-12-28T19:30:00Z');
  assert.equal(inPersonTimestamp('2026-12-28', now), now.toISOString());
  assert.equal(inPersonTimestamp('2026-12-20', now), '2026-12-20T12:00:00.000Z');
});

test('in-person employee signature: payload and pending state', () => {
  assert.equal(validateInPersonAttest({ facilityId: 'f', recordId: REC, attestedName: 'Utah Perham', signaturePng: PNG }), null);
  assert.match(validateInPersonAttest({ facilityId: 'f', recordId: REC, attestedName: '', signaturePng: PNG }), /full name/);
  assert.match(validateInPersonAttest({ facilityId: 'f', recordId: REC, attestedName: 'Utah', signaturePng: 'nope' }), /signature/);
  const done = { in_person_on: '2026-12-28', completed_at: '2026-12-28T19:00:00Z' };
  for (const fn of [needsEmployeeEsign, apiNeedsEmployeeEsign]) {
    assert.equal(fn(done), true);
    assert.equal(fn({ ...done, attested_at: '2026-12-30T10:00:00Z' }), false);
    assert.equal(fn({ completed_at: '2026-12-28T19:00:00Z' }), false);
  }
  // A trainer-led record completed in person never waits for the trainer-led attestation.
  assert.equal(needsAttestation({ supervised_by: 'u1', in_person_on: '2026-12-28' }), false);
});

test('in-person candidates: active, not the trainer, not already complete', () => {
  const employees = [
    { id: 'e1', name: 'Utah Perham' }, { id: 'e2', name: 'Mary Plano' }, { id: 'e3', name: 'Gavin Carulli' },
    { id: 'e4', name: 'Former', status: 'terminated' }, { id: 'me', name: 'Trainer' },
  ];
  const records = [{ module_id: 'm', employee_id: 'e2', completed_at: '2026-12-01T00:00:00Z' }, { module_id: 'm', employee_id: 'e3', completed_at: null }];
  assert.deepEqual(inPersonCandidates(employees, records, 'm', 'me').map(e => e.name), ['Gavin Carulli', 'Utah Perham']);
});

test('in-person certificate wording', () => {
  const base = {
    record: { completed_at: '2026-12-28T19:00:00Z', video_completed_at: '2026-12-28T19:00:00Z', quiz_score: 100, quiz_attempts: 1, signoff_at: '2026-12-28T19:00:00Z', signoff_name: 'Head of Production', certificate_code: 'TRN-ABCD-EFGH-JKMN', in_person_on: '2026-12-28', in_person_trainer_name: 'Head of Production', in_person_evidence: 'Signed paper quiz on file' },
    module: { title: 'Employee QC Samples', code: 'M19-QCSAMPLES', version_label: '1.1', quiz: [{ id: 'q1' }], pass_mark: 100 },
    employee: { name: 'Utah Perham' },
  };
  const pending = certificateFacts(base);
  assert.match(pending.session, /In person on December 28, 2026, led by Head of Production/);
  assert.match(pending.session, /Signed paper quiz on file/);
  assert.match(pending.session, /e-signature pending/);
  assert.match(pending.signoff, /in-person training record/);
  const signed = certificateFacts({ ...base, record: { ...base.record, attested_at: '2026-12-30T15:00:00Z', attested_name: 'Utah Perham' } });
  assert.match(signed.session, /Employee e-signed as "Utah Perham" on December 30, 2026/);
  const long = certificateFacts({ ...base, record: { ...base.record, in_person_evidence: 'x'.repeat(500) } });
  assert.ok(long.session.length < 330, 'long evidence is clipped on the certificate');
});
