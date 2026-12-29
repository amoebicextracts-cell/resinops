// ============================================================
// Training — request validation, quiz grading, progress rules, tokens
// api/_training.js (shared module, not a function)
//
// Pure functions, unit-tested in test/training.test.js without Supabase.
// ============================================================

import { createHash, randomBytes, randomInt } from 'node:crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$/;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/webm']);
export const CAPTION_MIME_TYPES = new Set(['text/vtt']);
export const MAX_VIDEO_BYTES = 300 * 1024 * 1024;
export const MAX_CAPTION_BYTES = 1024 * 1024;
export const MAX_QUESTIONS = 30;
export const WATCH_COMPLETE_FRACTION = 0.95;
// Progress may grow at most this fast relative to wall-clock time between
// reports (covers 2x playback), plus a little slack for report jitter.
export const MAX_PLAYBACK_RATE = 2;
export const PROGRESS_SLACK_SECONDS = 15;
export const REVIEW_LINK_MAX_DAYS = 90;
export const MAX_ATTESTATION_BYTES = 200 * 1024;

const isNonEmptyString = v => typeof v === 'string' && v.trim().length > 0;
export const isUuid = v => typeof v === 'string' && UUID_RE.test(v);

function optionalString(v, max) {
  return v === undefined || v === null || (typeof v === 'string' && v.length <= max);
}

// ---- Quiz --------------------------------------------------------------

/**
 * Split an editor's quiz (questions with their correct answer) into the
 * public quiz (no answers) and the private key. Returns { error } or
 * { quiz, answers }.
 */
export function splitQuiz(questions) {
  if (!Array.isArray(questions)) return { error: 'quiz must be a list of questions' };
  if (questions.length > MAX_QUESTIONS) return { error: `A quiz can have at most ${MAX_QUESTIONS} questions` };
  const quiz = [];
  const answers = {};
  const seen = new Set();
  for (const [i, q] of questions.entries()) {
    const n = i + 1;
    if (!q || typeof q !== 'object') return { error: `Question ${n} is invalid` };
    if (!isNonEmptyString(q.prompt) || q.prompt.length > 1000) return { error: `Question ${n} needs a prompt (max 1000 characters)` };
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6) return { error: `Question ${n} needs 2 to 6 options` };
    if (q.options.some(o => !isNonEmptyString(o) || o.length > 300)) return { error: `Question ${n} has an empty or too-long option` };
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer >= q.options.length) return { error: `Question ${n} needs its correct option marked` };
    let id = typeof q.id === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(q.id) ? q.id : `q${n}`;
    while (seen.has(id)) id = `${id}x`;
    seen.add(id);
    quiz.push({ id, prompt: q.prompt.trim(), options: q.options.map(o => o.trim()) });
    answers[id] = q.answer;
  }
  return { quiz, answers };
}

/** Re-join a public quiz and its key for the trainer's editor. */
export function joinQuiz(quiz, answers) {
  return (quiz || []).map(q => ({ ...q, answer: Number.isInteger(answers?.[q.id]) ? answers[q.id] : null }));
}

/** True only if every question has a valid stored answer. Never grade otherwise. */
export function quizKeyComplete(quiz, answers) {
  return (quiz || []).every(q => Number.isInteger(answers?.[q.id]) && answers[q.id] >= 0 && answers[q.id] < (q.options || []).length);
}

/** Every question has a submitted option. */
export function quizFullyAnswered(quiz, submitted) {
  return (quiz || []).every(q => Number.isInteger(submitted?.[q.id]));
}

/** Grade submitted answers ({ questionId: optionIndex }) against the key.
 *  A question counts only when both the key and the submission are real
 *  option numbers that match -- a missing key or a skipped question is wrong. */
export function gradeQuiz(quiz, answers, submitted) {
  const total = (quiz || []).length;
  if (!total) return { total: 0, correct: 0, score: 100, missed: [] };
  let correct = 0;
  const missed = [];
  for (const q of quiz) {
    const key = answers?.[q.id], given = submitted?.[q.id];
    if (Number.isInteger(key) && Number.isInteger(given) && given === key) correct++;
    else missed.push(q.id);
  }
  return { total, correct, score: Math.round((correct / total) * 100), missed };
}

/** Same questions and same answers? (Used to tell a status-only save from a quiz change.) */
export function sameQuiz(oldQuiz, oldAnswers, newQuiz, newAnswers) {
  const norm = (quiz, ans) => JSON.stringify((quiz || []).map(q => [q.id, q.prompt, q.options, ans?.[q.id] ?? null]));
  return norm(oldQuiz, oldAnswers) === norm(newQuiz, newAnswers);
}

// ---- Watch progress ------------------------------------------------------

