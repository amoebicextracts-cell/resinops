// ============================================================
// Training helpers (pure, unit-tested in test/training.test.js)
// ============================================================

export const STATUS_LABEL = {
  not_started: 'Not started',
  watching: 'Watching',
  quiz: 'Quiz to take',
  attest: 'Employee signature needed',
  awaiting_signoff: 'Awaiting hands-on sign-off',
  complete: 'Complete',
};

export const STATUS_PILL = {
  not_started: 'tr-pill-grey',
  watching: 'tr-pill-amber',
  quiz: 'tr-pill-amber',
  attest: 'tr-pill-amber',
  awaiting_signoff: 'tr-pill-blue',
  complete: 'tr-pill-green',
};

/** Where an employee is in a module. */
export function trainingStatus(record, module) {
  if (!record) return 'not_started';
  if (record.completed_at) return 'complete';
  if (!record.video_completed_at) return record.watched_seconds > 0 ? 'watching' : 'not_started';
  const hasQuiz = (module?.quiz || []).length > 0;
  if (hasQuiz && !record.quiz_passed_at) return 'quiz';
  if (needsAttestation(record)) return 'attest';
  return 'awaiting_signoff';
}

/** Trainer-led record still waiting for the employee's signed attestation (mirrors api/_training.js). */
export function needsAttestation(record) {
  return !!(record && record.supervised_by && !record.attested_at && !record.in_person_on);
}

/** In-person completion still waiting for the employee's own e-signature (mirrors api/_training.js). */
export function needsEmployeeEsign(record) {
  return !!(record && record.in_person_on && record.completed_at && !record.attested_at);
}

/** Staff a trainer can record in-person training for: active, not the trainer, not already complete. */
export function inPersonCandidates(employees, records, moduleId, myEmployeeId) {
  const done = new Set((records || []).filter(r => r.module_id === moduleId && r.completed_at).map(r => r.employee_id));
  return (employees || [])
    .filter(e => e.status !== 'inactive' && e.status !== 'terminated' && e.id !== myEmployeeId && !done.has(e.id))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** Staff a trainer can run a session for: active, no login of their own. */
export function supervisableStaff(employees) {
  return (employees || [])
    .filter(e => !e.user_id && e.status !== 'inactive' && e.status !== 'terminated')
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** 75 -> "1:15", 3725 -> "1:02:05". */
export function fmtClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? `${h}:` : '') + `${mm}:${String(r).padStart(2, '0')}`;
}

/** "12:34" -> 754, "1:02:05" -> 3725, "90" -> 90; null if not a valid length. */
export function parseClock(text) {
  const t = String(text ?? '').trim();
  if (!/^\d+(:\d{1,2}){0,2}$/.test(t)) return null;
  const parts = t.split(':').map(Number);
  if (parts.slice(1).some(n => n > 59)) return null;
  const s = parts.reduce((acc, n) => acc * 60 + n, 0);
  return s >= 1 && s <= 36000 ? s : null;
}

export function watchPercent(record, module) {
  const d = module?.duration_seconds;
  if (!d) return 0;
  return Math.min(100, Math.round(((record?.watched_seconds || 0) / d) * 100));
}

/** 'overdue' | 'due_soon' | null for an incomplete assignment. */
export function dueState(assignment, record, today = new Date().toISOString().slice(0, 10)) {
  if (!assignment?.due_date || record?.completed_at) return null;
  if (assignment.due_date < today) return 'overdue';
  const soon = new Date(Date.parse(today) + 7 * 86400_000).toISOString().slice(0, 10);
  return assignment.due_date <= soon ? 'due_soon' : null;
}

/** Records that need a trainer: video (and quiz, if any) done, not yet signed. */
export function signoffQueue(records, modules) {
  const byId = new Map((modules || []).map(m => [m.id, m]));
  return (records || []).filter(r => {
    const m = byId.get(r.module_id);
    return m && m.requires_signoff && trainingStatus(r, m) === 'awaiting_signoff';
  });
}

/** Open feedback count and "confusing" count per module. */
export function feedbackSummary(feedback) {
  const out = {};
  for (const f of feedback || []) {
    const s = (out[f.module_id] ||= { open: 0, confusing: 0, clear: 0, total: 0 });
    s.total++;
    if (f.status === 'open') s.open++;
    if (f.rating === 'confusing') s.confusing++;
    if (f.rating === 'clear') s.clear++;
  }
  return out;
}

/** Feedback sorted for review: open first, then by module time, then newest. */
export function sortFeedback(list) {
  const rank = { open: 0, resolved: 1, wont_fix: 1 };
  return [...(list || [])].sort((a, b) =>
    (rank[a.status] ?? 2) - (rank[b.status] ?? 2)
    || (a.at_seconds ?? 1e9) - (b.at_seconds ?? 1e9)
    || String(b.created_at).localeCompare(String(a.created_at)));
}

/** "/review/<43-char token>" -> token, else null. */
export function reviewTokenFromPath(pathname) {
  const m = /^\/review\/([A-Za-z0-9_-]{43})\/?$/.exec(String(pathname || ''));
  return m ? m[1] : null;
}

/** Editor quiz model: blank question. */
export function blankQuestion() {
  return { prompt: '', options: ['', ''], answer: null };
}

