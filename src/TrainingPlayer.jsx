// ============================================================
// Training video player with feedback pinned to a moment in the video.
// Shared by the Training module (staff) and ReviewPage (review links).
// ============================================================

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { fmtClock } from "./lib/training";

const TrainingPlayer = forwardRef(function TrainingPlayer(
  { videoUrl, captionsUrl, embedUrl, externalUrl, startAt = 0, onTime, onEnded, onSeeking, onSendFeedback, askName = false, feedbackNote },
  ref,
) {
  const videoRef = useRef(null);
  // A YouTube video plays in YouTube's own frame, which the page can't read.
  // Watch time is the time this page stays open (from where the learner left
  // off); the server caps it at real elapsed time, and the hands-on sign-off
  // is the check that they actually watched.
  const onTimeRef = useRef(onTime);
  onTimeRef.current = onTime;
  const openedAt = useRef({ base: 0, ms: 0 });
  const youtubeSeconds = () => openedAt.current.base + Math.floor((Date.now() - openedAt.current.ms) / 1000);
  useEffect(() => {
    if (!embedUrl) return undefined;
    openedAt.current = { base: Math.max(0, Math.floor(startAt || 0)), ms: Date.now() };
    const timer = setInterval(() => onTimeRef.current?.(youtubeSeconds(), null), 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedUrl]);
  const [form, setForm] = useState(null); // { at, rating, comment, name }
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState("");

  useImperativeHandle(ref, () => ({
    get video() { return videoRef.current; },
  }));

  function openForm(rating = null) {
    const v = videoRef.current;
    if (v && !v.paused) v.pause();
    setMsg("");
    const at = embedUrl ? (onTime ? youtubeSeconds() : 0) : v ? Math.floor(v.currentTime) : 0;
    setForm(f => ({ at, rating, comment: "", name: f?.name || "" }));
  }

  async function send() {
    if (!form.rating && !form.comment.trim()) { setMsg("Add a comment or pick clear / confusing."); return; }
    if (askName && !form.name.trim()) { setMsg("Enter your name."); return; }
    setSending(true); setMsg("");
    try {
      await onSendFeedback({ atSeconds: form.at, rating: form.rating, comment: form.comment.trim() || null, authorName: form.name.trim() });
      setForm(f => ({ ...f, comment: "", rating: null }));
      setMsg("Thanks, your feedback was sent.");
      setForm(null);
    } catch (e) { setMsg(e.message); } finally { setSending(false); }
  }

  if (!videoUrl && !embedUrl) return <div style={{ padding: 24, textAlign: "center", color: "var(--text-3)" }}>No video for this module yet.</div>;

  return (
    <div>
      {embedUrl ? (
        <>
          <div style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 8, overflow: "hidden" }}>
            <iframe
              src={embedUrl}
              title="Training video (YouTube)"
              allow="encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin"
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }}
            />
          </div>
          <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>
            YouTube video{onTime ? ". Keep this page open while you watch: your watch time is the time this page is open" : ""}.
            {externalUrl && <> Won't play here? <a href={externalUrl} target="_blank" rel="noopener noreferrer">Open it on YouTube</a>{onTime ? " and leave this page open" : ""}.</>}
          </div>
        </>
      ) : (
      <video
        ref={videoRef}
        src={videoUrl}
        controls
        controlsList="nodownload"
        preload="metadata"
        playsInline
        crossOrigin="anonymous"
        style={{ width: "100%", maxHeight: "62vh", background: "#000", borderRadius: 8 }}
        onTimeUpdate={e => onTime?.(e.currentTarget.currentTime, e.currentTarget)}
        onEnded={e => onEnded?.(e.currentTarget)}
        onSeeking={e => onSeeking?.(e.currentTarget)}
      >
        {captionsUrl && <track kind="captions" src={captionsUrl} srcLang="en" label="English" default />}
      </video>
      )}

      {onSendFeedback && (
        <div style={{ marginTop: 10 }}>
          {!form && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ fontSize: 12, color: "var(--text-3)" }}>Something unclear or wrong? Pause and tell us:</span>
              <button className="tr-btn tr-secondary" onClick={() => openForm(null)}>💬 Comment at this moment</button>
              <button className="tr-btn tr-secondary" onClick={() => openForm("confusing")}>😕 Confusing here</button>
              <button className="tr-btn tr-secondary" onClick={() => openForm("clear")}>👍 Clear</button>
            </div>
          )}
          {form && (
            <div className="tr-box">
              <div style={{ fontSize: 12, marginBottom: 6 }}>
                Feedback at <b>{fmtClock(form.at)}</b>
                <span style={{ marginLeft: 10 }}>
                  <label style={{ marginRight: 10 }}><input type="radio" checked={form.rating === "clear"} onChange={() => setForm(f => ({ ...f, rating: "clear" }))} /> Clear</label>
                  <label style={{ marginRight: 10 }}><input type="radio" checked={form.rating === "confusing"} onChange={() => setForm(f => ({ ...f, rating: "confusing" }))} /> Confusing</label>
                  <label><input type="radio" checked={!form.rating} onChange={() => setForm(f => ({ ...f, rating: null }))} /> Just a comment</label>
                </span>
              </div>
              {askName && <input className="tr-inp" style={{ marginBottom: 6 }} placeholder="Your name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} maxLength={100} />}
              <textarea className="tr-inp" rows={3} placeholder="What's unclear, wrong, or missing? (e.g. 'Our press has a different lever', 'Say the setpoint out loud')" value={form.comment} onChange={e => setForm(f => ({ ...f, comment: e.target.value }))} maxLength={4000} />
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button className="tr-btn tr-primary" disabled={sending} onClick={send}>{sending ? "Sending…" : "Send feedback"}</button>
                <button className="tr-btn tr-secondary" disabled={sending} onClick={() => { setForm(null); setMsg(""); }}>Cancel</button>
              </div>
            </div>
          )}
          {msg && <div style={{ fontSize: 12, marginTop: 6, color: msg.startsWith("Thanks") ? "var(--accent-2)" : "var(--danger)" }}>{msg}</div>}
          {feedbackNote && <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>{feedbackNote}</div>}
        </div>
      )}
    </div>
  );
});