/**
 * New watched-seconds value. Never goes backwards, never past the video's
 * length, and can't jump ahead faster than real time allows since the last
 * report (so seeking to the end doesn't count as watching).
 */
export function nextWatchedSeconds({ previous = 0, reported, duration, secondsSinceLastReport }) {
  const prev = Math.max(0, Math.floor(previous || 0));
  const rep = Math.max(0, Math.floor(Number(reported) || 0));
  const cap = duration ? Math.floor(duration) : rep;
  const elapsed = Math.max(0, Number(secondsSinceLastReport) || 0);
  const allowed = prev + Math.ceil(elapsed * MAX_PLAYBACK_RATE) + PROGRESS_SLACK_SECONDS;
  return Math.max(prev, Math.min(rep, cap, allowed));
}

export function isVideoComplete(watchedSeconds, duration) {
  if (!duration) return false;
  return watchedSeconds >= Math.floor(duration * WATCH_COMPLETE_FRACTION);
}

// ---- Tokens and codes ----------------------------------------------------

export function createReviewToken() {
  return randomBytes(32).toString('base64url'); // 43 chars
}

export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export const isReviewToken = v => typeof v === 'string' && TOKEN_RE.test(v);

// No 0/O, 1/I/L: certificate codes get read aloud and typed in.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function createCertificateCode() {
  const block = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `TRN-${block()}-${block()}-${block()}`;
}

// ---- Payload validation ---------------------------------------------------

function base(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid request body';
  if (!isNonEmptyString(body.facilityId)) return 'facilityId is required';
  return null;
}

function requireUuid(body, key) {
  return isUuid(body[key]) ? null : `${key} must be a UUID`;
}

export function validateModuleSave(body) {
  const err = base(body);
  if (err) return err;
  if (body.moduleId !== undefined && !isUuid(body.moduleId)) return 'moduleId must be a UUID';
  const m = body.module;
  if (!m || typeof m !== 'object') return 'module is required';
  if (!isNonEmptyString(m.code) || !CODE_RE.test(m.code.trim())) return 'Module code must be letters, numbers, dots, dashes or underscores (max 60)';
  if (!isNonEmptyString(m.title) || m.title.trim().length > 200) return 'Module title is required (max 200 characters)';
  if (!optionalString(m.description, 4000)) return 'Description is too long (max 4000 characters)';
  if (!isNonEmptyString(m.versionLabel) || !VERSION_RE.test(m.versionLabel.trim())) return 'Version must look like 1, 1.1 or 1.1.2';
  if (m.status !== undefined && !['draft', 'active', 'retired'].includes(m.status)) return 'status must be draft, active or retired';
  if (m.documentId !== undefined && m.documentId !== null && !isUuid(m.documentId)) return 'documentId must be a UUID';
  if (!optionalString(m.documentVersionLabel, 20)) return 'documentVersionLabel is too long';
  if (m.durationSeconds !== undefined && m.durationSeconds !== null && (!Number.isInteger(m.durationSeconds) || m.durationSeconds < 1 || m.durationSeconds > 36000)) return 'durationSeconds must be a whole number of seconds';
  if (m.passMark !== undefined && (!Number.isInteger(m.passMark) || m.passMark < 1 || m.passMark > 100)) return 'Pass mark must be 1 to 100';
  if (m.requiresSignoff !== undefined && typeof m.requiresSignoff !== 'boolean') return 'requiresSignoff must be true or false';
  if (m.questions !== undefined) {
    const q = splitQuiz(m.questions);
    if (q.error) return q.error;
  }
  return null;
}

export function validateMediaUpload(body) {
  const err = base(body) || requireUuid(body, 'moduleId');
  if (err) return err;
  if (!['video', 'captions'].includes(body.kind)) return 'kind must be video or captions';
  if (!isNonEmptyString(body.fileName) || body.fileName.length > 255) return 'fileName is required';
  const types = body.kind === 'video' ? VIDEO_MIME_TYPES : CAPTION_MIME_TYPES;
  if (!types.has(body.mimeType)) return body.kind === 'video' ? 'Video must be MP4 or WebM' : 'Captions must be a WebVTT (.vtt) file';
  const max = body.kind === 'video' ? MAX_VIDEO_BYTES : MAX_CAPTION_BYTES;
  if (typeof body.fileSize !== 'number' || body.fileSize <= 0 || body.fileSize > max) return `File must be under ${Math.round(max / 1024 / 1024)} MB`;
  return null;
}

export function validateModuleAction(body) {
  return base(body) || requireUuid(body, 'moduleId');
}

