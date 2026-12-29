// ============================================================
// Training — People & Labor module
//
// Learners: watch assigned/active modules, leave feedback pinned to a
// moment in the video, take the quiz. Trainers (owner/admin/manager):
// build modules (video, captions, quiz, linked SOP version), assign them,
// share review links, sign off hands-on demos with an e-signature, work
// the feedback queue, and export completion certificates (PDF, e.g. for
// upload to the payroll/HR system).
//
// Reads go straight to Supabase (RLS); every write goes through
// api/training.js.
// ============================================================

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import jsPDF from "jspdf";
import TrainingPlayer, { TRAINING_CSS } from "./TrainingPlayer.jsx";
import SignToConfirmModal from "./SignToConfirmModal.jsx";
import { authenticatedApiFetch, formatApiError } from "./lib/api";
import { supabase, isSupabaseEnabled, getCurrentFacility } from "./lib/supabase";
import {
  STATUS_LABEL, STATUS_PILL, trainingStatus, fmtClock, parseClock, watchPercent, supervisableStaff, needsAttestation, dueState, signoffQueue,
  needsEmployeeEsign, inPersonCandidates,
  feedbackSummary, sortFeedback, blankQuestion, quizProblems, cleanQuestions,
  certificateFacts, certificateFileName, drawCertificate, csvCell,
} from "./lib/training";

const PAGE = 1000;
const PROGRESS_EVERY_SECONDS = 10;

async function listAll(table, columns = "*") {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select(columns)
      .eq("facility_id", getCurrentFacility()).order("created_at", { ascending: false }).order("id")
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE) return rows;
  }
}

async function api(body, fallback) {
  const res = await authenticatedApiFetch("/api/training", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ facilityId: getCurrentFacility(), ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatApiError(res, data, fallback));
  return data.data;
}

const fmtDate = s => (s ? new Date(s).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
// A calendar date (YYYY-MM-DD) shown as that same day in any time zone.
const fmtDay = d => (d ? fmtDate(`${d}T12:00:00`) : "—");
const localToday = () => { const n = new Date(); return new Date(n.getTime() - n.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

function videoDuration(file) {
  return new Promise(resolve => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    v.preload = "metadata";
    v.onloadedmetadata = () => { const d = Math.round(v.duration); URL.revokeObjectURL(url); resolve(Number.isFinite(d) && d > 0 ? d : null); };
    v.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    v.src = url;
  });
}

function downloadPdf(pdf, name) {
  pdf.save(name);
}

export default function Training() {
  const [me, setMe] = useState(null);
  const [data, setData] = useState({ modules: [], records: [], assignments: [], feedback: [], links: [], employees: [], documents: [] });
  const [facilityName, setFacilityName] = useState("");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [tab, setTab] = useState("mine");
  const [openModuleId, setOpenModuleId] = useState(null);

  const reload = useCallback(async () => {
    const fac = getCurrentFacility();
    const { data: who, error } = await supabase.rpc("training_me", { p_facility: fac });
    if (error) throw error;
    setMe(who);
    const manage = who?.access === "manage";
    const [modules, records, assignments, feedback, employees, documents, links, facility] = await Promise.all([
      listAll("training_modules"),
      listAll("training_records"),
      listAll("training_assignments"),
      listAll("training_feedback"),
      listAll("employees", "id, name, status, user_id, created_at"),
      manage ? listAll("controlled_documents", "id, doc_key, title, status, created_at").catch(() => []) : Promise.resolve([]),
      manage ? listAll("training_review_links", "id, module_id, label, expires_at, revoked_at, created_at") : Promise.resolve([]),
      supabase.from("facilities").select("facility_name").eq("id", fac).maybeSingle(),
    ]);
    setFacilityName(facility?.data?.facility_name || "");
    setData({ modules, records, assignments, feedback, links, employees, documents });
  }, []);

  useEffect(() => {
    if (!isSupabaseEnabled) { setLoading(false); return; }
    let active = true;
    reload().catch(e => active && setErr(e.message || "Could not load training.")).finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [reload]);

  if (!isSupabaseEnabled) return <div className="tr-wrap">Training needs your ResinOps cloud account. Sign in to a facility to use it.</div>;
  if (loading) return <div className="tr-wrap" style={{ color: "var(--text-3)" }}>Loading training…</div>;
  if (me?.access === "none") return <div className="tr-wrap">You don't have access to Training at this facility.</div>;

  const manage = me?.access === "manage";
  const queue = signoffQueue(data.records, data.modules);
  const openFeedback = data.feedback.filter(f => f.status === "open").length;
  const tabs = [["mine", "🎓 My training"]];
  if (manage) tabs.push(["session", "▶ Trainer-led session"], ["modules", "🎬 Modules"], ["signoffs", `✍ Sign-offs${queue.length ? ` (${queue.length})` : ""}`], ["feedback", `💬 Feedback${openFeedback ? ` (${openFeedback})` : ""}`], ["records", "📜 Records & certificates"]);

  const ctx = { me, manage, data, reload, setErr, facilityName };

  return (
    <div className="tr-wrap">
      <style>{TRAINING_CSS}</style>
      <div style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 20, fontWeight: 700 }}>Training</div>
        <div style={{ fontSize: 12, color: "var(--text-3)" }}>Video modules tied to your SOPs: watch, quiz, hands-on sign-off, certificate.</div>
      </div>
      <div className="tr-tabs">
        {tabs.map(([v, l]) => <button key={v} className={"tr-tab" + (tab === v ? " active" : "")} onClick={() => { setTab(v); setOpenModuleId(null); setErr(""); }}>{l}</button>)}
      </div>
      {err && <div style={{ fontSize: 12, color: "var(--danger)", marginBottom: 10 }}>{err}</div>}
      {tab === "session" && manage && <SessionTab ctx={ctx} />}
      {tab === "mine" && (openModuleId
        ? <LearnModule ctx={ctx} moduleId={openModuleId} onBack={() => setOpenModuleId(null)} />
        : <MyTraining ctx={ctx} onOpen={setOpenModuleId} />)}
      {tab === "modules" && manage && <ModulesTab ctx={ctx} />}
      {tab === "signoffs" && manage && <SignoffsTab ctx={ctx} queue={queue} />}
      {tab === "feedback" && manage && <FeedbackTab ctx={ctx} />}
      {tab === "records" && manage && <RecordsTab ctx={ctx} />}
    </div>
  );
}

// ---- Learner -----------------------------------------------------------------

function MyTraining({ ctx, onOpen }) {
  const { me, data, reload } = ctx;
  const [esign, setEsign] = useState(null); // my in-person record I'm signing
  if (!me?.employee_id) {
    return <div className="tr-card">Your login isn't linked to an employee record yet, so training can't be recorded for you. Ask an admin to link it in <b>Employees → Login Access</b>.</div>;
  }
  const assigned = new Map(data.assignments.filter(a => a.employee_id === me.employee_id).map(a => [a.module_id, a]));
  const recordFor = id => data.records.find(r => r.module_id === id && r.employee_id === me.employee_id);
  const active = data.modules.filter(m => m.status === "active" || recordFor(m.id));
  const sorted = [...active].sort((a, b) => (assigned.has(b.id) - assigned.has(a.id)) || a.title.localeCompare(b.title));
  if (!sorted.length) return <div className="tr-card" style={{ color: "var(--text-3)" }}>No training modules yet.</div>;
  if (esign) {
    const self = data.employees.find(e => e.id === me.employee_id) || { id: me.employee_id, name: me.employee_name || "" };
    return <AttestPanel ctx={ctx} module={data.modules.find(m => m.id === esign.module_id)} employee={self} inPersonRecord={esign}
      onSigned={async () => { setEsign(null); await reload(); }} onCancel={() => setEsign(null)} />;
  }
  return (
    <div>
      {sorted.map(m => {
        const rec = recordFor(m.id);
        const st = trainingStatus(rec, m);
        const a = assigned.get(m.id);
        const due = dueState(a, rec);
        return (
          <div key={m.id} className="tr-card" style={{ display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontWeight: 600 }}>{m.title} <span style={{ fontSize: 11, color: "var(--text-3)" }}>{m.code} v{m.version_label}</span></div>
              <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 2 }}>
                {m.duration_seconds ? fmtClock(m.duration_seconds) + " video" : "video"}{(m.quiz || []).length ? ` · ${m.quiz.length}-question quiz` : ""}{m.requires_signoff ? " · hands-on sign-off" : ""}
                {a ? ` · assigned${a.due_date ? ", due " + fmtDate(a.due_date) : ""}` : ""}
              </div>
              {st !== "complete" && rec && <div className="tr-bar" style={{ marginTop: 6, maxWidth: 260 }}><div style={{ width: watchPercent(rec, m) + "%" }} /></div>}
            </div>
            <span className={"tr-pill " + STATUS_PILL[st]}>{STATUS_LABEL[st]}</span>
            {needsEmployeeEsign(rec) && <button className="tr-btn tr-secondary" onClick={() => setEsign(rec)}>Sign my in-person record…</button>}
            {due && <span className={"tr-pill " + (due === "overdue" ? "tr-pill-red" : "tr-pill-amber")}>{due === "overdue" ? "Overdue" : "Due soon"}</span>}
            <button className="tr-btn tr-primary" onClick={() => onOpen(m.id)}>{st === "complete" ? "Rewatch" : st === "not_started" ? "Start" : "Continue"}</button>
          </div>
        );
      })}
    </div>
  );
}

