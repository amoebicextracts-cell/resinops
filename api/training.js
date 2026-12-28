// ============================================================
// Training — modules, video, progress, quizzes, sign-off, feedback
// api/training.js — Vercel serverless function
//
// One function, many actions (keeps the function count down). Every write
// to the training_* tables happens here with the service role, after the
// caller is checked with public.training_me() (asked AS the caller, so
// section-scoped permissions apply exactly as RLS applies them):
//
//   'manage' (owner / admin / manager in People & Labor) -- trainers
//     module-save, module-quiz, media-upload-url, media-confirm, assign,
//     signoff, feedback-resolve, review-link-create, review-link-revoke,
//     in-person-prepare, in-person-record
//   'learn' (any other member who can see the section) and trainers
//     video-url, progress, quiz, feedback,
//     in-person-attest (the employee's own later e-signature, on their login
//     or on a trainer's device)
//     (progress and quiz need the caller's login linked to an employee)
//
// Reviewer links (no login): the browser sends the raw token; only its
// SHA-256 is stored. 'review-open' returns the module and a short-lived
// video URL; 'feedback' with a token records a comment under the name the
// reviewer types. Rate-limited by IP.
//
// Quiz answers live in training_quiz_keys, which clients cannot read at
// all. Grading happens here; the response says which questions were
// missed, never what the right answers are.
// ============================================================

import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { authenticateRequest, requireFacilityMember } from './_auth.js';
import { applyCors, checkRateLimit, isOriginAllowed } from './_request-security.js';
import { initializeApiRequest, logApiError, sendApiError } from './_observability.js';
import {
  buildMediaPath,
  checkSignoffSignature,
  createCertificateCode,
  createReviewToken,
  gradeQuiz,
  hashToken,
  isVideoComplete,
  joinQuiz,
  nextWatchedSeconds,
  quizFullyAnswered,
  quizKeyComplete,
  sameQuiz,
  splitQuiz,
  validateAssign,
  validateFeedback,
  validateFeedbackResolve,
  validateMediaUpload,
  validateModuleAction,
  validateModuleSave,
  validateProgress,
  validateQuizSubmit,
  validateReviewLinkCreate,
  validateReviewLinkRevoke,
  validateSignoff,
  validateTokenOnly,
  decodeSignaturePng, namesMatch, needsAttestation, validateAttest, validateRecordAction,
  inPersonProblem, inPersonTimestamp, validateInPersonAttest, validateInPersonPrepare, validateInPersonRecord,
} from './_training.js';

const BUCKET = 'training-media';
const ROUTE = 'training';
const VIDEO_URL_SECONDS = 4 * 60 * 60;
const REVIEW_VIDEO_URL_SECONDS = 2 * 60 * 60;

function getServiceRoleClient() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) return null;
  return createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