// Trainer-led sessions name the employee being trained; self-service doesn't.
function optionalEmployee(body) {
  if (body.employeeId !== undefined && !isUuid(body.employeeId)) return 'employeeId must be a valid UUID';
  return null;
}
export function validateProgress(body) {
  const err = validateModuleAction(body) || optionalEmployee(body);
  if (err) return err;
  if (typeof body.position !== 'number' || !Number.isFinite(body.position) || body.position < 0 || body.position > 36000) return 'position must be seconds into the video';
  return null;
}

export function validateQuizSubmit(body) {
  const err = validateModuleAction(body) || optionalEmployee(body);
  if (err) return err;
  const a = body.answers;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return 'answers must be an object';
  if (Object.keys(a).length > MAX_QUESTIONS) return 'Too many answers';
  if (Object.values(a).some(v => !Number.isInteger(v) || v < 0 || v > 5)) return 'Each answer must be an option number';
  return null;
}

export function validateSignoff(body) {
  const err = base(body) || requireUuid(body, 'recordId') || requireUuid(body, 'signatureId');
  if (err) return err;
  if (!optionalString(body.notes, 2000)) return 'Notes are too long (max 2000 characters)';
  return null;
}

export function validateAssign(body) {
  const err = validateModuleAction(body);
  if (err) return err;
  if (!Array.isArray(body.employeeIds) || !body.employeeIds.length || body.employeeIds.length > 500 || !body.employeeIds.every(isUuid)) return 'employeeIds must be a list of employee UUIDs';
  if (body.dueDate !== undefined && body.dueDate !== null && body.dueDate !== '' && (typeof body.dueDate !== 'string' || !DATE_RE.test(body.dueDate))) return 'dueDate must be YYYY-MM-DD';
  if (body.remove !== undefined && typeof body.remove !== 'boolean') return 'remove must be true or false';
  return null;
}

export function validateFeedback(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid request body';
  if (body.token !== undefined) {
    if (!isReviewToken(body.token)) return 'Invalid review link';
    if (!isNonEmptyString(body.authorName) || body.authorName.trim().length > 120) return 'Enter your name (max 120 characters)';
  } else {
    const err = validateModuleAction(body);
    if (err) return err;
  }
  if (body.atSeconds !== undefined && body.atSeconds !== null && (typeof body.atSeconds !== 'number' || !Number.isFinite(body.atSeconds) || body.atSeconds < 0 || body.atSeconds > 36000)) return 'atSeconds must be a time in the video';
  if (body.rating !== undefined && body.rating !== null && !['clear', 'confusing'].includes(body.rating)) return 'rating must be clear or confusing';
  if (!optionalString(body.comment, 4000)) return 'Comment is too long (max 4000 characters)';
  if (!body.rating && !isNonEmptyString(body.comment)) return 'Add a comment or a rating';
  return null;
}

export function validateFeedbackResolve(body) {
  const err = base(body) || requireUuid(body, 'feedbackId');
  if (err) return err;
  if (!['open', 'resolved', 'wont_fix'].includes(body.status)) return 'status must be open, resolved or wont_fix';
  if (!optionalString(body.note, 2000)) return 'Note is too long (max 2000 characters)';
  return null;
}

export function validateReviewLinkCreate(body) {
  const err = validateModuleAction(body);
  if (err) return err;
  if (!isNonEmptyString(body.label) || body.label.trim().length > 120) return 'Give the link a label, for example the reviewer\'s name (max 120 characters)';
  if (!Number.isInteger(body.days) || body.days < 1 || body.days > REVIEW_LINK_MAX_DAYS) return `days must be 1 to ${REVIEW_LINK_MAX_DAYS}`;
  return null;
}

export function validateReviewLinkRevoke(body) {
  return base(body) || requireUuid(body, 'linkId');
}

export function validateTokenOnly(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Invalid request body';
  return isReviewToken(body.token) ? null : 'Invalid review link';
}

/** Problems with a signature offered as a hands-on sign-off, or null. */
/** A drawn signature: a data:image/png;base64 URL of a real, small PNG. Returns the bytes or null. */
export function decodeSignaturePng(dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) return null;
  const b64 = dataUrl.slice(prefix.length);
  if (b64.length > Math.ceil(MAX_ATTESTATION_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 64 || buf.length > MAX_ATTESTATION_BYTES || magic.some((b, i) => buf[i] !== b)) return null;
  return buf;
}

const normName = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** The employee types their own name; it must be the roster name (case, spacing and punctuation aside). */
export function namesMatch(typed, rosterName) {
  const a = normName(typed);
  return a.length > 0 && a === normName(rosterName);
}