function LearnModule({ ctx, moduleId, onBack, employee = null }) {
  const { me, data, reload, setErr } = ctx;
  const module = data.modules.find(m => m.id === moduleId);
  const subjectId = employee ? employee.id : me.employee_id;
  const who = employee ? { employeeId: employee.id } : {};
  const [urls, setUrls] = useState(null);
  const [record, setRecord] = useState(() => data.records.find(r => r.module_id === moduleId && r.employee_id === subjectId) || null);
  const [answers, setAnswers] = useState({});
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const lastSent = useRef(0);
  const sending = useRef(false);

  useEffect(() => {
    let active = true;
    api({ action: "video-url", moduleId }, "Could not load the video").then(u => active && setUrls(u)).catch(e => setErr(e.message));
    return () => { active = false; };
  }, [moduleId, setErr]);

  const sendProgress = useCallback(async (position) => {
    if (sending.current || record?.completed_at) return;
    sending.current = true;
    try {
      const rec = await api({ action: "progress", moduleId, position, ...who }, "Could not save progress");
      setRecord(rec);
    } catch (e) { setErr(e.message); } finally { sending.current = false; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moduleId, record?.completed_at, setErr, employee?.id]);

  // Everything done but not marked complete (a module with no sign-off
  // whose completion failed earlier): a progress report retries it.
  const needsRetry = !!(module && record && record.video_completed_at && !record.completed_at && !module.requires_signoff
    && (!(module.quiz || []).length || record.quiz_passed_at));
  // A trainer-led record the employee now opens on their own login: one
  // progress report converts it to self-service (the API does the switch).
  const needsConvert = !employee && needsAttestation(record) && !record?.completed_at;
  useEffect(() => {
    if (needsConvert) sendProgress(record.watched_seconds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsConvert]);
  useEffect(() => {
    if (needsRetry) sendProgress(record.watched_seconds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsRetry]);

  function onTime(t) {
    if (t - lastSent.current >= PROGRESS_EVERY_SECONDS) { lastSent.current = t; sendProgress(t); }
  }
  // Until the video is complete, don't allow skipping past what's been watched.
  function onSeeking(v) {
    if (record?.video_completed_at) return;
    const limit = Math.max(record?.watched_seconds || 0, lastSent.current) + 2;
    if (v.currentTime > limit) v.currentTime = limit;
  }

  async function submitQuiz() {
    const quiz = module.quiz || [];
    if (quiz.some(q => answers[q.id] === undefined)) { setErr("Answer every question first."); return; }
    setBusy(true); setErr("");
    try {
      const r = await api({ action: "quiz", moduleId, answers, ...who }, "Could not submit the quiz");
      setResult(r); setRecord(r.record);
      if (!r.passed) setAnswers({});
      await reload();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  if (!module) return null;
  const st = trainingStatus(record, module);
  const quiz = module.quiz || [];

  return (
    <div>
      <button className="tr-btn tr-secondary" onClick={() => { reload(); onBack(); }} style={{ marginBottom: 10 }}>{employee ? "← End session" : "← All training"}</button>
      {employee && (
        <div className="tr-card" style={{ borderColor: "var(--accent-2)", fontSize: 13 }}>
          <b>Trainer-led session for {employee.name}.</b> Hand the device to {String(employee.name).split(" ")[0]}: they watch the video and answer the quiz themselves, then sign below. You sign off the hands-on part afterwards in <b>Sign-offs</b>.
        </div>
      )}
      <div className="tr-card">
        <div style={{ fontWeight: 700, fontSize: 16 }}>{module.title}</div>
        <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 10 }}>{module.code} v{module.version_label}{module.description ? " · " + module.description : ""}</div>
        <TrainingPlayer
          videoUrl={urls?.videoUrl}
          captionsUrl={urls?.captionsUrl}
          onTime={onTime}
          onSeeking={onSeeking}
          onEnded={v => sendProgress(v.duration)}
          onSendFeedback={fb => api({ action: "feedback", moduleId, ...fb, authorName: undefined }, "Could not send feedback")}
          feedbackNote="Your trainer reads every comment; it's how these videos get better."
        />
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10 }}>
          <span className={"tr-pill " + STATUS_PILL[st]}>{STATUS_LABEL[st]}</span>
          {!record?.video_completed_at && <span style={{ fontSize: 12, color: "var(--text-3)" }}>Watched {watchPercent(record, module)}%. Watch to the end to unlock {quiz.length ? "the quiz" : "the next step"}.</span>}
          {st === "awaiting_signoff" && <span style={{ fontSize: 12 }}>{employee ? `Next: watch ${employee.name} do it on the floor, then sign off in Sign-offs.` : "Next: show a trainer you can do it on the floor. They'll sign you off."}</span>}
          {st === "complete" && <span style={{ fontSize: 12 }}>Completed {fmtDate(record.completed_at)} · certificate {record.certificate_code}</span>}
        </div>
      </div>

      {st === "quiz" && (
        <div className="tr-card">
          <div className="tr-h">Quiz · pass mark {module.pass_mark}%</div>
          {result && !result.passed && <div className="tr-box" style={{ color: "var(--danger)", fontSize: 12 }}>You scored {result.score}% ({result.correct}/{result.total}). Rewatch the parts you weren't sure of and try again.</div>}
          {quiz.map((q, i) => (
            <div key={q.id} style={{ marginBottom: 12 }}>
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>{i + 1}. {q.prompt}</div>
              {q.options.map((o, oi) => (
                <label key={oi} style={{ display: "block", fontSize: 13, padding: "3px 0", cursor: "pointer" }}>
                  <input type="radio" name={q.id} checked={answers[q.id] === oi} onChange={() => setAnswers(a => ({ ...a, [q.id]: oi }))} /> {o}
                </label>
              ))}
            </div>
          ))}
          <button className="tr-btn tr-primary" disabled={busy} onClick={submitQuiz}>{busy ? "Checking…" : "Submit answers"}</button>
        </div>
      )}
      {result?.passed && <div className="tr-card" style={{ color: "var(--accent-2)" }}>Passed with {result.score}%. {employee ? "Now sign below." : module.requires_signoff ? "A trainer will now sign off your hands-on demo." : "Training complete."}</div>}
      {employee && st === "attest" && <AttestPanel ctx={ctx} module={module} employee={employee} onSigned={async rec => { setRecord(rec); await reload(); }} />}
    </div>
  );
}

// ---- Trainer-led sessions (staff without a login) -----------------------------

function SessionTab({ ctx }) {
  const { data } = ctx;
  const staff = supervisableStaff(data.employees);
  const active = data.modules.filter(m => m.status === "active").sort((a, b) => a.title.localeCompare(b.title));
  const [employeeId, setEmployeeId] = useState("");
  const [moduleId, setModuleId] = useState("");
  const [running, setRunning] = useState(null);

  if (running) return <LearnModule ctx={ctx} moduleId={running.moduleId} employee={running.employee} onBack={() => setRunning(null)} />;
  const employee = staff.find(e => e.id === employeeId);
  const recordFor = mid => data.records.find(r => r.module_id === mid && r.employee_id === employeeId);
  return (
    <div className="tr-card">
      <div className="tr-h">Run a module for someone without a login</div>
      <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 10 }}>
        For staff who don't have a ResinOps account. They watch and take the quiz on this device, then sign an attestation on screen. Their record, certificate and Gusto PDF are the same as everyone else's.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(220px,1fr))", gap: 10, marginBottom: 10 }}>
        <div><label className="tr-lbl">Employee</label>
          <select className="tr-inp" value={employeeId} onChange={e => setEmployeeId(e.target.value)}>
            <option value="">— choose —</option>
            {staff.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select></div>
        <div><label className="tr-lbl">Module</label>
          <select className="tr-inp" value={moduleId} onChange={e => setModuleId(e.target.value)}>
            <option value="">— choose —</option>
            {active.map(m => {
              const st = employeeId ? trainingStatus(recordFor(m.id), m) : null;
              return <option key={m.id} value={m.id}>{m.title} ({m.code} v{m.version_label}){st ? ` · ${STATUS_LABEL[st]}` : ""}</option>;
            })}
          </select></div>
      </div>
      {!staff.length && <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 8 }}>Everyone on the roster has a login (or there are no active employees).</div>}
      <button className="tr-btn tr-primary" disabled={!employee || !moduleId} onClick={() => setRunning({ moduleId, employee })}>Start session ▶</button>
    </div>
  );
}