function clientIp(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

const today = () => new Date().toISOString().slice(0, 10);

// ---- caller ------------------------------------------------------------------

async function whoAmI(auth, facilityId) {
  const authz = await requireFacilityMember(auth, facilityId);
  if (authz.error) return authz;
  const { data, error } = await auth.supabase.rpc('training_me', { p_facility: facilityId });
  if (error || !data) return { error: 'Unable to verify training access', status: 503 };
  if (data.access === 'none') return { error: 'Training access denied', status: 403 };
  return { access: data.access, employeeId: data.employee_id || null, employeeName: data.employee_name || null };
}

async function requireManage(ctx) {
  const me = await whoAmI(ctx.auth, ctx.req.body.facilityId);
  if (me.error) return me;
  if (me.access !== 'manage') return { error: 'Trainer access required (owner, admin or manager)', status: 403 };
  return me;
}

async function loadModule(admin, facilityId, moduleId) {
  const { data, error } = await admin.from('training_modules').select('*').eq('id', moduleId).maybeSingle();
  if (error) return { error: 'Unable to look up the module', status: 502 };
  if (!data || data.facility_id !== facilityId) return { error: 'Module not found', status: 404 };
  return { module: data };
}

// Mirrors private.training_content_locked(): someone has finished the
// video or attempted the quiz. The database enforces the lock; this only
// gives a clear message before an upload starts.
const LOCKED_MESSAGE = 'People have already trained on this version, so its video and quiz are locked. Save the change as a new version.';
async function contentLocked(admin, moduleId) {
  const { data } = await admin.from('training_records').select('id')
    .eq('module_id', moduleId).or('video_completed_at.not.is.null,quiz_attempts.gt.0,completed_at.not.is.null').limit(1);
  return (data || []).length > 0;
}
const isLockError = error => String(error?.message || '').includes('content is locked');

async function signedMediaUrls(admin, module, seconds) {
  const out = { videoUrl: null, captionsUrl: null };
  if (module.video_path) {
    const { data } = await admin.storage.from(BUCKET).createSignedUrl(module.video_path, seconds);
    out.videoUrl = data?.signedUrl || null;
  }
  if (module.captions_path) {
    const { data } = await admin.storage.from(BUCKET).createSignedUrl(module.captions_path, seconds);
    out.captionsUrl = data?.signedUrl || null;
  }
  return out;
}

// ---- trainer actions ---------------------------------------------------------

async function moduleSave(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateModuleSave(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, module: m } = req.body;

  const row = {
    code: m.code.trim(),
    title: m.title.trim(),
    description: m.description?.trim() || null,
    version_label: m.versionLabel.trim(),
    document_id: m.documentId || null,
    document_version_label: m.documentVersionLabel?.trim() || null,
  };
  if (m.status !== undefined) row.status = m.status;
  if (m.durationSeconds !== undefined) row.duration_seconds = m.durationSeconds;
  if (m.passMark !== undefined) row.pass_mark = m.passMark;
  if (m.requiresSignoff !== undefined) row.requires_signoff = m.requiresSignoff;
  let quizSplit = m.questions !== undefined ? splitQuiz(m.questions) : null;
  let pendingStatus = null;

  let saved;
  if (moduleId) {
    const found = await loadModule(admin, facilityId, moduleId);
    if (found.error) return sendApiError(res, found.status, found.error, requestId);
    const old = found.module;
    // The editor sends the quiz with every save; only treat it as a change
    // if the questions or answers actually differ, so status-only saves
    // (retiring, renaming) still work on a locked version.
    if (quizSplit) {
      const { data: key, error: keyError } = await admin.from('training_quiz_keys').select('answers').eq('module_id', moduleId).maybeSingle();
      if (keyError) return sendApiError(res, 502, 'Unable to load the current quiz', requestId);
      if (sameQuiz(old.quiz, key?.answers, quizSplit.quiz, quizSplit.answers)) quizSplit = null;
    }
    const contentChanged = row.version_label !== old.version_label || row.code !== old.code || quizSplit !== null
      || row.document_id !== (old.document_id ?? null) || row.document_version_label !== (old.document_version_label ?? null)
      || (row.duration_seconds !== undefined && row.duration_seconds !== old.duration_seconds)
      || (row.pass_mark !== undefined && row.pass_mark !== old.pass_mark)
      || (row.requires_signoff !== undefined && row.requires_signoff !== old.requires_signoff);
    if (contentChanged && await contentLocked(admin, moduleId)) return sendApiError(res, 409, LOCKED_MESSAGE, requestId);
    if (row.status === 'active' && !(old.video_path)) return sendApiError(res, 409, 'Upload the video before making the module active.', requestId);
    // Publishing is the LAST write: if the quiz is changing in this save,
    // hold the status change until the quiz has saved, so a failed quiz
    // save can never leave an active module without its quiz.
    if (quizSplit && row.status !== undefined && row.status !== old.status) {
      pendingStatus = row.status;
      delete row.status;
    }
    const { data, error } = await admin.from('training_modules').update(row).eq('id', moduleId).select('*').single();
    if (error?.code === '23505') return sendApiError(res, 409, `Version ${row.version_label} of ${row.code} already exists.`, requestId);
    if (isLockError(error)) return sendApiError(res, 409, LOCKED_MESSAGE, requestId);
    if (error) {
      logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
      return sendApiError(res, 502, 'Unable to save the module', requestId);
    }
    saved = data;
  } else {
    if (row.status === 'active') row.status = 'draft'; // no video yet
    const { data, error } = await admin.from('training_modules')
      .insert({ ...row, facility_id: facilityId, created_by: auth.user.id }).select('*').single();
    if (error?.code === '23505') return sendApiError(res, 409, `Version ${row.version_label} of ${row.code} already exists.`, requestId);
    if (error) {
      logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
      return sendApiError(res, 502, 'Unable to create the module', requestId);
    }
    saved = data;
  }

  // Questions and answer key are saved together in one transaction
  // (training_save_quiz), never as two separate writes.
  if (quizSplit) {
    const { data, error } = await admin.rpc('training_save_quiz', { p_module: saved.id, p_quiz: quizSplit.quiz, p_answers: quizSplit.answers });
    if (isLockError(error)) return sendApiError(res, 409, `Details saved, but the quiz${pendingStatus ? ' and status were' : ' was'} not changed. ${LOCKED_MESSAGE}`, requestId);
    if (error) {
      logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
      return sendApiError(res, 502, `Details saved, but the quiz${pendingStatus ? ' and status' : ''} could not be saved. Save again.`, requestId);
    }
    saved = data;
  }
  if (pendingStatus) {
    const { data, error } = await admin.from('training_modules').update({ status: pendingStatus }).eq('id', saved.id).select('*').single();
    if (error) {
      logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
      return sendApiError(res, 502, `Quiz saved, but the status was not changed to ${pendingStatus}. Save again.`, requestId);
    }
    saved = data;
  }
  return res.status(200).json({ data: saved });
}

async function moduleQuiz(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateModuleAction(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const found = await loadModule(admin, req.body.facilityId, req.body.moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  const { data: key } = await admin.from('training_quiz_keys').select('answers').eq('module_id', req.body.moduleId).maybeSingle();
  return res.status(200).json({ data: { questions: joinQuiz(found.module.quiz, key?.answers) } });
}

async function mediaUploadUrl(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateMediaUpload(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, kind, fileName } = req.body;
  const found = await loadModule(admin, facilityId, moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  if (kind === 'video' && await contentLocked(admin, moduleId)) return sendApiError(res, 409, LOCKED_MESSAGE, requestId);
  const path = buildMediaPath(facilityId, moduleId, kind, fileName);
  const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data?.token) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error || new Error('no upload token'));
    return sendApiError(res, 502, 'Unable to create an upload URL', requestId);
  }
  return res.status(200).json({ data: { path, token: data.token } });
}

async function mediaConfirm(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateModuleAction(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, kind, path } = req.body;
  if (!['video', 'captions'].includes(kind)) return sendApiError(res, 400, 'kind must be video or captions', requestId);
  const prefix = `${facilityId}/${moduleId}/${kind}-`;
  if (typeof path !== 'string' || !path.startsWith(prefix) || path.includes('..')) return sendApiError(res, 400, 'Invalid upload path', requestId);
  // Completion is measured against the video's length, so a video is only
  // attached with a valid one (never left null or kept from the old file).
  const durationSeconds = req.body.durationSeconds;
  if (kind === 'video' && !(Number.isInteger(durationSeconds) && durationSeconds > 0 && durationSeconds <= 36000)) {
    return sendApiError(res, 400, 'The video length is required. Enter it if it could not be detected.', requestId);
  }
  const found = await loadModule(admin, facilityId, moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);

  // Videos are too large to hash inside a function; confirm the object
  // exists and record its stored size from Storage metadata instead.
  const dir = path.slice(0, path.lastIndexOf('/'));
  const name = path.slice(path.lastIndexOf('/') + 1);
  const { data: listing, error: listError } = await admin.storage.from(BUCKET).list(dir, { search: name, limit: 5 });
  const object = (listing || []).find(o => o.name === name);
  if (listError || !object) return sendApiError(res, 409, 'Upload not found in storage. Try uploading again.', requestId);

  const update = kind === 'video'
    ? { video_path: path, video_size: object.metadata?.size ?? null, video_sha256: null, duration_seconds: durationSeconds }
    : { captions_path: path };
  // The database refuses a new video on a locked version, even if the
  // upload was started before the first learner finished.
  const { data, error } = await admin.from('training_modules').update(update).eq('id', moduleId).select('*').single();
  if (isLockError(error)) {
    await admin.storage.from(BUCKET).remove([path]);
    return sendApiError(res, 409, LOCKED_MESSAGE, requestId);
  }
  if (error) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
    return sendApiError(res, 502, 'Unable to attach the file', requestId);
  }
  // Remove the file this one replaced, if any.
  const replaced = kind === 'video' ? found.module.video_path : found.module.captions_path;
  if (replaced && replaced !== path) await admin.storage.from(BUCKET).remove([replaced]);
  return res.status(200).json({ data });
}