export function validateAttest(body) {
  const err = validateModuleAction(body) || requireUuid(body, 'employeeId');
  if (err) return err;
  if (!isNonEmptyString(body.attestedName) || body.attestedName.trim().length > 120) return 'Type the employee\'s full name';
  if (!decodeSignaturePng(body.signaturePng)) return 'Draw a signature first';
  return null;
}

export function validateRecordAction(body) {
  return base(body) || requireUuid(body, 'recordId');
}

/** Trainer-led record still waiting for the employee's signed attestation. */
export function needsAttestation(record) {
  return !!(record && record.supervised_by && !record.attested_at && !record.in_person_on);
}

// ---- In-person training ------------------------------------------------------

export const IN_PERSON_MAX_AGE_DAYS = 365;

export function validateInPersonPrepare(body) {
  return validateModuleAction(body) || requireUuid(body, 'employeeId');
}

/** The trainer's in-person record. Returns an error message or null. */
export function validateInPersonRecord(body, today = new Date().toISOString().slice(0, 10)) {
  const err = base(body) || requireUuid(body, 'recordId') || requireUuid(body, 'signatureId');
  if (err) return err;
  if (typeof body.trainedOn !== 'string' || !DATE_RE.test(body.trainedOn) || Number.isNaN(Date.parse(body.trainedOn))) return 'trainedOn must be a date (YYYY-MM-DD)';
  if (body.trainedOn > today) return 'The training date cannot be in the future';
  const oldest = new Date(Date.parse(today) - IN_PERSON_MAX_AGE_DAYS * 86400_000).toISOString().slice(0, 10);
  if (body.trainedOn < oldest) return `The training date must be within the last ${IN_PERSON_MAX_AGE_DAYS} days`;
  if (body.quizScore !== undefined && body.quizScore !== null && (!Number.isInteger(body.quizScore) || body.quizScore < 0 || body.quizScore > 100)) return 'quizScore must be a whole number from 0 to 100';
  if (!isNonEmptyString(body.evidence) || body.evidence.trim().length > 500) return 'Say what paper record is on file (max 500 characters)';
  if (body.handsOnObserved !== undefined && typeof body.handsOnObserved !== 'boolean') return 'handsOnObserved must be true or false';
  if (!optionalString(body.notes, 2000)) return 'Notes are too long (max 2000 characters)';
  return null;
}

/** Is this in-person record ready to complete for this module? Returns a problem or null. */
export function inPersonProblem(module, body) {
  if ((module.quiz || []).length) {
    if (body.quizScore === undefined || body.quizScore === null) return 'Enter the paper quiz score';
    if (body.quizScore < module.pass_mark) return `A score of ${body.quizScore}% is below the ${module.pass_mark}% pass mark, so the training is not complete. Retrain and re-quiz first.`;
  }
  if (module.requires_signoff && body.handsOnObserved !== true) return 'This module needs a hands-on demonstration: confirm you observed it';
  return null;
}

/** When to stamp video/quiz times for an in-person record: now if trained today, else midday that day. */
export function inPersonTimestamp(trainedOn, now = new Date()) {
  return trainedOn === now.toISOString().slice(0, 10) ? now.toISOString() : `${trainedOn}T12:00:00.000Z`;
}

export function validateInPersonAttest(body) {
  const err = validateRecordAction(body);
  if (err) return err;
  if (!isNonEmptyString(body.attestedName) || body.attestedName.trim().length > 120) return 'Type the employee\'s full name';
  if (!decodeSignaturePng(body.signaturePng)) return 'Draw a signature first';
  return null;
}

/** In-person completion still waiting for the employee's own e-signature. */
export function needsEmployeeEsign(record) {
  return !!(record && record.in_person_on && record.completed_at && !record.attested_at);
}

export const SIGNOFF_SIGNATURE_MAX_AGE_MS = 15 * 60_000;
export function checkSignoffSignature(record, { facilityId, recordId, userId, now = Date.now() }) {
  if (!record) return 'Signature not found';
  if (record.facility_id !== facilityId) return 'Signature belongs to another facility';
  if (record.document_type !== 'training_signoff' || record.document_id !== recordId) return 'Signature is for a different record';
  if (record.signed_by !== userId) return 'Only the signer can use this signature';
  const signedAt = Date.parse(record.signed_at);
  if (!Number.isFinite(signedAt) || now - signedAt > SIGNOFF_SIGNATURE_MAX_AGE_MS || signedAt - now > 60_000) return 'Signature has expired. Sign again.';
  return null;
}

export function sanitizeFileName(name) {
  const cleaned = String(name).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+/, '');
  return (cleaned || 'file').slice(-120);
}

export function buildMediaPath(facilityId, moduleId, kind, fileName) {
  return `${facilityId}/${moduleId}/${kind}-${Date.now()}-${sanitizeFileName(fileName)}`;
}
