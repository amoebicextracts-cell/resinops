// ============================================================
// Training review link page: /review/<token>
// Shown without signing in. The token is checked by api/training.js on
// every request; it works only for one module and until it expires or a
// trainer revokes it.
// ============================================================

import { useEffect, useState } from "react";
import TrainingPlayer, { TRAINING_CSS } from "./TrainingPlayer.jsx";
import { fmtClock } from "./lib/training";

// The app's theme variables live in App.jsx, which this page doesn't load.
const REVIEW_THEME = `
  :root{--bg:#0d0f0e;--surface:#141714;--surface-2:#1a1e1a;--border:#252925;--border-2:#2e342e;--accent:#4a7c59;--accent-2:#6aab7a;--text:#e8ede9;--text-2:#9ba89c;--text-3:#636e64;--amber:#c8963a;--danger:#c84a4a;}
  body{margin:0;background:var(--bg);}
`;

async function post(body) {
  const res = await fetch("/api/training", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || "Something went wrong. Try again.");
  return data.data;
}

export default function ReviewPage({ token }) {
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    post({ action: "review-open", token }).then(setInfo).catch(e => setErr(e.message));
  }, [token]);

  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)", color: "var(--text)", fontFamily: "Inter, sans-serif" }}>
      <style>{REVIEW_THEME + TRAINING_CSS}</style>
      <div style={{ maxWidth: 960, margin: "0 auto", padding: "24px 16px" }}>
        {err && <div className="tr-card">{err}</div>}
        {!err && !info && <div style={{ color: "var(--text-3, #999)" }}>Loading…</div>}
        {info && (
          <>
            <div style={{ fontSize: 12, color: "var(--text-3, #999)" }}>{info.facilityName} · training review</div>
            <div style={{ fontSize: 22, fontWeight: 700, margin: "4px 0" }}>{info.module.title}</div>
            <div style={{ fontSize: 12, color: "var(--text-3, #999)", marginBottom: 12 }}>
              {info.module.code} v{info.module.versionLabel}{info.module.durationSeconds ? ` · ${fmtClock(info.module.durationSeconds)}` : ""}
              {info.module.status !== "active" ? " · draft, not yet released to staff" : ""} · link expires {new Date(info.expiresAt).toLocaleDateString()}
            </div>
            {info.module.description && <div style={{ fontSize: 13, marginBottom: 12 }}>{info.module.description}</div>}
            <div className="tr-card">
              <TrainingPlayer
                videoUrl={info.videoUrl}
                captionsUrl={info.captionsUrl}
                embedUrl={info.embedUrl}
                externalUrl={info.externalUrl}
                askName
                onSendFeedback={fb => post({ action: "feedback", token, ...fb })}
                feedbackNote="Pause anywhere and leave a comment; it's pinned to that moment so the trainer can find it. Your name is shown with your comment."
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