async function assign(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateAssign(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, employeeIds, dueDate, remove } = req.body;
  const found = await loadModule(admin, facilityId, moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  if (remove) {
    const { error } = await admin.from('training_assignments').delete().eq('module_id', moduleId).in('employee_id', employeeIds);
    if (error) return sendApiError(res, 502, 'Unable to remove the assignments', requestId);
    return res.status(200).json({ data: { removed: employeeIds.length } });
  }
  const rows = employeeIds.map(id => ({ facility_id: facilityId, module_id: moduleId, employee_id: id, due_date: dueDate || null, assigned_by: auth.user.id }));
  const { data, error } = await admin.from('training_assignments').upsert(rows, { onConflict: 'module_id,employee_id' }).select('*');
  if (error) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
    return sendApiError(res, error.message?.includes('does not belong') ? 400 : 502, 'Unable to assign the module', requestId);
  }
  return res.status(200).json({ data });
}

async function completeRecord(admin, record, module, extra, { notes } = {}) {
  const code = createCertificateCode();
  const { data, error } = await admin.from('training_records')
    .update({ ...extra, completed_at: new Date().toISOString(), certificate_code: code })
    .eq('id', record.id).is('completed_at', null).select('*').single();
  if (error || !data) return { error: error || new Error('record already completed') };

  // Mirror the completion into the employee's existing Training tab, as a
  // single-statement append (no read-modify-write race between trainers).
  // The certificate record above is the source of truth; a failure here
  // only means the Employees list is missing a line.
  const { error: appendError } = await admin.rpc('training_append_employee_training', {
    p_employee: record.employee_id,
    p_entry: {
      id: `trn-${code}`,
      title: `${module.title} (v${module.version_label})`,
      date: today(),
      trainer: data.signoff_name || 'ResinOps Training',
      notes: notes ? `${notes} Certificate ${code}.` : `Completed in ResinOps Training. Certificate ${code}.`,
    },
  });
  if (appendError) logApiError({ route: ROUTE, facilityId: record.facility_id }, appendError);
  return { record: data };
}

/** No hands-on sign-off needed and everything else is done? Then it's complete. */
function readyToSelfComplete(record, module) {
  if (record.completed_at || module.requires_signoff || !record.video_completed_at || needsAttestation(record)) return false;
  return !(module.quiz || []).length || !!record.quiz_passed_at;
}

async function signoff(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateSignoff(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, recordId, signatureId, notes } = req.body;

  const { data: record, error } = await admin.from('training_records').select('*').eq('id', recordId).maybeSingle();
  if (error) return sendApiError(res, 502, 'Unable to look up the record', requestId);
  if (!record || record.facility_id !== facilityId) return sendApiError(res, 404, 'Training record not found', requestId);
  if (record.completed_at) return sendApiError(res, 409, 'This training is already complete', requestId);
  const found = await loadModule(admin, facilityId, record.module_id);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  const module = found.module;
  if (!record.video_completed_at) return sendApiError(res, 409, 'The video has not been watched yet', requestId);
  if ((module.quiz || []).length && !record.quiz_passed_at) return sendApiError(res, 409, 'The quiz has not been passed yet', requestId);
  if (needsAttestation(record)) return sendApiError(res, 409, 'The employee has not signed the attestation for this session yet', requestId);
  // Nobody signs off their own training.
  if (record.user_id === auth.user.id || (me.employeeId && me.employeeId === record.employee_id)) {
    return sendApiError(res, 403, 'You cannot sign off your own training. Ask another trainer.', requestId);
  }

  const { data: sig } = await admin.from('signature_records')
    .select('id, facility_id, signed_by, document_type, document_id, signed_at').eq('id', signatureId).maybeSingle();
  const sigProblem = checkSignoffSignature(sig, { facilityId, recordId, userId: auth.user.id });
  if (sigProblem) return sendApiError(res, 403, sigProblem, requestId);

  const done = await completeRecord(admin, record, module, {
    signoff_by: auth.user.id,
    signoff_name: me.employeeName || auth.user.email,
    signoff_at: new Date().toISOString(),
    signoff_signature_id: signatureId,
    signoff_notes: notes?.trim() || null,
  });
  if (done.error) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, done.error);
    return sendApiError(res, 502, 'Unable to record the sign-off', requestId);
  }
  return res.status(200).json({ data: done.record });
}