// Trainer-led sessions sign before completion; in-person records (inPersonRecord) are
// already complete and the employee adds their own signature later.
function AttestPanel({ ctx, module, employee, onSigned, inPersonRecord = null, onCancel = null }) {
  const { setErr } = ctx;
  const canvasRef = useRef(null);
  const drawing = useRef(false);
  const [drawn, setDrawn] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const g = c.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = "#111111"; g.lineWidth = 2.5; g.lineCap = "round"; g.lineJoin = "round";
  }, []);

  const point = e => {
    const c = canvasRef.current, r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height];
  };
  function down(e) { e.preventDefault(); canvasRef.current.setPointerCapture?.(e.pointerId); drawing.current = true; const g = canvasRef.current.getContext("2d"); const [x, y] = point(e); g.beginPath(); g.moveTo(x, y); }
  function move(e) { if (!drawing.current) return; e.preventDefault(); const g = canvasRef.current.getContext("2d"); const [x, y] = point(e); g.lineTo(x, y); g.stroke(); setDrawn(true); }
  function up() { drawing.current = false; }
  function clear() { const c = canvasRef.current, g = c.getContext("2d"); g.fillStyle = "#ffffff"; g.fillRect(0, 0, c.width, c.height); setDrawn(false); }

  async function submit() {
    if (!name.trim() || !drawn) { setErr("Type your name and sign in the box."); return; }
    setBusy(true); setErr("");
    try {
      const signed = { attestedName: name.trim(), signaturePng: canvasRef.current.toDataURL("image/png") };
      const rec = inPersonRecord
        ? await api({ action: "in-person-attest", recordId: inPersonRecord.id, ...signed }, "Could not save the signature")
        : await api({ action: "attest", moduleId: module.id, employeeId: employee.id, ...signed }, "Could not save the signature");
      await onSigned(rec);
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <div className="tr-card">
      <div className="tr-h">Employee attestation{inPersonRecord ? `: ${employee.name}` : ""}</div>
      <div style={{ fontSize: 13, marginBottom: 10 }}>
        {inPersonRecord
          ? <>I attended in-person training on "{module.title}" ({module.code} v{module.version_label}) on {fmtDay(inPersonRecord.in_person_on)}, watched the training video, answered the quiz myself on paper, and understand the procedure.</>
          : <>I watched the training video "{module.title}" ({module.code} v{module.version_label}) in full, answered the quiz myself, and understand the procedure.</>}
      </div>
      <label className="tr-lbl">Your full name</label>
      <input className="tr-inp" style={{ maxWidth: 320, marginBottom: 10 }} value={name} onChange={e => setName(e.target.value)} placeholder={employee.name} autoComplete="off" />
      <label className="tr-lbl">Sign here</label>
      <canvas ref={canvasRef} width={600} height={170}
        style={{ width: "100%", maxWidth: 600, height: "auto", aspectRatio: "600 / 170", border: "1px solid var(--border)", borderRadius: 8, background: "#fff", touchAction: "none", display: "block", cursor: "crosshair" }}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerLeave={up} onPointerCancel={up} />
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <button className="tr-btn tr-secondary" disabled={busy} onClick={clear}>Clear</button>
        <button className="tr-btn tr-primary" disabled={busy || !drawn || !name.trim()} onClick={submit}>{busy ? "Saving…" : "Sign"}</button>
        {onCancel && <button className="tr-btn tr-secondary" disabled={busy} onClick={onCancel}>Cancel</button>}
      </div>
    </div>
  );
}

// ---- Trainer: modules --------------------------------------------------------

const EMPTY_MODULE = { code: "", title: "", description: "", versionLabel: "1.0", status: "draft", documentId: "", documentVersionLabel: "", passMark: 80, requiresSignoff: true, questions: [] };