export default TrainingPlayer;

export const TRAINING_CSS = `
  .tr-wrap{padding:24px;flex:1;overflow-y:auto;}
  .tr-tabs{display:flex;gap:2px;background:var(--surface-2);border-radius:8px;padding:3px;margin-bottom:18px;flex-wrap:wrap;}
  .tr-tab{flex:1;min-width:110px;padding:7px 6px;border:none;border-radius:6px;cursor:pointer;font-family:'Inter',sans-serif;font-size:12px;font-weight:500;color:var(--text-2);background:none;}
  .tr-tab.active{background:var(--surface);color:var(--text);box-shadow:0 1px 3px rgba(0,0,0,0.15);}
  .tr-card{background:var(--surface);border:1px solid var(--border-2);border-radius:10px;padding:16px;margin-bottom:14px;}
  .tr-inp{width:100%;background:var(--surface-2);border:1px solid var(--border-2);border-radius:8px;color:var(--text);font-family:'Inter',sans-serif;font-size:13px;padding:7px 10px;box-sizing:border-box;}
  .tr-inp:focus{outline:none;border-color:var(--accent);}
  .tr-lbl{font-size:11px;color:var(--text-2);display:block;margin-bottom:3px;}
  .tr-btn{border:none;border-radius:8px;cursor:pointer;font-family:'Inter',sans-serif;font-weight:600;font-size:12px;padding:7px 14px;}
  .tr-btn:disabled{opacity:0.5;cursor:default;}
  .tr-primary{background:var(--accent);color:#fff;}
  .tr-secondary{background:var(--surface-2);border:1px solid var(--border-2);color:var(--text-2);}
  .tr-danger{background:rgba(200,74,74,0.1);color:var(--danger);border:1px solid rgba(200,74,74,0.3);}
  .tr-box{background:var(--surface-2);border-radius:8px;padding:10px 12px;margin:8px 0;}
  .tr-tbl{width:100%;border-collapse:collapse;font-size:12px;}
  .tr-tbl th{text-align:left;padding:6px 8px;font-size:10px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:var(--text-3);border-bottom:1px solid var(--border);background:var(--surface-2);}
  .tr-tbl td{padding:6px 8px;border-bottom:1px solid var(--border);color:var(--text-2);vertical-align:top;}
  .tr-pill{font-size:10px;font-weight:600;padding:2px 8px;border-radius:10px;white-space:nowrap;display:inline-block;}
  .tr-pill-grey{background:rgba(100,100,100,0.15);color:var(--text-3);}
  .tr-pill-amber{background:rgba(200,150,58,0.15);color:var(--amber);}
  .tr-pill-blue{background:rgba(70,120,200,0.15);color:#6a9be0;}
  .tr-pill-green{background:rgba(74,124,89,0.2);color:var(--accent-2);}
  .tr-pill-red{background:rgba(200,74,74,0.15);color:var(--danger);}
  .tr-bar{height:6px;background:var(--surface-2);border-radius:3px;overflow:hidden;}
  .tr-bar>div{height:100%;background:var(--accent);}
  .tr-h{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--text-3);font-weight:600;margin:4px 0 8px;}
`;