async function feedbackResolve(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateFeedbackResolve(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, feedbackId, status, note } = req.body;
  const open = status === 'open';
  const { data, error } = await admin.from('training_feedback')
    .update({
      status,
      resolved_by: open ? null : auth.user.id,
      resolved_at: open ? null : new Date().toISOString(),
      resolution_note: note?.trim() || null,
    })
    .eq('id', feedbackId).eq('facility_id', facilityId).select('*').maybeSingle();
  if (error) return sendApiError(res, 502, 'Unable to update the feedback', requestId);
  if (!data) return sendApiError(res, 404, 'Feedback not found', requestId);
  return res.status(200).json({ data });
}

async function reviewLinkCreate(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateReviewLinkCreate(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, label, days } = req.body;
  const found = await loadModule(admin, facilityId, moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  const token = createReviewToken();
  const { data, error } = await admin.from('training_review_links').insert({
    facility_id: facilityId, module_id: moduleId, token_hash: hashToken(token), label: label.trim(),
    created_by: auth.user.id, expires_at: new Date(Date.now() + days * 86400_000).toISOString(),
  }).select('id, label, expires_at, created_at').single();
  if (error) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, error);
    return sendApiError(res, 502, 'Unable to create the link', requestId);
  }
  // The raw token is returned exactly once; it is not stored.
  return res.status(200).json({ data: { ...data, token } });
}