function ModulesTab({ ctx }) {
  const { data } = ctx;
  const [editing, setEditing] = useState(null); // module id or "new"
  const fb = feedbackSummary(data.feedback);
  if (editing) return <ModuleEditor ctx={ctx} moduleId={editing === "new" ? null : editing} onClose={() => setEditing(null)} />;
  const sorted = [...data.modules].sort((a, b) => a.code.localeCompare(b.code) || b.version_label.localeCompare(a.version_label, undefined, { numeric: true }));
  return (
    <div>
      <div style={{ display: "flex", marginBottom: 10 }}><div style={{ flex: 1 }} /><button className="tr-btn tr-primary" onClick={() => setEditing("new")}>+ New module</button></div>
      {!sorted.length && <div className="tr-card" style={{ color: "var(--text-3)" }}>No modules yet. Create one, upload its video, write a short quiz, then make it active.</div>}
      {sorted.length > 0 && (
        <div className="tr-card" style={{ padding: 0, overflowX: "auto" }}>
          <table className="tr-tbl">
            <thead><tr><th>Module</th><th>Version</th><th>Status</th><th>Video</th><th>Quiz</th><th>Assigned</th><th>Complete</th><th>Feedback</th><th /></tr></thead>
            <tbody>
              {sorted.map(m => {
                const assigned = data.assignments.filter(a => a.module_id === m.id).length;
                const done = data.records.filter(r => r.module_id === m.id && r.completed_at).length;
                const f = fb[m.id];
                return (
                  <tr key={m.id}>
                    <td><b style={{ color: "var(--text)" }}>{m.title}</b><div style={{ fontSize: 11 }}>{m.code}</div></td>
                    <td>v{m.version_label}</td>
                    <td><span className={"tr-pill " + (m.status === "active" ? "tr-pill-green" : m.status === "draft" ? "tr-pill-amber" : "tr-pill-grey")}>{m.status}</span></td>
                    <td>{m.video_path ? fmtClock(m.duration_seconds) : <span style={{ color: "var(--danger)" }}>none</span>}</td>
                    <td>{(m.quiz || []).length || "—"}</td>
                    <td>{assigned}</td>
                    <td>{done}</td>
                    <td>{f ? `${f.open} open${f.confusing ? ` · ${f.confusing} confusing` : ""}` : "—"}</td>
                    <td><button className="tr-btn tr-secondary" onClick={() => setEditing(m.id)}>Open</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ModuleEditor({ ctx, moduleId, onClose }) {
  const { data, reload, setErr } = ctx;
  const existing = data.modules.find(m => m.id === moduleId) || null;
  const [form, setForm] = useState(() => existing ? {
    code: existing.code, title: existing.title, description: existing.description || "", versionLabel: existing.version_label,
    status: existing.status, documentId: existing.document_id || "", documentVersionLabel: existing.document_version_label || "",
    passMark: existing.pass_mark, requiresSignoff: existing.requires_signoff, questions: null,
  } : { ...EMPTY_MODULE });
  const [busy, setBusy] = useState("");
  const [preview, setPreview] = useState(null);
  const videoRef = useRef(null);
  const capRef = useRef(null);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  useEffect(() => {
    if (!moduleId) return;
    let active = true;
    api({ action: "module-quiz", moduleId }, "Could not load the quiz")
      .then(q => active && setForm(f => ({ ...f, questions: q.questions.length ? q.questions : [] })))
      .catch(e => setErr(e.message));
    return () => { active = false; };
  }, [moduleId, setErr]);

  async function save(extra = {}) {
    const questions = form.questions === null ? undefined : cleanQuestions(form.questions);
    if (questions) {
      const problems = quizProblems(questions);
      if (problems.length) { setErr(problems[0]); return null; }
    }
    setBusy("save"); setErr("");
    try {
      const saved = await api({
        action: "module-save", moduleId: moduleId || undefined,
        module: {
          code: form.code, title: form.title, description: form.description, versionLabel: form.versionLabel,
          status: extra.status || form.status, documentId: form.documentId || null, documentVersionLabel: form.documentVersionLabel || null,
          passMark: Number(form.passMark), requiresSignoff: form.requiresSignoff, ...(questions ? { questions } : {}),
        },
      }, "Could not save the module");
      await reload();
      return saved;
    } catch (e) { setErr(e.message); return null; } finally { setBusy(""); }
  }

  async function upload(kind) {
    const file = (kind === "video" ? videoRef : capRef).current?.files?.[0];
    if (!file) { setErr("Choose a file first."); return; }
    // Know the video's length before creating anything, so a failed
    // detection never leaves a half-made module behind.
    let durationSeconds;
    if (kind === "video") {
      setBusy(kind);
      durationSeconds = (await videoDuration(file)) ?? parseClock(manualLength);
      if (!durationSeconds) {
        setBusy("");
        setNeedLength(true);
        setErr("This browser couldn't read the video's length. Enter it below (for example 12:34) and upload again.");
        return;
      }
    }
    let id = moduleId;
    if (!id) { const saved = await save(); if (!saved) { setBusy(""); return; } id = saved.id; }
    setBusy(kind); setErr("");
    try {
      const mimeType = kind === "video" ? (file.type || "video/mp4") : "text/vtt";
      const start = await api({ action: "media-upload-url", moduleId: id, kind, fileName: file.name, mimeType, fileSize: file.size }, "Could not start the upload");
      const { error } = await supabase.storage.from("training-media").uploadToSignedUrl(start.path, start.token, file, { contentType: mimeType });
      if (error) throw new Error("Upload failed: " + error.message);
      await api({ action: "media-confirm", moduleId: id, kind, path: start.path, durationSeconds }, "Could not attach the file");
      await reload();
      if (!moduleId) onClose();
    } catch (e) { setErr(e.message); } finally { setBusy(""); }
  }

  const [manualLength, setManualLength] = useState("");
  const [needLength, setNeedLength] = useState(false);

  async function openPreview() {
    try { setPreview(await api({ action: "video-url", moduleId }, "Could not load the video")); } catch (e) { setErr(e.message); }
  }

  const qs = form.questions || [];
  const setQ = (i, patch) => set("questions", qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));

  return (
    <div>
      <button className="tr-btn tr-secondary" onClick={onClose} style={{ marginBottom: 10 }}>← Modules</button>
      <div className="tr-card">
        <div className="tr-h">{existing ? `Module ${existing.code} v${existing.version_label}` : "New module"}</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(180px,1fr))", gap: 10 }}>
          <div><label className="tr-lbl">Code</label><input className="tr-inp" value={form.code} onChange={e => set("code", e.target.value)} placeholder="M12-VAPECAP" /></div>
          <div style={{ gridColumn: "span 2" }}><label className="tr-lbl">Title</label><input className="tr-inp" value={form.title} onChange={e => set("title", e.target.value)} placeholder="Vape Cartridge Capping" /></div>
          <div><label className="tr-lbl">Version</label><input className="tr-inp" value={form.versionLabel} onChange={e => set("versionLabel", e.target.value)} /></div>
          <div><label className="tr-lbl">Status</label>
            <select className="tr-inp" value={form.status} onChange={e => set("status", e.target.value)}>
              <option value="draft">Draft (trainers only)</option><option value="active">Active (staff can take it)</option><option value="retired">Retired</option>
            </select></div>
          <div><label className="tr-lbl">Teaches SOP / document</label>
            <select className="tr-inp" value={form.documentId} onChange={e => set("documentId", e.target.value)}>
              <option value="">— none —</option>
              {data.documents.filter(d => d.status !== "retired").sort((a, b) => a.doc_key.localeCompare(b.doc_key)).map(d => <option key={d.id} value={d.id}>{d.doc_key} · {d.title}</option>)}
            </select></div>
          <div><label className="tr-lbl">SOP version taught</label><input className="tr-inp" value={form.documentVersionLabel} onChange={e => set("documentVersionLabel", e.target.value)} placeholder="1.0" /></div>
          <div><label className="tr-lbl">Quiz pass mark %</label><input className="tr-inp" type="number" min={1} max={100} value={form.passMark} onChange={e => set("passMark", e.target.value)} /></div>
        </div>
        <div style={{ marginTop: 10 }}><label className="tr-lbl">Description</label><textarea className="tr-inp" rows={2} value={form.description} onChange={e => set("description", e.target.value)} /></div>
        <label style={{ fontSize: 12, display: "flex", gap: 6, alignItems: "center", marginTop: 8 }}>
          <input type="checkbox" checked={form.requiresSignoff} onChange={e => set("requiresSignoff", e.target.checked)} /> Requires a trainer's hands-on sign-off (e-signed) before it counts as complete
        </label>
        <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
          <button className="tr-btn tr-primary" disabled={!!busy} onClick={async () => { const s = await save(); if (s && !moduleId) onClose(); }}>{busy === "save" ? "Saving…" : "Save"}</button>
        </div>
      </div>

      <div className="tr-card">
        <div className="tr-h">Video and captions</div>
        <div style={{ fontSize: 12, marginBottom: 8 }}>
          {existing?.video_path ? <>Video: {fmtClock(existing.duration_seconds)} · {existing.video_size ? (existing.video_size / 1048576).toFixed(1) + " MB" : ""} <button className="tr-btn tr-secondary" onClick={openPreview}>Preview</button></> : "No video yet."}
          {existing?.captions_path ? " · captions attached" : ""}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 6 }}>
          <input ref={videoRef} type="file" accept="video/mp4,video/webm" disabled={!!busy} onChange={() => { setManualLength(""); setNeedLength(false); }} />
          <button className="tr-btn tr-secondary" disabled={!!busy} onClick={() => upload("video")}>{busy === "video" ? "Uploading…" : existing?.video_path ? "Replace video" : "Upload video"}</button>
        </div>
        {needLength && (
          <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6, fontSize: 12 }}>
            <label className="tr-lbl" style={{ margin: 0 }}>Video length</label>
            <input className="tr-inp" style={{ width: 110 }} value={manualLength} onChange={e => setManualLength(e.target.value)} placeholder="12:34" />
            {manualLength && !parseClock(manualLength) ? <span style={{ color: "var(--danger)" }}>Use m:ss or h:mm:ss</span> : null}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input ref={capRef} type="file" accept=".vtt,text/vtt" disabled={!!busy} />
          <button className="tr-btn tr-secondary" disabled={!!busy} onClick={() => upload("captions")}>{busy === "captions" ? "Uploading…" : "Upload captions (.vtt)"}</button>
        </div>
        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6 }}>MP4 or WebM up to 300 MB. Once anyone completes this version, the video and quiz are locked: save changes as a new version.</div>
        {preview && <div style={{ marginTop: 10 }}><TrainingPlayer videoUrl={preview.videoUrl} captionsUrl={preview.captionsUrl} /></div>}
      </div>

      <div className="tr-card">
        <div className="tr-h">Quiz ({qs.length} question{qs.length === 1 ? "" : "s"})</div>
        {form.questions === null && moduleId && <div style={{ fontSize: 12, color: "var(--text-3)" }}>Loading quiz…</div>}
        {qs.map((q, i) => (
          <div key={i} className="tr-box">
            <div style={{ display: "flex", gap: 8 }}>
              <input className="tr-inp" value={q.prompt} onChange={e => setQ(i, { prompt: e.target.value })} placeholder={`Question ${i + 1}`} />
              <button className="tr-btn tr-danger" onClick={() => set("questions", qs.filter((_, j) => j !== i))}>Remove</button>
            </div>
            {q.options.map((o, oi) => (
              <div key={oi} style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4 }}>
                <input type="radio" name={`ans-${i}`} checked={q.answer === oi} onChange={() => setQ(i, { answer: oi })} title="Correct answer" />
                <input className="tr-inp" value={o} onChange={e => setQ(i, { options: q.options.map((x, xi) => (xi === oi ? e.target.value : x)) })} placeholder={`Option ${oi + 1}`} />
                {q.options.length > 2 && <button className="tr-btn tr-secondary" onClick={() => setQ(i, { options: q.options.filter((_, xi) => xi !== oi), answer: q.answer === oi ? null : q.answer > oi ? q.answer - 1 : q.answer })}>×</button>}
              </div>
            ))}
            {q.options.length < 6 && <button className="tr-btn tr-secondary" style={{ marginTop: 4 }} onClick={() => setQ(i, { options: [...q.options, ""] })}>+ Option</button>}
            <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>Select the radio button next to the correct answer.</div>
          </div>
        ))}
        {form.questions !== null || !moduleId ? <button className="tr-btn tr-secondary" onClick={() => set("questions", [...qs, blankQuestion()])}>+ Question</button> : null}
        <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6 }}>Answers are stored separately and never sent to learners. Click Save above after editing.</div>
      </div>

      {existing && <AssignPanel ctx={ctx} module={existing} />}
      {existing && <ReviewLinksPanel ctx={ctx} module={existing} />}
    </div>
  );
}

