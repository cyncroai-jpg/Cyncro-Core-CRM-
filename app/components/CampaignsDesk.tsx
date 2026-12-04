"use client";
import { useCallback, useEffect, useState } from "react";

type Audience = { tags: string[]; lifecycle: string; source: string; assignedRep: string; q: string; stage: string };
type Campaign = { id: string; name: string; channel: "EMAIL" | "SMS"; subject: string | null; body: string; status: string; scheduled_at: string | null; total: number; sent: number; failed: number; skipped: number; created_at: string; finished_at: string | null; audience: Audience };
type Options = { tags: string[]; sources: string[]; reps: string[]; stages: string[] };
const EMPTY: Audience = { tags: [], lifecycle: "", source: "", assignedRep: "", q: "", stage: "" };
const MERGE = ["contact.first_name", "contact.name", "company.name", "company.phone", "booking.link", "review.link", "rep"];
const post = async (body: Record<string, unknown>) => { const r = await fetch("/api/crm/campaigns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const d = (await r.json().catch(() => ({}))) as Record<string, unknown>; return { ok: r.ok, d }; };
const usdDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");

/** Campaigns: one email or text to a live audience, sent in batches, with per-person results. Plus the reputation counter. */
export function CampaignsDesk({ onFlash }: { onFlash: (m: string) => void }) {
  const [list, setList] = useState<Campaign[]>([]);
  const [options, setOptions] = useState<Options>({ tags: [], sources: [], reps: [], stages: [] });
  const [reviews, setReviews] = useState(0);
  const [editing, setEditing] = useState<Partial<Campaign> & { audience: Audience } | null>(null);
  const [preview, setPreview] = useState<{ matched: number; reachable: number; skipped: number; sample: string[] } | null>(null);
  const [detail, setDetail] = useState<{ campaign: Campaign; recipients: Record<string, unknown>[] } | null>(null);
  const [when, setWhen] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => { const r = await fetch("/api/crm/campaigns"); if (!r.ok) return; const d = await r.json(); setList(d.campaigns || []); setOptions(d.options); setReviews(d.reviewRequestsThisMonth || 0); }, []);
  useEffect(() => { void load(); const t = window.setInterval(() => void load(), 20000); return () => window.clearInterval(t); }, [load]);
  useEffect(() => { if (!editing) return; const h = window.setTimeout(() => void post({ action: "preview", channel: editing.channel || "EMAIL", audience: editing.audience }).then(({ d }) => setPreview(d as typeof preview)), 300); return () => window.clearTimeout(h); }, [editing?.audience, editing?.channel]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async (): Promise<string | null> => {
    if (!editing) return null; setBusy("save");
    const { ok, d } = await post({ action: "save", id: editing.id, name: editing.name, channel: editing.channel, subject: editing.subject, body: editing.body, audience: editing.audience }); setBusy("");
    if (!ok) { onFlash(String(d.error || "Could not save")); return null; }
    const c = d.campaign as Campaign; setEditing({ ...editing, id: c.id }); await load(); return c.id;
  };
  const send = async (schedule: boolean) => {
    const id = await save(); if (!id) return;
    const reach = preview?.reachable || 0;
    if (!schedule && !window.confirm(`Send "${editing?.name}" to ${reach} ${editing?.channel === "SMS" ? "phones" : "inboxes"} now?`)) return;
    setBusy("send"); const { ok, d } = await post({ action: "send", id, at: schedule ? new Date(when).toISOString() : undefined }); setBusy("");
    if (!ok) return onFlash(String(d.error || "Could not send"));
    onFlash(schedule ? `Scheduled for ${usdDate(String(d.scheduledAt))} · ${d.total} people` : `Sending to ${d.total} people · first ${(d.firstBatch as { sent: number }).sent} out now`);
    setEditing(null); await load();
  };
  const test = async () => { const id = await save(); if (!id) return; setBusy("test"); const { ok, d } = await post({ action: "test", id }); setBusy(""); onFlash(String(d.detail || d.error || (ok ? "Sent" : "Failed"))); };
  const open = async (id: string) => { const r = await fetch(`/api/crm/campaigns?id=${id}`); if (r.ok) setDetail(await r.json()); };
  const act = async (id: string, action: string) => { const { ok, d } = await post({ action, id }); if (!ok) return onFlash(String(d.error || "Failed")); await load(); if (detail?.campaign.id === id) void open(id); };
  const remove = async (id: string) => { if (!window.confirm("Delete this campaign?")) return; const r = await fetch(`/api/crm/campaigns?id=${id}`, { method: "DELETE" }); if (!r.ok) return onFlash("Could not delete"); setDetail(null); await load(); };
  const insert = (token: string) => { if (!editing) return; setEditing({ ...editing, body: `${editing.body || ""}{{${token}}}` }); };
  const sentMonth = list.filter((c) => c.finished_at && c.finished_at.slice(0, 7) === new Date().toISOString().slice(0, 7)).reduce((a, c) => a + c.sent, 0);
  return (
    <section className="crmPanel cpDesk">
      <div className="crmPanelHead"><div><small>CAMPAIGNS</small><h2>Email and text blasts to the right people</h2><p>Pick an audience from tags, stage, source or rep. Cyncro sends in batches, honours unsubscribes and shows who got it.</p></div><div className="cvPaneActions"><button className="coSave" onClick={() => { setDetail(null); setEditing({ name: "", channel: "EMAIL", subject: "", body: "", audience: { ...EMPTY } }); }}>+ New campaign</button></div></div>
      <div className="cpKpis"><article><small>SENT THIS MONTH</small><b>{sentMonth}</b></article><article><small>CAMPAIGNS</small><b>{list.length}</b></article><article><small>REVIEW REQUESTS · MONTH</small><b>{reviews}</b><span>from the "Ask for a review" step</span></article></div>
      {editing && (
        <div className="cpEditor">
          <div className="cpEditorMain">
            <div className="cpRow"><input value={editing.name || ""} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="Campaign name (internal)" /><div className="cpChannel">{(["EMAIL", "SMS"] as const).map((ch) => <button key={ch} className={editing.channel === ch ? "on" : ""} onClick={() => setEditing({ ...editing, channel: ch })}>{ch === "EMAIL" ? "✉ Email" : "▭ Text"}</button>)}</div></div>
            {editing.channel === "EMAIL" && <input value={editing.subject || ""} onChange={(e) => setEditing({ ...editing, subject: e.target.value })} placeholder="Subject line" />}
            <textarea rows={editing.channel === "SMS" ? 4 : 9} value={editing.body || ""} onChange={(e) => setEditing({ ...editing, body: e.target.value })} placeholder={editing.channel === "SMS" ? "Hi {{contact.first_name}}, …  (Reply STOP is added automatically)" : "Hi {{contact.first_name}},\n\n…"} />
            <div className="cpMerge"><small>INSERT</small>{MERGE.map((m) => <button key={m} type="button" onClick={() => insert(m)}>{`{{${m}}}`}</button>)}{editing.channel === "SMS" && <em>{(editing.body || "").length} chars · {Math.ceil(((editing.body || "").length + 22) / 160)} segment{Math.ceil(((editing.body || "").length + 22) / 160) === 1 ? "" : "s"}</em>}</div>
            <div className="cpActions">
              <button className="cyAiMini" disabled={busy !== ""} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save draft"}</button>
              <button className="cyAiMini" disabled={busy !== ""} onClick={() => void test()}>{busy === "test" ? "Sending…" : "Send me a test"}</button>
              <span className="cpSchedule"><input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /><button className="cyAiMini" disabled={busy !== "" || !when} onClick={() => void send(true)}>Schedule</button></span>
              <button className="coSave" disabled={busy !== "" || !(preview?.reachable)} onClick={() => void send(false)}>{busy === "send" ? "Sending…" : `Send now${preview ? ` · ${preview.reachable}` : ""}`}</button>
              <button className="cyAiMini" onClick={() => setEditing(null)}>Close</button>
            </div>
          </div>
          <aside className="cpAudience">
            <small>AUDIENCE</small>
            <b>{preview ? `${preview.reachable} will get it` : "…"}</b>
            {preview && preview.skipped > 0 && <span>{preview.skipped} match but have no {editing.channel === "SMS" ? "phone or opted out" : "email or unsubscribed"}</span>}
            <label>Tags<div className="cpTags">{options.tags.length ? options.tags.map((t) => <button key={t} type="button" className={editing.audience.tags.includes(t) ? "on" : ""} onClick={() => setEditing({ ...editing, audience: { ...editing.audience, tags: editing.audience.tags.includes(t) ? editing.audience.tags.filter((x) => x !== t) : [...editing.audience.tags, t] } })}>{t}</button>) : <em>no tags yet</em>}</div></label>
            <label>Lifecycle<select value={editing.audience.lifecycle} onChange={(e) => setEditing({ ...editing, audience: { ...editing.audience, lifecycle: e.target.value } })}><option value="">Any</option>{["LEAD", "MQL", "SQL", "OPPORTUNITY", "CUSTOMER", "CHURNED"].map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
            <label>Pipeline stage<select value={editing.audience.stage} onChange={(e) => setEditing({ ...editing, audience: { ...editing.audience, stage: e.target.value } })}><option value="">Any</option>{options.stages.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
            <label>Source<select value={editing.audience.source} onChange={(e) => setEditing({ ...editing, audience: { ...editing.audience, source: e.target.value } })}><option value="">Any</option>{options.sources.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
            <label>Rep<select value={editing.audience.assignedRep} onChange={(e) => setEditing({ ...editing, audience: { ...editing.audience, assignedRep: e.target.value } })}><option value="">Anyone</option>{options.reps.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
            <label>Search<input value={editing.audience.q} onChange={(e) => setEditing({ ...editing, audience: { ...editing.audience, q: e.target.value } })} placeholder="name, email or phone contains…" /></label>
            {preview?.sample.length ? <p>e.g. {preview.sample.join(", ")}</p> : null}
          </aside>
        </div>
      )}
      <div className="cpList">
        {list.map((c) => (
          <article key={c.id} className={`cpCard ${c.status.toLowerCase()}`} onClick={() => void open(c.id)}>
            <header><span className={`cpCh ${c.channel.toLowerCase()}`}>{c.channel === "EMAIL" ? "✉" : "▭"}</span><div><b>{c.name}</b><small>{c.channel === "EMAIL" ? c.subject : c.body.slice(0, 60)}</small></div><em className={`fxPill ${c.status === "SENT" ? "green" : c.status === "SENDING" || c.status === "SCHEDULED" ? "amber" : ""}`}>{c.status}{c.status === "SCHEDULED" && c.scheduled_at ? ` · ${usdDate(c.scheduled_at)}` : ""}</em></header>
            <div className="cpBar" title={`${c.sent} sent · ${c.failed} failed · ${c.skipped} skipped of ${c.total}`}>{c.total > 0 && <><i style={{ width: `${(c.sent / c.total) * 100}%` }} /><i className="fail" style={{ width: `${(c.failed / c.total) * 100}%` }} /></>}</div>
            <footer><span>{c.total ? `${c.sent}/${c.total} sent${c.failed ? ` · ${c.failed} failed` : ""}${c.skipped ? ` · ${c.skipped} skipped` : ""}` : "draft"}</span>
              <span onClick={(e) => e.stopPropagation()}>
                {(c.status === "DRAFT" || c.status === "PAUSED") && <button className="cyAiMini" onClick={() => { setDetail(null); setEditing({ ...c, audience: { ...EMPTY, ...c.audience } }); }}>Edit</button>}
                {(c.status === "SCHEDULED" || c.status === "SENDING") && <button className="cyAiMini" onClick={() => void act(c.id, "pause")}>Pause</button>}
                {c.status === "PAUSED" && <button className="cyAiMini" onClick={() => void act(c.id, "resume")}>Resume</button>}
                {c.status !== "SENDING" && <button className="dangerText" onClick={() => void remove(c.id)}>Delete</button>}
              </span>
            </footer>
          </article>
        ))}
        {!list.length && !editing && <div className="cpEmpty"><b>No campaigns yet.</b><p>Start with a text to every customer you haven't heard from in 90 days, or an email to this month's new leads.</p></div>}
      </div>
      {detail && (
        <div className="cpDetail">
          <div className="crmPanelHead"><div><small>{detail.campaign.channel} · {detail.campaign.status}</small><h2>{detail.campaign.name}</h2><p>{detail.campaign.sent} sent · {detail.campaign.failed} failed · {detail.campaign.skipped} skipped · {detail.campaign.total} total{detail.campaign.finished_at ? ` · finished ${usdDate(detail.campaign.finished_at)}` : ""}</p></div><button className="cyAiMini" onClick={() => setDetail(null)}>Close</button></div>
          <div className="cpBody"><small>MESSAGE</small>{detail.campaign.subject && <b>{detail.campaign.subject}</b>}<p>{detail.campaign.body}</p></div>
          <table className="cpTable"><thead><tr><th>Person</th><th>{detail.campaign.channel === "EMAIL" ? "Email" : "Phone"}</th><th>Status</th><th>When / why</th></tr></thead><tbody>
            {detail.recipients.map((r, i) => <tr key={i}><td>{String(r.full_name)}</td><td>{String(detail.campaign.channel === "EMAIL" ? r.email || "" : r.phone || "")}</td><td><em className={`fxPill ${r.status === "SENT" ? "green" : r.status === "FAILED" ? "red" : r.status === "PENDING" ? "amber" : ""}`}>{String(r.status)}</em></td><td>{r.sent_at ? usdDate(String(r.sent_at)) : String(r.detail || "")}</td></tr>)}
          </tbody></table>
        </div>
      )}
    </section>
  );
}