async function reviewLinkRevoke(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateReviewLinkRevoke(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { data, error } = await admin.from('training_review_links')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', req.body.linkId).eq('facility_id', req.body.facilityId).is('revoked_at', null).select('id').maybeSingle();
  if (error) return sendApiError(res, 502, 'Unable to revoke the link', requestId);
  if (!data) return sendApiError(res, 404, 'Link not found or already revoked', requestId);
  return res.status(200).json({ data });
}

// ---- learner actions -------------------------------------------------------

async function videoUrl(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateModuleAction(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await whoAmI(ctx.auth, req.body.facilityId);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const found = await loadModule(admin, req.body.facilityId, req.body.moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  if (found.module.status !== 'active' && me.access !== 'manage') return sendApiError(res, 404, 'Module not found', requestId);
  return res.status(200).json({ data: await signedMediaUrls(admin, found.module, VIDEO_URL_SECONDS) });
}

async function loadOrCreateRecord(admin, facilityId, module, employeeId, userId) {
  const { data: existing } = await admin.from('training_records').select('*')
    .eq('module_id', module.id).eq('employee_id', employeeId).maybeSingle();
  if (existing) return { record: existing };
  const { data, error } = await admin.from('training_records')
    .insert({ facility_id: facilityId, module_id: module.id, employee_id: employeeId, user_id: userId })
    .select('*').single();
  if (error?.code === '23505') {
    const { data: again } = await admin.from('training_records').select('*')
      .eq('module_id', module.id).eq('employee_id', employeeId).maybeSingle();
    return again ? { record: again } : { error };
  }
  return error ? { error } : { record: data };
}

// Trainer-led sessions are only for staff without a login of their own:
// anyone with a login takes training on their own account.
async function loadSupervisedEmployee(admin, facilityId, employeeId) {
  const { data, error } = await admin.from('employees').select('id, name, status, user_id, facility_id').eq('id', employeeId).maybeSingle();
  if (error) return { error: 'Unable to look up the employee', status: 502 };
  if (!data || data.facility_id !== facilityId) return { error: 'Employee not found', status: 404 };
  if (data.user_id) return { error: `${data.name} has a ResinOps login, so they take training on their own account.`, status: 409 };
  if (data.status === 'inactive' || data.status === 'terminated') return { error: 'This employee is not active', status: 409 };
  return { employee: data };
}

async function learnerContext(ctx) {
  const { req, admin, auth } = ctx;
  const me = await whoAmI(auth, req.body.facilityId);
  if (me.error) return me;
  const supervised = req.body.employeeId !== undefined;
  let employee = null;
  if (supervised) {
    if (me.access !== 'manage') return { error: 'Only a trainer can run a trainer-led session', status: 403 };
    const found = await loadSupervisedEmployee(admin, req.body.facilityId, req.body.employeeId);
    if (found.error) return found;
    employee = found.employee;
  } else if (!me.employeeId) {
    return { error: 'Your login is not linked to an employee record yet. Ask an admin to link it in Employees.', status: 409 };
  }
  const found = await loadModule(admin, req.body.facilityId, req.body.moduleId);
  if (found.error) return found;
  if (found.module.status !== 'active') return { error: 'This module is not active', status: 409 };
  const rec = await loadOrCreateRecord(admin, req.body.facilityId, found.module, supervised ? employee.id : me.employeeId, supervised ? null : auth.user.id);
  if (rec.error) return { error: 'Unable to load the training record', status: 502 };
  let record = rec.record;
  if (!supervised && record.supervised_by && !record.attested_at && !record.completed_at) {
    // Started as a trainer-led session, but the employee now has their own
    // login: carry on as self-service on their account.
    await admin.from('training_records').update({ supervised_by: null, user_id: auth.user.id })
      .eq('id', record.id).is('attested_at', null).is('completed_at', null);
    const { data } = await admin.from('training_records').select('*').eq('id', record.id).single();
    if (data) record = data;
  }
  if (supervised && !record.supervised_by && !record.completed_at) {
    // First trainer to run the session owns it; nobody can complete it
    // without the employee's signed attestation from here on.
    await admin.from('training_records').update({ supervised_by: auth.user.id })
      .eq('id', record.id).is('supervised_by', null).is('completed_at', null);
    const { data } = await admin.from('training_records').select('*').eq('id', record.id).single();
    if (data) record = data;
  }
  return { me, module: found.module, record, employee };
}

async function progress(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateProgress(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const c = await learnerContext(ctx);
  if (c.error) return sendApiError(res, c.status, c.error, requestId);
  const { record, module } = c;
  if (record.completed_at) return res.status(200).json({ data: record });

  const lastReport = Date.parse(record.updated_at || record.created_at);
  const watched = nextWatchedSeconds({
    previous: record.watched_seconds,
    reported: req.body.position,
    duration: module.duration_seconds,
    secondsSinceLastReport: Number.isFinite(lastReport) ? (Date.now() - lastReport) / 1000 : 0,
  });
  // Guarded writes: only ever raise watched_seconds, only set the
  // video-complete time once -- overlapping reports from two tabs can't
  // move progress backwards.
  if (watched > record.watched_seconds) {
    const { error } = await admin.from('training_records').update({ watched_seconds: watched })
      .eq('id', record.id).lt('watched_seconds', watched).is('completed_at', null);
    if (error) return sendApiError(res, 502, 'Unable to save progress', requestId);
  }
  if (!record.video_completed_at && isVideoComplete(watched, module.duration_seconds)) {
    const { error } = await admin.from('training_records').update({ video_completed_at: new Date().toISOString() })
      .eq('id', record.id).is('video_completed_at', null).is('completed_at', null);
    if (error) return sendApiError(res, 502, 'Unable to save progress', requestId);
  }
  const { data, error } = await admin.from('training_records').select('*').eq('id', record.id).single();
  if (error) return sendApiError(res, 502, 'Unable to load progress', requestId);

  // Nothing left but completion (no sign-off needed): complete it. This
  // also retries a completion that failed on an earlier request.
  if (readyToSelfComplete(data, module)) {
    const done = await completeRecord(admin, data, module, {});
    if (!done.error) return res.status(200).json({ data: done.record });
  }
  return res.status(200).json({ data });
}

async function quiz(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateQuizSubmit(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const c = await learnerContext(ctx);
  if (c.error) return sendApiError(res, c.status, c.error, requestId);
  const { record, module } = c;
  if (record.completed_at) return sendApiError(res, 409, 'This training is already complete', requestId);
  if (!record.video_completed_at) return sendApiError(res, 409, 'Finish the video before taking the quiz', requestId);
  if (record.quiz_passed_at) {
    // Passed earlier but completion didn't go through: finish it now.
    if (readyToSelfComplete(record, module)) {
      const done = await completeRecord(admin, record, module, {});
      if (done.error) return sendApiError(res, 502, 'You passed, but the training could not be marked complete. Try again.', requestId);
      return res.status(200).json({ data: { record: done.record, passed: true, score: record.quiz_score, passMark: module.pass_mark } });
    }
    return sendApiError(res, 409, 'You already passed this quiz', requestId);
  }
  if (!(module.quiz || []).length) return sendApiError(res, 409, 'This module has no quiz', requestId);
  if (!quizFullyAnswered(module.quiz, req.body.answers)) return sendApiError(res, 400, 'Answer every question before submitting', requestId);

  // Never grade against a missing or partial key: a bad key must not let
  // anyone pass.
  const { data: key, error: keyError } = await admin.from('training_quiz_keys').select('answers').eq('module_id', module.id).maybeSingle();
  if (keyError) return sendApiError(res, 502, 'Unable to load the quiz', requestId);
  if (!quizKeyComplete(module.quiz, key?.answers)) {
    logApiError({ requestId, route: ROUTE, facilityId: req.body.facilityId }, new Error(`quiz key incomplete for module ${module.id}`));
    return sendApiError(res, 503, 'This quiz is not set up correctly. Ask a trainer to open the module and save the quiz again.', requestId);
  }
  const result = gradeQuiz(module.quiz, key.answers, req.body.answers);
  const passed = result.score >= module.pass_mark;

  // One atomic attempt: concurrent submissions serialize, and once a pass
  // is recorded a later attempt is refused instead of overwriting it.
  const { data, error } = await admin.rpc('training_record_quiz_attempt', { p_record: record.id, p_score: result.score, p_passed: passed });
  if (error?.message?.includes('not open for a quiz attempt')) return sendApiError(res, 409, 'This quiz was already passed or the training is complete. Reload the page.', requestId);
  if (error) return sendApiError(res, 502, 'Unable to save the quiz result', requestId);

  let saved = data;
  if (passed && readyToSelfComplete(data, module)) {
    const done = await completeRecord(admin, data, module, {});
    if (done.error) return sendApiError(res, 502, 'You passed, but the training could not be marked complete. Submit again to retry.', requestId);
    saved = done.record;
  }
  return res.status(200).json({ data: { record: saved, score: result.score, correct: result.correct, total: result.total, passed, missed: result.missed, passMark: module.pass_mark } });
}

async function feedback(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateFeedback(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await whoAmI(ctx.auth, req.body.facilityId);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const found = await loadModule(admin, req.body.facilityId, req.body.moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  const { data, error } = await admin.from('training_feedback').insert({
    facility_id: req.body.facilityId,
    module_id: found.module.id,
    user_id: ctx.auth.user.id,
    author_name: (me.employeeName || ctx.auth.user.email || 'Staff').slice(0, 120),
    at_seconds: req.body.atSeconds ?? null,
    rating: req.body.rating || null,
    comment: req.body.comment?.trim() || null,
  }).select('*').single();
  if (error) {
    logApiError({ requestId, route: ROUTE, userId: ctx.auth.user.id, facilityId: req.body.facilityId }, error);
    return sendApiError(res, 502, 'Unable to save the feedback', requestId);
  }
  return res.status(200).json({ data });
}

// ---- in-person training ---------------------------------------------------------
//
// Group or classroom training recorded by the trainer: the employee watched
// the video with the trainer and passed a paper quiz. Two steps, because the
// trainer's e-signature is bound to the record id: in-person-prepare finds or
// creates the record, then in-person-record completes it with that signature.
// The employee can add their own e-signature later (in-person-attest).

async function loadActiveEmployee(admin, facilityId, employeeId) {
  const { data, error } = await admin.from('employees').select('id, name, status, user_id, facility_id').eq('id', employeeId).maybeSingle();
  if (error) return { error: 'Unable to look up the employee', status: 502 };
  if (!data || data.facility_id !== facilityId) return { error: 'Employee not found', status: 404 };
  if (data.status === 'inactive' || data.status === 'terminated') return { error: 'This employee is not active', status: 409 };
  return { employee: data };
}

async function inPersonPrepare(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateInPersonPrepare(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, moduleId, employeeId } = req.body;
  if (me.employeeId && me.employeeId === employeeId) return sendApiError(res, 403, 'You cannot record your own training. Ask another trainer.', requestId);
  const found = await loadModule(admin, facilityId, moduleId);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  if (found.module.status !== 'active') return sendApiError(res, 409, 'This module is not active', requestId);
  const emp = await loadActiveEmployee(admin, facilityId, employeeId);
  if (emp.error) return sendApiError(res, emp.status, emp.error, requestId);
  const rec = await loadOrCreateRecord(admin, facilityId, found.module, employeeId, emp.employee.user_id || null);
  if (rec.error) return sendApiError(res, 502, 'Unable to load the training record', requestId);
  if (rec.record.completed_at) return sendApiError(res, 409, `${emp.employee.name} has already completed this module`, requestId);
  return res.status(200).json({ data: rec.record });
}

async function inPersonRecord(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateInPersonRecord(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, recordId, signatureId, trainedOn, quizScore, evidence, notes } = req.body;

  const { data: record, error } = await admin.from('training_records').select('*').eq('id', recordId).maybeSingle();
  if (error) return sendApiError(res, 502, 'Unable to look up the record', requestId);
  if (!record || record.facility_id !== facilityId) return sendApiError(res, 404, 'Training record not found', requestId);
  if (record.completed_at) return sendApiError(res, 409, 'This training is already complete', requestId);
  if (record.user_id === auth.user.id || (me.employeeId && me.employeeId === record.employee_id)) {
    return sendApiError(res, 403, 'You cannot record your own training. Ask another trainer.', requestId);
  }
  const found = await loadModule(admin, facilityId, record.module_id);
  if (found.error) return sendApiError(res, found.status, found.error, requestId);
  const module = found.module;
  if (module.status !== 'active') return sendApiError(res, 409, 'This module is not active', requestId);
  const problem = inPersonProblem(module, req.body);
  if (problem) return sendApiError(res, 409, problem, requestId);
  const emp = await loadActiveEmployee(admin, facilityId, record.employee_id);
  if (emp.error) return sendApiError(res, emp.status, emp.error, requestId);

  const { data: sig } = await admin.from('signature_records')
    .select('id, facility_id, signed_by, document_type, document_id, signed_at').eq('id', signatureId).maybeSingle();
  const sigProblem = checkSignoffSignature(sig, { facilityId, recordId, userId: auth.user.id });
  if (sigProblem) return sendApiError(res, 403, sigProblem, requestId);

  const at = inPersonTimestamp(trainedOn);
  const now = new Date().toISOString();
  const trainerName = me.employeeName || auth.user.email;
  const hasQuiz = (module.quiz || []).length > 0;
  const done = await completeRecord(admin, record, module, {
    watched_seconds: Math.max(record.watched_seconds || 0, module.duration_seconds || 0),
    video_completed_at: record.video_completed_at || at,
    ...(hasQuiz ? { quiz_attempts: (record.quiz_attempts || 0) + 1, quiz_score: quizScore, quiz_passed_at: at } : {}),
    // A trainer-led attestation from an earlier, unfinished session covered
    // different training: drop it. The employee signs this record afterwards.
    supervised_by: null,
    attested_name: null,
    attested_at: null,
    attestation_path: null,
    in_person_on: trainedOn,
    in_person_by: auth.user.id,
    in_person_trainer_name: trainerName,
    in_person_evidence: evidence.trim(),
    signoff_by: auth.user.id,
    signoff_name: trainerName,
    signoff_at: now,
    signoff_signature_id: signatureId,
    signoff_notes: notes?.trim() || null,
  }, { notes: `In-person training on ${trainedOn} (${evidence.trim()}); recorded in ResinOps Training.` });
  if (done.error) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, done.error);
    return sendApiError(res, 502, 'Unable to record the in-person training', requestId);
  }
  if (record.attestation_path) await admin.storage.from(BUCKET).remove([record.attestation_path]);
  return res.status(200).json({ data: done.record });
}

async function inPersonAttest(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateInPersonAttest(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await whoAmI(auth, req.body.facilityId);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { facilityId, recordId } = req.body;
  const { data: record, error } = await admin.from('training_records').select('*').eq('id', recordId).maybeSingle();
  if (error) return sendApiError(res, 502, 'Unable to look up the record', requestId);
  if (!record || record.facility_id !== facilityId) return sendApiError(res, 404, 'Training record not found', requestId);
  const self = !!me.employeeId && me.employeeId === record.employee_id;
  if (me.access !== 'manage' && !self) return sendApiError(res, 403, 'Only the employee or a trainer can collect this signature', requestId);
  if (!record.in_person_on || !record.completed_at) return sendApiError(res, 409, 'This is not a completed in-person training record', requestId);
  if (record.attested_at) return sendApiError(res, 409, 'The employee has already signed this record', requestId);
  const emp = await loadActiveEmployee(admin, facilityId, record.employee_id);
  if (emp.error) return sendApiError(res, emp.status, emp.error, requestId);
  if (!namesMatch(req.body.attestedName, emp.employee.name)) {
    return sendApiError(res, 400, `Type the name as it appears on the roster: ${emp.employee.name}`, requestId);
  }

  const png = decodeSignaturePng(req.body.signaturePng);
  const path = `${facilityId}/${record.module_id}/attest-${record.id}-${randomUUID()}.png`;
  const { error: upError } = await admin.storage.from(BUCKET).upload(path, png, { contentType: 'image/png', upsert: false });
  if (upError) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, upError);
    return sendApiError(res, 502, 'Unable to save the signature', requestId);
  }
  // The database allows this one change to a completed in-person record, once.
  const { data, error: updError } = await admin.from('training_records')
    .update({ attested_name: req.body.attestedName.trim(), attested_at: new Date().toISOString(), attestation_path: path })
    .eq('id', record.id).is('attested_at', null).select('*').maybeSingle();
  if (updError || !data) {
    await admin.storage.from(BUCKET).remove([path]);
    if (updError) {
      logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId }, updError);
      return sendApiError(res, 502, 'Unable to save the signature', requestId);
    }
    return sendApiError(res, 409, 'The employee has already signed this record', requestId);
  }
  return res.status(200).json({ data });
}

// ---- trainer-led sessions -------------------------------------------------------

async function attest(ctx) {
  const { req, res, admin, auth, requestId } = ctx;
  const err = validateAttest(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const c = await learnerContext(ctx);
  if (c.error) return sendApiError(res, c.status, c.error, requestId);
  const { record, module, employee } = c;
  if (!namesMatch(req.body.attestedName, employee.name)) {
    return sendApiError(res, 400, `Type the name as it appears on the roster: ${employee.name}`, requestId);
  }
  if (record.completed_at || record.attested_at) return sendApiError(res, 409, 'This session is already signed', requestId);
  if (!record.video_completed_at) return sendApiError(res, 409, 'Finish the video first', requestId);
  if ((module.quiz || []).length && !record.quiz_passed_at) return sendApiError(res, 409, 'Pass the quiz first', requestId);

  const png = decodeSignaturePng(req.body.signaturePng);
  // A fresh path per attempt, never overwritten: a request that loses the
  // race below removes its own file and can't replace the winner's.
  const path = `${req.body.facilityId}/${module.id}/attest-${record.id}-${randomUUID()}.png`;
  const { error: upError } = await admin.storage.from(BUCKET).upload(path, png, { contentType: 'image/png', upsert: false });
  if (upError) {
    logApiError({ requestId, route: ROUTE, userId: auth.user.id, facilityId: req.body.facilityId }, upError);
    return sendApiError(res, 502, 'Unable to save the signature', requestId);
  }
  const { data, error } = await admin.from('training_records')
    .update({ attested_name: req.body.attestedName.trim(), attested_at: new Date().toISOString(), attestation_path: path })
    .eq('id', record.id).is('attested_at', null).is('completed_at', null).select('*').maybeSingle();
  if (error || !data) {
    await admin.storage.from(BUCKET).remove([path]);
    if (error) return sendApiError(res, 502, 'Unable to save the attestation', requestId);
    return sendApiError(res, 409, 'This session is already signed', requestId);
  }
  let saved = data;
  if (readyToSelfComplete(data, module)) {
    const done = await completeRecord(admin, data, module, {});
    if (!done.error) saved = done.record;
  }
  return res.status(200).json({ data: saved });
}

async function attestationUrl(ctx) {
  const { req, res, admin, requestId } = ctx;
  const err = validateRecordAction(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const me = await requireManage(ctx);
  if (me.error) return sendApiError(res, me.status, me.error, requestId);
  const { data: record } = await admin.from('training_records').select('id, facility_id, attestation_path').eq('id', req.body.recordId).maybeSingle();
  if (!record || record.facility_id !== req.body.facilityId) return sendApiError(res, 404, 'Training record not found', requestId);
  if (!record.attestation_path) return res.status(200).json({ data: { url: null } });
  const { data } = await admin.storage.from(BUCKET).createSignedUrl(record.attestation_path, 600);
  return res.status(200).json({ data: { url: data?.signedUrl || null } });
}

// ---- reviewer-link actions (no login) -------------------------------------

async function loadReviewLink(admin, token) {
  const { data } = await admin.from('training_review_links')
    .select('id, facility_id, module_id, label, expires_at, revoked_at').eq('token_hash', hashToken(token)).maybeSingle();
  if (!data || data.revoked_at || Date.parse(data.expires_at) < Date.now()) return null;
  return data;
}

async function reviewOpen({ req, res, admin, requestId }) {
  const err = validateTokenOnly(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const link = await loadReviewLink(admin, req.body.token);
  if (!link) return sendApiError(res, 404, 'This review link is invalid or has expired.', requestId);
  const found = await loadModule(admin, link.facility_id, link.module_id);
  if (found.error) return sendApiError(res, 404, 'This review link is invalid or has expired.', requestId);
  const m = found.module;
  const { data: fac } = await admin.from('facilities').select('facility_name').eq('id', link.facility_id).maybeSingle();
  return res.status(200).json({
    data: {
      facilityName: fac?.facility_name || '',
      linkLabel: link.label,
      expiresAt: link.expires_at,
      module: { title: m.title, code: m.code, versionLabel: m.version_label, description: m.description, durationSeconds: m.duration_seconds, status: m.status },
      ...(await signedMediaUrls(admin, m, REVIEW_VIDEO_URL_SECONDS)),
    },
  });
}

async function reviewFeedback({ req, res, admin, requestId }) {
  const err = validateFeedback(req.body);
  if (err) return sendApiError(res, 400, err, requestId);
  const link = await loadReviewLink(admin, req.body.token);
  if (!link) return sendApiError(res, 404, 'This review link is invalid or has expired.', requestId);
  const { data, error } = await admin.from('training_feedback').insert({
    facility_id: link.facility_id,
    module_id: link.module_id,
    review_link_id: link.id,
    author_name: `${req.body.authorName.trim()} (review link)`.slice(0, 120),
    at_seconds: req.body.atSeconds ?? null,
    rating: req.body.rating || null,
    comment: req.body.comment?.trim() || null,
  }).select('id, created_at').single();
  if (error) {
    logApiError({ requestId, route: ROUTE, facilityId: link.facility_id }, error);
    return sendApiError(res, 502, 'Unable to save the feedback', requestId);
  }
  return res.status(200).json({ data });
}

// ---- dispatch ----------------------------------------------------------------

const AUTH_ACTIONS = {
  'module-save': { run: moduleSave, limit: 120 },
  'module-quiz': { run: moduleQuiz, limit: 240 },
  'media-upload-url': { run: mediaUploadUrl, limit: 60 },
  'media-confirm': { run: mediaConfirm, limit: 60 },
  assign: { run: assign, limit: 120 },
  signoff: { run: signoff, limit: 120 },
  'feedback-resolve': { run: feedbackResolve, limit: 600 },
  'review-link-create': { run: reviewLinkCreate, limit: 60 },
  'review-link-revoke': { run: reviewLinkRevoke, limit: 60 },
  'video-url': { run: videoUrl, limit: 240 },
  progress: { run: progress, limit: 2000 },
  quiz: { run: quiz, limit: 60 },
  feedback: { run: feedback, limit: 300 },
  attest: { run: attest, limit: 120 },
  'attestation-url': { run: attestationUrl, limit: 600 },
  'in-person-prepare': { run: inPersonPrepare, limit: 240 },
  'in-person-record': { run: inPersonRecord, limit: 240 },
  'in-person-attest': { run: inPersonAttest, limit: 120 },
};

const TOKEN_ACTIONS = {
  'review-open': { run: reviewOpen, limit: 60 },
  feedback: { run: reviewFeedback, limit: 60 },
};

export default async function handler(req, res) {
  const requestId = initializeApiRequest(req, res);
  applyCors(req, res);
  if (!isOriginAllowed(req.headers?.origin)) return res.status(403).json({ error: 'Origin not allowed' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const actionName = req.body?.action;
  const viaToken = typeof req.body?.token === 'string' && TOKEN_ACTIONS[actionName];
  const action = viaToken ? TOKEN_ACTIONS[actionName] : AUTH_ACTIONS[actionName];
  if (!action) return sendApiError(res, 400, 'Unknown action', requestId);

  let auth = null;
  let rateKey;
  if (viaToken) {
    rateKey = `${ROUTE}:${actionName}:ip:${clientIp(req)}`;
  } else {
    auth = await authenticateRequest(req);
    if (auth.error) return sendApiError(res, auth.status, auth.error, requestId);
    rateKey = `${ROUTE}:${actionName}:${auth.user.id}`;
  }
  const limited = checkRateLimit(rateKey, { limit: action.limit, windowMs: 60 * 60_000 });
  if (!limited.allowed) {
    res.setHeader('Retry-After', String(limited.retryAfterSeconds));
    return sendApiError(res, 429, 'Too many requests. Try again later.', requestId);
  }

  const admin = getServiceRoleClient();
  if (!admin) return sendApiError(res, 503, 'Training is not configured', requestId);

  try {
    return await action.run({ req, res, auth, admin, requestId });
  } catch (error) {
    logApiError({ requestId, route: ROUTE, userId: auth?.user?.id, facilityId: req.body?.facilityId }, error);
    return sendApiError(res, 500, 'Training request failed', requestId);
  }
}