function AssignPanel({ ctx, module }) {
  const { data, reload, setErr } = ctx;
  const [selected, setSelected] = useState([]);
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const staff = data.employees.filter(e => e.status !== "inactive" && e.status !== "terminated").sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const assignments = new Map(data.assignments.filter(a => a.module_id === module.id).map(a => [a.employee_id, a]));

  async function run(remove) {
    if (!selected.length) { setErr("Tick at least one person."); return; }
    setBusy(true); setErr("");
    try { await api({ action: "assign", moduleId: module.id, employeeIds: selected, dueDate: due || null, remove }, "Could not update assignments"); setSelected([]); await reload(); }
    catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <div className="tr-card">
      <div className="tr-h">Assign to staff</div>
      {!staff.length && <div style={{ fontSize: 12, color: "var(--text-3)" }}>No employees yet. Add them in Employees.</div>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(220px,1fr))", gap: 4 }}>
        {staff.map(e => {
          const a = assignments.get(e.id);
          const rec = data.records.find(r => r.module_id === module.id && r.employee_id === e.id);
          const st = trainingStatus(rec, module);
          return (
            <label key={e.id} style={{ fontSize: 12, display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={selected.includes(e.id)} onChange={ev => setSelected(s => (ev.target.checked ? [...s, e.id] : s.filter(x => x !== e.id)))} />
              {e.name}{!e.user_id && <span title="No login linked" style={{ color: "var(--amber)" }}> ⚠</span>}
              {a && <span className="tr-pill tr-pill-grey">assigned{a.due_date ? " · " + fmtDate(a.due_date) : ""}</span>}
              {rec && <span className={"tr-pill " + STATUS_PILL[st]}>{STATUS_LABEL[st]}</span>}
            </label>
          );
        })}
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "end", marginTop: 8, flexWrap: "wrap" }}>
        <div><label className="tr-lbl">Due date (optional)</label><input type="date" className="tr-inp" value={due} onChange={e => setDue(e.target.value)} /></div>
        <button className="tr-btn tr-primary" disabled={busy} onClick={() => run(false)}>Assign selected</button>
        <button className="tr-btn tr-secondary" disabled={busy} onClick={() => run(true)}>Unassign selected</button>
      </div>
      <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6 }}>⚠ = no login linked; that person can't take training until an admin links their login in Employees.</div>
    </div>
  );
}