/** Client-side check before saving a quiz (the API re-checks). */
export function quizProblems(questions) {
  const problems = [];
  (questions || []).forEach((q, i) => {
    const n = i + 1;
    if (!q.prompt?.trim()) problems.push(`Question ${n}: enter the question.`);
    const opts = (q.options || []).filter(o => o?.trim());
    if (opts.length < 2) problems.push(`Question ${n}: needs at least 2 options.`);
    if (!Number.isInteger(q.answer) || !q.options?.[q.answer]?.trim()) problems.push(`Question ${n}: mark the correct option.`);
  });
  return problems;
}

/** Drop empty options and remap the answer index accordingly. */
export function cleanQuestions(questions) {
  return (questions || []).map(q => {
    const kept = [];
    let answer = null;
    (q.options || []).forEach((o, i) => {
      if (o?.trim()) {
        if (i === q.answer) answer = kept.length;
        kept.push(o.trim());
      }
    });
    return { ...(q.id ? { id: q.id } : {}), prompt: (q.prompt || '').trim(), options: kept, answer };
  });
}

/** One CSV cell: quoted, and formula-leading text neutralised so a comment
 *  like "=HYPERLINK(...)" opens as text in a spreadsheet (CSV injection). */
export function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

// ---- Certificates ------------------------------------------------------------

export function certificateFileName(employeeName, moduleCode, code) {
  const safe = s => String(s || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `Training-Certificate_${safe(employeeName)}_${safe(moduleCode)}_${safe(code)}.pdf`;
}

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const fmtLong = iso => (iso ? new Date(iso).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : '-');

/** The facts printed on one certificate. */
export function certificateFacts({ record, module, employee, document }) {
  return {
    employee: employee?.name || 'Employee',
    title: module.title,
    code: module.code,
    version: module.version_label,
    procedure: document ? `${document.doc_key}${module.document_version_label ? ` v${module.document_version_label}` : ''} - ${document.title}` : null,
    completed: fmtLong(record.completed_at),
    watched: fmtLong(record.video_completed_at),
    quiz: (module.quiz || []).length ? `${record.quiz_score}% (pass mark ${module.pass_mark}%, ${record.quiz_attempts} attempt${record.quiz_attempts === 1 ? '' : 's'})` : 'No quiz for this module',
    signoff: record.signoff_at
      ? `${record.signoff_name || 'Trainer'} on ${fmtLong(record.signoff_at)} (password-verified e-signature${record.in_person_on ? ', in-person training record' : ''})`
      : 'Not required for this module',
    session: record.in_person_on
      ? `In person on ${fmtLong(`${record.in_person_on}T12:00:00Z`)}, led by ${record.in_person_trainer_name || record.signoff_name || 'the trainer'}. Record on file: ${clip(record.in_person_evidence || '-', 120)}. `
        + (record.attested_at
          ? `Employee e-signed as "${record.attested_name || ''}" on ${fmtLong(record.attested_at)}.`
          : 'Employee e-signature pending; the signed paper record is on file.')
      : record.supervised_by
        ? `Trainer-led session. Employee signed the attestation as "${record.attested_name || ''}" on ${fmtLong(record.attested_at)}.`
        : null,
    certificateCode: record.certificate_code,
  };
}

/** Draw one certificate on the current page of a landscape jsPDF document. */
export function drawCertificate(pdf, facts, facilityName) {
  const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight();
  pdf.setDrawColor(74, 124, 89); pdf.setLineWidth(1.2); pdf.rect(10, 10, W - 20, H - 20);
  pdf.setLineWidth(0.3); pdf.rect(13, 13, W - 26, H - 26);
  const center = (text, y, size, style = 'normal') => { pdf.setFont('helvetica', style); pdf.setFontSize(size); pdf.text(text, W / 2, y, { align: 'center' }); };
  center(facilityName || '', 30, 13, 'bold');
  center('Certificate of Training Completion', 46, 24, 'bold');
  center('This certifies that', 60, 11);
  center(facts.employee, 74, 22, 'bold');
  center('has completed the training module', 86, 11);
  center(pdf.splitTextToSize(`${facts.title} (${facts.code} v${facts.version})`, W - 60), 98, 15, 'bold');
  let y = 116;
  const row = (label, value) => {
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10); pdf.text(label, 40, y);
    pdf.setFont('helvetica', 'normal');
    const lines = pdf.splitTextToSize(String(value), W - 120);
    pdf.text(lines, 95, y, { lineHeightFactor: 1.3 });
    y += 6 + 4.6 * (Math.max(1, lines.length) - 1);
  };
  if (facts.procedure) row('Procedure (SOP):', facts.procedure);
  row('Completed:', facts.completed);
  row('Video watched:', facts.watched);
  row('Quiz:', facts.quiz);
  row('Hands-on sign-off:', facts.signoff);
  if (facts.session) row('Session:', facts.session);
  if (facts.attestationImage) {
    const sy = Math.min(y, H - 54); // stay clear of the certificate code and footer
    pdf.setFont('helvetica', 'bold'); pdf.setFontSize(10); pdf.text('Employee signature:', 40, sy + 6);
    try { pdf.addImage(facts.attestationImage, 'PNG', 95, sy, 54, 16); } catch { /* unreadable image: the text line above still records it */ }
  }
  pdf.setFont('helvetica', 'bold'); pdf.setFontSize(11);
  pdf.text(`Certificate ${facts.certificateCode}`, W / 2, H - 30, { align: 'center' });
  pdf.setFont('helvetica', 'normal'); pdf.setFontSize(8);
  pdf.text('Issued by ResinOps Training. To verify, search this certificate code in ResinOps > Training > Records.', W / 2, H - 23, { align: 'center' });
}