function ReviewLinksPanel({ ctx, module }) {
  const { data, reload, setErr } = ctx;
  const [label, setLabel] = useState("");
  const [days, setDays] = useState(14);
  const [created, setCreated] = useState(null);
  const links = data.links.filter(l => l.module_id === module.id);

  async function create() {
    if (!label.trim()) { setErr("Give the link a label, e.g. the reviewer's name."); return; }
    setErr("");
    try {
      const l = await api({ action: "review-link-create", moduleId: module.id, label: label.trim(), days: Number(days) }, "Could not create the link");
      setCreated(`${window.location.origin}/review/${l.token}`); setLabel(""); await reload();
    } catch (e) { setErr(e.message); }
  }
  async function revoke(id) {
    setErr("");
    try { await api({ action: "review-link-revoke", linkId: id }, "Could not revoke the link"); await reload(); } catch (e) { setErr(e.message); }
  }

  return (
    <div className="tr-card">
      <div className="tr-h">Reviewer links (no login needed)</div>
      <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 8 }}>For someone outside ResinOps (a partner, consultant or new hire before onboarding) to watch this module and leave feedback. Each link works only for this module and expires.</div>
      <div style={{ display: "flex", gap: 8, alignItems: "end", flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 180 }}><label className="tr-lbl">Label (who it's for)</label><input className="tr-inp" value={label} onChange={e => setLabel(e.target.value)} placeholder="Luke - review" /></div>
        <div><label className="tr-lbl">Expires after (days)</label><input className="tr-inp" type="number" min={1} max={90} value={days} onChange={e => setDays(e.target.value)} style={{ width: 90 }} /></div>
        <button className="tr-btn tr-primary" onClick={create}>Create link</button>
      </div>
      {created && (
        <div className="tr-box" style={{ fontSize: 12 }}>
          Copy this link now; it won't be shown again:<br />
          <code style={{ wordBreak: "break-all" }}>{created}</code>{" "}
          <button className="tr-btn tr-secondary" onClick={() => navigator.clipboard?.writeText(created)}>Copy</button>
        </div>
      )}
      {links.length > 0 && (
        <table className="tr-tbl" style={{ marginTop: 8 }}>
          <thead><tr><th>Label</th><th>Created</th><th>Expires</th><th>Status</th><th /></tr></thead>
          <tbody>
            {links.map(l => {
              const live = !l.revoked_at && Date.parse(l.expires_at) > Date.now();
              return (
                <tr key={l.id}>
                  <td>{l.label}</td><td>{fmtDate(l.created_at)}</td><td>{fmtDate(l.expires_at)}</td>
                  <td>{l.revoked_at ? "revoked" : live ? "active" : "expired"}</td>
                  <td>{live && <button className="tr-btn tr-danger" onClick={() => revoke(l.id)}>Revoke</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---- Trainer: sign-offs ------------------------------------------------------

function SignoffsTab({ ctx, queue }) {
  const { me, data, reload, setErr } = ctx;
  const [signing, setSigning] = useState(null); // { record, module, employee, notes }
  const [notes, setNotes] = useState({});
  const emp = id => data.employees.find(e => e.id === id);
  const mod = id => data.modules.find(m => m.id === id);

  function buildPdf({ record, module, employee, note }) {
    const pdf = new jsPDF();
    let y = 18;
    pdf.setFontSize(15); pdf.setFont(undefined, "bold"); pdf.text("Training Hands-On Sign-Off", 14, y); y += 10;
    pdf.setFontSize(10); pdf.setFont(undefined, "normal");
    [
      `Employee: ${employee?.name || record.employee_id}`,
      `Module: ${module.title} (${module.code} v${module.version_label})`,
      `Video completed: ${fmtDate(record.video_completed_at)}`,
      `Quiz: ${(module.quiz || []).length ? `${record.quiz_score}% (pass mark ${module.pass_mark}%)` : "none"}`,
      ...(record.supervised_by ? [`Session: trainer-led; employee attestation signed as "${record.attested_name || ""}" on ${fmtDate(record.attested_at)}`] : []),
      `Notes: ${note || "-"}`,
    ].forEach(l => { pdf.text(pdf.splitTextToSize(l, 180), 14, y); y += 7; });
    y += 6;
    pdf.text(pdf.splitTextToSize("By signing I confirm I observed this employee perform the procedure correctly on the floor, and that they are competent to perform it.", 180), 14, y);
    return pdf;
  }

  async function finish(sig) {
    const { record, note } = signing;
    try { await api({ action: "signoff", recordId: record.id, signatureId: sig.id, notes: note || undefined }, "Could not record the sign-off"); await reload(); }
    catch (e) { setErr(e.message); } finally { setSigning(null); }
  }

  if (!queue.length) return <div className="tr-card" style={{ color: "var(--text-3)" }}>Nobody is waiting for a hands-on sign-off.</div>;
  return (
    <div>
      {queue.map(r => {
        const m = mod(r.module_id), e = emp(r.employee_id);
        const own = r.employee_id === me.employee_id;
        return (
          <div key={r.id} className="tr-card">
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <b>{e?.name || "Employee"}</b> · {m.title} <span style={{ fontSize: 11, color: "var(--text-3)" }}>{m.code} v{m.version_label}</span>
                <div style={{ fontSize: 11, color: "var(--text-3)" }}>Video {fmtDate(r.video_completed_at)}{(m.quiz || []).length ? ` · quiz ${r.quiz_score}% (${r.quiz_attempts} attempt${r.quiz_attempts === 1 ? "" : "s"})` : ""}{r.supervised_by ? " · trainer-led, employee signed" : ""}</div>
              </div>
              <input className="tr-inp" style={{ maxWidth: 300 }} placeholder="Notes from the demo (optional)" value={notes[r.id] || ""} onChange={ev => setNotes(n => ({ ...n, [r.id]: ev.target.value }))} />
              <button className="tr-btn tr-primary" disabled={own} title={own ? "Another trainer must sign off your own training" : ""} onClick={() => setSigning({ record: r, module: m, employee: e, note: notes[r.id] || "" })}>Sign off…</button>
            </div>
          </div>
        );
      })}
      {signing && (
        <SignToConfirmModal
          title={`Sign off ${signing.employee?.name || "employee"}`}
          description={`Confirms you watched ${signing.employee?.name || "this employee"} perform "${signing.module.title}" correctly. This completes the training and issues a certificate.`}
          documentType="training_signoff"
          documentId={signing.record.id}
          documentLabel={`Hands-on sign-off: ${signing.employee?.name || signing.record.employee_id} - ${signing.module.code} v${signing.module.version_label}`}
          facilityId={getCurrentFacility()}
          buildPdf={() => buildPdf(signing)}
          onSigned={finish}
          onCancel={() => setSigning(null)}
        />
      )}
    </div>
  );
}

// ---- Trainer: feedback -------------------------------------------------------

function FeedbackTab({ ctx }) {
  const { data, reload, setErr } = ctx;
  const [moduleFilter, setModuleFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("open");
  const [notes, setNotes] = useState({});
  const mod = id => data.modules.find(m => m.id === id);
  const list = sortFeedback(data.feedback.filter(f => (!moduleFilter || f.module_id === moduleFilter) && (!statusFilter || f.status === statusFilter)));

  async function setStatus(f, status) {
    setErr("");
    try { await api({ action: "feedback-resolve", feedbackId: f.id, status, note: notes[f.id] || undefined }, "Could not update the feedback"); await reload(); }
    catch (e) { setErr(e.message); }
  }

  function exportCsv() {
    const esc = csvCell;
    const rows = [["Module", "Version", "Time", "Author", "Rating", "Comment", "Status", "Resolution", "Date"]]
      .concat(list.map(f => { const m = mod(f.module_id); return [m?.code, m?.version_label, f.at_seconds != null ? fmtClock(f.at_seconds) : "", f.author_name, f.rating || "", f.comment || "", f.status, f.resolution_note || "", f.created_at?.slice(0, 10)]; }));
    const blob = new Blob([rows.map(r => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "training-feedback.csv"; a.click(); URL.revokeObjectURL(a.href);
  }

  return (
    <div>
      <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
        <select className="tr-inp" style={{ maxWidth: 280 }} value={moduleFilter} onChange={e => setModuleFilter(e.target.value)}>
          <option value="">All modules</option>
          {data.modules.map(m => <option key={m.id} value={m.id}>{m.code} v{m.version_label} · {m.title}</option>)}
        </select>
        <select className="tr-inp" style={{ maxWidth: 160 }} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
          <option value="open">Open</option><option value="resolved">Resolved</option><option value="wont_fix">Won't fix</option><option value="">All</option>
        </select>
        <div style={{ flex: 1 }} />
        <button className="tr-btn tr-secondary" onClick={exportCsv} disabled={!list.length}>Export CSV</button>
      </div>
      {!list.length && <div className="tr-card" style={{ color: "var(--text-3)" }}>No feedback here.</div>}
      {list.map(f => {
        const m = mod(f.module_id);
        return (
          <div key={f.id} className="tr-card">
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 12 }}>
              <b>{m?.code} v{m?.version_label}</b>
              {f.at_seconds != null && <span className="tr-pill tr-pill-blue">at {fmtClock(f.at_seconds)}</span>}
              {f.rating && <span className={"tr-pill " + (f.rating === "confusing" ? "tr-pill-amber" : "tr-pill-green")}>{f.rating}</span>}
              <span style={{ color: "var(--text-3)" }}>{f.author_name} · {fmtDate(f.created_at)}</span>
              <div style={{ flex: 1 }} />
              <span className={"tr-pill " + (f.status === "open" ? "tr-pill-red" : "tr-pill-grey")}>{f.status.replace("_", " ")}</span>
            </div>
            {f.comment && <div style={{ fontSize: 13, marginTop: 6, whiteSpace: "pre-wrap" }}>{f.comment}</div>}
            {f.resolution_note && <div style={{ fontSize: 12, marginTop: 4, color: "var(--text-3)" }}>Resolution: {f.resolution_note}</div>}
            <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
              <input className="tr-inp" style={{ maxWidth: 380 }} placeholder="What was done (optional)" value={notes[f.id] || ""} onChange={e => setNotes(n => ({ ...n, [f.id]: e.target.value }))} />
              {f.status === "open"
                ? <><button className="tr-btn tr-primary" onClick={() => setStatus(f, "resolved")}>Resolved</button><button className="tr-btn tr-secondary" onClick={() => setStatus(f, "wont_fix")}>Won't fix</button></>
                : <button className="tr-btn tr-secondary" onClick={() => setStatus(f, "open")}>Reopen</button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---- Trainer: record in-person training ------------------------------------------
//
// Group or classroom training: the trainer ran the video with the group and
// graded a paper quiz. Pick the module and the people, then e-sign once per
// person (each signature is bound to that person's record). The employee's
// own e-signature can be added later from the pending list.

function InPersonPanel({ ctx, onClose }) {
  const { me, data, reload, setErr } = ctx;
  const active = data.modules.filter(m => m.status === "active").sort((a, b) => a.title.localeCompare(b.title));
  const [moduleId, setModuleId] = useState("");
  const [picked, setPicked] = useState([]);
  const [trainedOn, setTrainedOn] = useState(localToday);
  const [score, setScore] = useState("100");
  const [evidence, setEvidence] = useState("Signed paper quiz on file");
  const [handsOn, setHandsOn] = useState(false);
  const [notes, setNotes] = useState("");
  const [queue, setQueue] = useState([]);
  const [signing, setSigning] = useState(null); // { record, employee, module }
  const [preparing, setPreparing] = useState(false);
  const [doneNames, setDoneNames] = useState([]);
  const module = active.find(m => m.id === moduleId);
  const hasQuiz = (module?.quiz || []).length > 0;
  const candidates = module ? inPersonCandidates(data.employees, data.records, module.id, me?.employee_id) : [];
  const scoreNum = /^\d{1,3}$/.test(score.trim()) ? Number(score.trim()) : NaN;

  function problem() {
    if (!module) return "Choose a module.";
    if (!picked.length) return "Tick at least one person.";
    if (!trainedOn || trainedOn > localToday()) return "Enter the training date (not in the future).";
    if (hasQuiz && !(scoreNum >= 0 && scoreNum <= 100)) return "Enter the paper quiz score (0 to 100).";
    if (hasQuiz && scoreNum < module.pass_mark) return `${scoreNum}% is below the ${module.pass_mark}% pass mark: retrain and re-quiz before recording.`;
    if (!evidence.trim()) return "Say what paper record is on file.";
    if (module.requires_signoff && !handsOn) return "This module needs a hands-on demonstration: tick that you observed it.";
    return null;
  }

  async function stop(message) {
    if (message) setErr(message);
    setSigning(null); setQueue([]); setPreparing(false);
    await reload();
  }
  // The module is fixed for the whole run: the form is locked while preparing or signing.
  async function next(list, forModule) {
    if (!list.length) { await stop(null); return; }
    const [employee, ...rest] = list;
    setQueue(rest); setPreparing(true);
    try {
      const record = await api({ action: "in-person-prepare", moduleId: forModule.id, employeeId: employee.id }, `Could not start ${employee.name}'s record`);
      setSigning({ record, employee, module: forModule });
    } catch (e) { await stop(e.message); return; }
    setPreparing(false);
  }
  function start() {
    const p = problem();
    if (p) { setErr(p); return; }
    setErr(""); setDoneNames([]);
    next(candidates.filter(e => picked.includes(e.id)), module);
  }
  async function signed(sig) {
    const { record, employee, module } = signing;
    const hasQuiz = (module.quiz || []).length > 0;
    try {
      await api({
        action: "in-person-record", recordId: record.id, signatureId: sig.id, trainedOn,
        quizScore: hasQuiz ? scoreNum : undefined, evidence: evidence.trim(),
        handsOnObserved: module.requires_signoff ? handsOn : undefined, notes: notes.trim() || undefined,
      }, `Could not record ${employee.name}'s training`);
      setDoneNames(d => [...d, employee.name]);
      setPicked(p => p.filter(id => id !== employee.id));
      await next(queue, module);
    } catch (e) { await stop(e.message); }
  }

  function buildPdf({ employee, module }) {
    const hasQuiz = (module.quiz || []).length > 0;
    const pdf = new jsPDF();
    let y = 18;
    pdf.setFontSize(15); pdf.setFont(undefined, "bold"); pdf.text("In-Person Training Record", 14, y); y += 10;
    pdf.setFontSize(10); pdf.setFont(undefined, "normal");
    [
      `Employee: ${employee.name}`,
      `Module: ${module.title} (${module.code} v${module.version_label})`,
      `Training date: ${fmtDay(trainedOn)} (in person, led by ${me?.employee_name || "the trainer"})`,
      `Quiz (paper): ${hasQuiz ? `${scoreNum}% (pass mark ${module.pass_mark}%)` : "none for this module"}`,
      `Hands-on demonstration: ${module.requires_signoff ? "observed by the trainer" : "not required"}`,
      `Record on file: ${evidence.trim()}`,
      `Employee e-signature: pending (signed paper record on file)`,
      `Notes: ${notes.trim() || "-"}`,
    ].forEach(l => {
      const lines = pdf.splitTextToSize(l, 180);
      if (y + lines.length * 5 > 280) { pdf.addPage(); y = 18; }
      pdf.text(lines, 14, y); y += 5 * lines.length + 2;
    });
    y += 6;
    if (y > 265) { pdf.addPage(); y = 18; }
    pdf.text(pdf.splitTextToSize("By signing I confirm I trained this employee in person on the date above: they watched the training video, completed the quiz on paper with the score shown, and the signed paper record is on file.", 180), 14, y);
    return pdf;
  }

  const busy = preparing || !!signing || queue.length > 0;
  return (
    <div className="tr-card" style={{ borderColor: "var(--accent-2)" }}>
      <div className="tr-h">Record in-person training</div>
      <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 10 }}>
        For group or classroom training with a paper quiz. You e-sign once per person; each record completes with a certificate. The employee can e-sign later from the pending list below.
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(200px,1fr))", gap: 10, marginBottom: 10 }}>
        <div><label className="tr-lbl">Module</label>
          <select className="tr-inp" value={moduleId} disabled={busy} onChange={e => { setModuleId(e.target.value); setPicked([]); setDoneNames([]); }}>
            <option value="">— choose —</option>
            {active.map(m => <option key={m.id} value={m.id}>{m.title} ({m.code} v{m.version_label})</option>)}
          </select></div>
        <div><label className="tr-lbl">Training date</label>
          <input className="tr-inp" type="date" value={trainedOn} max={localToday()} disabled={busy} onChange={e => setTrainedOn(e.target.value)} /></div>
        {hasQuiz && <div><label className="tr-lbl">Paper quiz score % (pass {module.pass_mark}%)</label>
          <input className="tr-inp" inputMode="numeric" value={score} disabled={busy} onChange={e => setScore(e.target.value)} /></div>}
        <div><label className="tr-lbl">Record on file</label>
          <input className="tr-inp" value={evidence} maxLength={500} disabled={busy} onChange={e => setEvidence(e.target.value)} /></div>
      </div>
      {module && (
        <div style={{ marginBottom: 10 }}>
          <label className="tr-lbl">People trained ({picked.length} ticked)</label>
          {!candidates.length && <div style={{ fontSize: 12, color: "var(--text-3)" }}>Everyone active has already completed this module.</div>}
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
            {candidates.map(e => (
              <label key={e.id} style={{ fontSize: 13, cursor: "pointer" }}>
                <input type="checkbox" disabled={busy} checked={picked.includes(e.id)} onChange={ev => setPicked(p => ev.target.checked ? [...p, e.id] : p.filter(id => id !== e.id))} /> {e.name}
              </label>
            ))}
          </div>
        </div>
      )}
      {module?.requires_signoff && (
        <label style={{ display: "block", fontSize: 13, marginBottom: 10 }}>
          <input type="checkbox" disabled={busy} checked={handsOn} onChange={e => setHandsOn(e.target.checked)} /> I observed each person do the hands-on part correctly
        </label>
      )}
      <input className="tr-inp" style={{ marginBottom: 10 }} placeholder="Notes (optional), e.g. group session, video shown on the office screen" value={notes} maxLength={2000} disabled={busy} onChange={e => setNotes(e.target.value)} />
      {doneNames.length > 0 && <div style={{ fontSize: 12, color: "var(--accent-2)", marginBottom: 8 }}>Recorded: {doneNames.join(", ")}.</div>}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="tr-btn tr-primary" disabled={busy || !module || !picked.length} onClick={start}>{busy ? "Signing…" : `Sign and record${picked.length > 1 ? ` (${picked.length} people)` : ""}`}</button>
        <button className="tr-btn tr-secondary" disabled={busy} onClick={onClose}>Close</button>
      </div>
      {signing && (
        <SignToConfirmModal
          key={signing.record.id}
          title={`Record in-person training: ${signing.employee.name}`}
          description={`Confirms you trained ${signing.employee.name} in person on ${fmtDay(trainedOn)} on "${signing.module.title}"${(signing.module.quiz || []).length ? ` and they scored ${scoreNum}% on the paper quiz` : ""}. This completes the training and issues a certificate.${queue.length ? ` ${queue.length} more to sign after this.` : ""}`}
          documentType="training_signoff"
          documentId={signing.record.id}
          documentLabel={`In-person training: ${signing.employee.name} - ${signing.module.code} v${signing.module.version_label}`}
          facilityId={getCurrentFacility()}
          buildPdf={() => buildPdf(signing)}
          onSigned={signed}
          onCancel={() => stop(null)}
        />
      )}
    </div>
  );
}

// ---- Trainer: records & certificates --------------------------------------------

function RecordsTab({ ctx }) {
  const { data, facilityName, setErr, reload } = ctx;
  const [search, setSearch] = useState("");
  const [showInPerson, setShowInPerson] = useState(false);
  const [esign, setEsign] = useState(null); // in-person record the employee is signing now
  const emp = useMemo(() => new Map(data.employees.map(e => [e.id, e])), [data.employees]);
  const mod = useMemo(() => new Map(data.modules.map(m => [m.id, m])), [data.modules]);
  const docs = useMemo(() => new Map(data.documents.map(d => [d.id, d])), [data.documents]);
  const q = search.trim().toLowerCase();
  const rows = data.records.filter(r => {
    if (!q) return true;
    const e = emp.get(r.employee_id), m = mod.get(r.module_id);
    return [e?.name, m?.title, m?.code, r.certificate_code].some(s => String(s || "").toLowerCase().includes(q));
  }).sort((a, b) => String(emp.get(a.employee_id)?.name).localeCompare(String(emp.get(b.employee_id)?.name)) || String(b.completed_at || "").localeCompare(String(a.completed_at || "")));

  // Trainer-led completions carry the employee's drawn signature onto the certificate.
  async function signatureImage(r) {
    if (!r.attestation_path) return null;
    try {
      const { url } = await api({ action: "attestation-url", recordId: r.id }, "Could not load the signature");
      if (!url) throw new Error("missing");
      const blob = await (await fetch(url)).blob();
      return await new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.onerror = reject; fr.readAsDataURL(blob); });
    } catch {
      // Never export a trainer-led certificate without the employee's signature.
      throw new Error(`couldn't load ${emp.get(r.employee_id)?.name || "the employee"}'s signature. Try again.`);
    }
  }
  async function certPdf(records) {
    const pdf = new jsPDF({ orientation: "landscape", unit: "mm", format: "letter" });
    const images = await Promise.all(records.map(signatureImage));
    records.forEach((r, i) => {
      if (i) pdf.addPage("letter", "landscape");
      const m = mod.get(r.module_id);
      const facts = certificateFacts({ record: r, module: m, employee: emp.get(r.employee_id), document: m?.document_id ? docs.get(m.document_id) : null });
      drawCertificate(pdf, { ...facts, attestationImage: images[i] }, facilityName);
    });
    return pdf;
  }
  async function one(r) {
    try { const m = mod.get(r.module_id); downloadPdf(await certPdf([r]), certificateFileName(emp.get(r.employee_id)?.name, m?.code, r.certificate_code)); }
    catch (e) { setErr("Could not build the certificate: " + e.message); }
  }
  async function allFor(employeeId) {
    const list = data.records.filter(r => r.employee_id === employeeId && r.completed_at);
    if (!list.length) return;
    try { downloadPdf(await certPdf(list), certificateFileName(emp.get(employeeId)?.name, "all-modules", new Date().toISOString().slice(0, 10))); }
    catch (e) { setErr("Could not build the certificates: " + e.message); }
  }

  const completedBy = new Set(data.records.filter(r => r.completed_at).map(r => r.employee_id));
  const pendingEsign = data.records.filter(needsEmployeeEsign)
    .sort((a, b) => String(emp.get(a.employee_id)?.name).localeCompare(String(emp.get(b.employee_id)?.name)));
  return (
    <div>
      <div className="tr-card" style={{ fontSize: 12, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          Completion certificates are PDFs you can upload to an employee's documents in your payroll/HR system (for example Gusto). Use <b>All certificates</b> to get one PDF per employee with a page per completed module.
        </div>
        <button className="tr-btn tr-primary" onClick={() => setShowInPerson(v => !v)}>{showInPerson ? "Close in-person form" : "＋ Record in-person training"}</button>
      </div>
      {showInPerson && <InPersonPanel ctx={ctx} onClose={() => setShowInPerson(false)} />}
      {esign && (
        <AttestPanel ctx={ctx} module={mod.get(esign.module_id)} employee={emp.get(esign.employee_id)} inPersonRecord={esign}
          onSigned={async () => { setEsign(null); await reload(); }} onCancel={() => setEsign(null)} />
      )}
      {pendingEsign.length > 0 && !esign && (
        <div className="tr-card">
          <div className="tr-h">Employee e-signatures pending ({pendingEsign.length})</div>
          <div style={{ fontSize: 12, color: "var(--text-3)", marginBottom: 8 }}>
            Completed in person; the signed paper record is the record until the employee e-signs. When they're here, hand them this device.
          </div>
          {pendingEsign.map(r => {
            const m = mod.get(r.module_id), e = emp.get(r.employee_id);
            return (
              <div key={r.id} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: "6px 0", borderTop: "1px solid var(--border)" }}>
                <div style={{ flex: 1, minWidth: 220, fontSize: 13 }}>
                  <b>{e?.name || "Employee"}</b> · {m ? `${m.code} v${m.version_label}` : "module"} <span style={{ fontSize: 11, color: "var(--text-3)" }}>in person {fmtDay(r.in_person_on)} · {r.in_person_evidence}</span>
                </div>
                <button className="tr-btn tr-secondary" disabled={!m || !e} onClick={() => setEsign(r)}>Employee signs now…</button>
              </div>
            );
          })}
        </div>
      )}
      <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
        <input className="tr-inp" style={{ maxWidth: 320 }} placeholder="Search name, module or certificate code (TRN-…)" value={search} onChange={e => setSearch(e.target.value)} />
        <div style={{ flex: 1 }} />
        {[...completedBy].map(id => <button key={id} className="tr-btn tr-secondary" onClick={() => allFor(id)}>All certificates: {emp.get(id)?.name || "employee"}</button>)}
      </div>
      <div className="tr-card" style={{ padding: 0, overflowX: "auto" }}>
        <table className="tr-tbl">
          <thead><tr><th>Employee</th><th>Module</th><th>Status</th><th>Watched</th><th>Quiz</th><th>Sign-off</th><th>Certificate</th><th /></tr></thead>
          <tbody>
            {!rows.length && <tr><td colSpan={8} style={{ textAlign: "center", color: "var(--text-3)" }}>No training records yet.</td></tr>}
            {rows.map(r => {
              const m = mod.get(r.module_id), st = trainingStatus(r, m);
              return (
                <tr key={r.id}>
                  <td>{emp.get(r.employee_id)?.name || "—"}</td>
                  <td>{m ? `${m.code} v${m.version_label}` : "—"}<div style={{ fontSize: 11 }}>{m?.title}</div></td>
                  <td><span className={"tr-pill " + STATUS_PILL[st]}>{STATUS_LABEL[st]}</span></td>
                  <td>{r.video_completed_at ? fmtDate(r.video_completed_at) : watchPercent(r, m) + "%"}</td>
                  <td>{r.quiz_score != null ? `${r.quiz_score}% (${r.quiz_attempts})` : "—"}</td>
                  <td>
                    {r.signoff_at ? `${r.signoff_name} · ${fmtDate(r.signoff_at)}` : "—"}
                    {r.in_person_on && <div style={{ fontSize: 11 }}>In person {fmtDay(r.in_person_on)}{needsEmployeeEsign(r) ? <span className="tr-pill tr-pill-amber" style={{ marginLeft: 6 }}>employee e-sign pending</span> : " · employee e-signed"}</div>}
                  </td>
                  <td style={{ fontFamily: "monospace" }}>{r.certificate_code || "—"}</td>
                  <td>{r.completed_at && <button className="tr-btn tr-secondary" onClick={() => one(r)}>PDF</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
