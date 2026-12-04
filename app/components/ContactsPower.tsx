"use client";
import { useEffect, useState } from "react";

const post = async (url: string, body: Record<string, unknown>) => { const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const d = (await r.json().catch(() => ({}))) as Record<string, unknown>; return { ok: r.ok, d }; };

/** Bulk bar for the Contacts table: tag, assign, stage, enroll in a workflow, opt in/out. */
export function BulkActionsBar({ ids, onFlash, onDone }: { ids: string[]; onFlash: (m: string) => void; onDone: () => void }) {
  const [mode, setMode] = useState<"" | "tag" | "untag" | "assign" | "lifecycle" | "enroll" | "opt">("");
  const [value, setValue] = useState("");
  const [team, setTeam] = useState<{ email: string; display_name: string }[]>([]);
  const [workflows, setWorkflows] = useState<{ id: string; name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (mode === "assign" && !team.length) void fetch("/api/access").then((r) => (r.ok ? r.json() : null)).then((d) => setTeam((d?.members || []).map((m: { email: string; display_name?: string; name?: string }) => ({ email: m.email, display_name: m.display_name || m.name || m.email })))); if (mode === "enroll" && !workflows.length) void fetch("/api/crm/automations").then((r) => (r.ok ? r.json() : null)).then((d) => setWorkflows((d?.automations || d?.workflows || []).map((w: { id: string; name: string }) => ({ id: w.id, name: w.name })))); }, [mode, team.length, workflows.length]);
  const run = async (action: string, v: string) => { setBusy(true); const { ok, d } = await post("/api/crm/contacts/bulk", { ids, action, value: v }); setBusy(false); if (!ok) return onFlash(String(d.error || "Bulk action failed")); onFlash(`${d.changed} contact${Number(d.changed) === 1 ? "" : "s"} updated`); setMode(""); setValue(""); onDone(); };
  return (
    <span className="bulkBar">
      <b>{ids.length} selected</b>
      {!mode && <>
        <button onClick={() => setMode("tag")}>+ Tag</button><button onClick={() => setMode("untag")}>− Tag</button><button onClick={() => setMode("assign")}>Assign</button><button onClick={() => setMode("lifecycle")}>Stage</button><button onClick={() => setMode("enroll")}>Enroll in workflow</button><button onClick={() => setMode("opt")}>Opt in/out</button>
      </>}
      {(mode === "tag" || mode === "untag") && <><input autoFocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="tag name" onKeyDown={(e) => { if (e.key === "Enter" && value.trim()) void run(mode, value.trim()); }} /><button disabled={busy || !value.trim()} onClick={() => void run(mode, value.trim())}>{mode === "tag" ? "Add tag" : "Remove tag"}</button><button onClick={() => setMode("")}>Cancel</button></>}
      {mode === "assign" && <><select value={value} onChange={(e) => setValue(e.target.value)}><option value="">Pick a teammate…</option>{team.map((m) => <option key={m.email} value={m.email}>{m.display_name}</option>)}</select><button disabled={busy || !value} onClick={() => void run("assign", value)}>Assign</button><button onClick={() => setMode("")}>Cancel</button></>}
      {mode === "lifecycle" && <><select value={value} onChange={(e) => setValue(e.target.value)}><option value="">Pick a stage…</option>{["LEAD", "MQL", "SQL", "OPPORTUNITY", "CUSTOMER", "CHURNED"].map((s) => <option key={s} value={s}>{s}</option>)}</select><button disabled={busy || !value} onClick={() => void run("lifecycle", value)}>Set stage</button><button onClick={() => setMode("")}>Cancel</button></>}
      {mode === "enroll" && <><select value={value} onChange={(e) => setValue(e.target.value)}><option value="">Pick a workflow…</option>{workflows.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select><button disabled={busy || !value} onClick={() => void run("enroll", value)}>Enroll</button><button onClick={() => setMode("")}>Cancel</button></>}
      {mode === "opt" && <><button disabled={busy} onClick={() => void run("optout_email", "")}>Unsubscribe email</button><button disabled={busy} onClick={() => void run("optout_sms", "")}>Opt out of texts</button><button disabled={busy} onClick={() => void run("optin", "")}>Opt back in</button><button onClick={() => setMode("")}>Cancel</button></>}
    </span>
  );
}

type Def = { id: string; key: string; label: string; type: string; options: string[] };
/** Custom fields on a contact page: shows every field the company defined, edits inline, and lets managers add fields. */
export function CustomFieldsEditor({ contactId, onFlash }: { contactId: string; onFlash: (m: string) => void }) {
  const [defs, setDefs] = useState<Def[]>([]);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [adding, setAdding] = useState(false);
  const [nf, setNf] = useState({ label: "", type: "text", options: "" });
  const [optOut, setOptOut] = useState({ email: false, sms: false });
  const load = async () => {
    const [f, c] = await Promise.all([fetch("/api/crm/fields").then((r) => (r.ok ? r.json() : null)), fetch(`/api/crm/contacts?id=${contactId}`).then((r) => (r.ok ? r.json() : null))]);
    if (f) setDefs(f.fields || []);
    const row = c?.contact || (c?.contacts || []).find((x: { id: string }) => x.id === contactId);
    if (row) { try { setValues(JSON.parse(row.custom_json || "{}")); } catch { setValues({}); } setOptOut({ email: Boolean(row.email_opt_out), sms: Boolean(row.sms_opt_out) }); }
  };
  useEffect(() => { void load(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contactId]);
  const save = async (key: string, v: unknown) => { const r = await fetch("/api/crm/contacts", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: contactId, updates: { custom: { [key]: v } } }) }); if (!r.ok) onFlash("Could not save the field"); };
  const saveOpt = async (patch: { emailOptOut?: boolean; smsOptOut?: boolean }) => { const r = await fetch("/api/crm/contacts", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: contactId, updates: patch }) }); if (!r.ok) return onFlash("Could not save"); setOptOut({ email: patch.emailOptOut ?? optOut.email, sms: patch.smsOptOut ?? optOut.sms }); };
  const addField = async () => { const { ok, d } = await post("/api/crm/fields", { label: nf.label, type: nf.type, options: nf.options.split(",").map((x) => x.trim()).filter(Boolean) }); if (!ok) return onFlash(String(d.error || "Could not add the field")); setNf({ label: "", type: "text", options: "" }); setAdding(false); await load(); onFlash("Field added for every contact"); };
  return (
    <div className="cfBlock">
      <div className="cfHead"><small>DETAILS</small><div><label className="cfOpt"><input type="checkbox" checked={!optOut.email} onChange={(e) => void saveOpt({ emailOptOut: !e.target.checked })} /> email ok</label><label className="cfOpt"><input type="checkbox" checked={!optOut.sms} onChange={(e) => void saveOpt({ smsOptOut: !e.target.checked })} /> texts ok</label><button className="cyAiMini" onClick={() => setAdding(!adding)}>{adding ? "Close" : "+ Field"}</button></div></div>
      {adding && <div className="cfAdd"><input value={nf.label} onChange={(e) => setNf({ ...nf, label: e.target.value })} placeholder="Field name (e.g. Vehicle, Policy #, Birthday)" /><select value={nf.type} onChange={(e) => setNf({ ...nf, type: e.target.value })}>{["text", "number", "date", "select", "checkbox", "url"].map((t) => <option key={t} value={t}>{t}</option>)}</select>{nf.type === "select" && <input value={nf.options} onChange={(e) => setNf({ ...nf, options: e.target.value })} placeholder="Options, comma separated" />}<button className="coSave" disabled={!nf.label.trim()} onClick={() => void addField()}>Add</button></div>}
      {!defs.length && !adding && <p className="cfEmpty">No custom fields yet. Add one and it appears on every contact, in imports and as {"{{custom.name}}"} in automations.</p>}
      <div className="cfGrid">
        {defs.map((d) => {
          const v = values[d.key];
          const set = (nv: unknown) => { setValues({ ...values, [d.key]: nv }); void save(d.key, nv); };
          return (
            <label key={d.id} className="cfField"><small>{d.label}</small>
              {d.type === "select" ? <select value={String(v ?? "")} onChange={(e) => set(e.target.value)}><option value="">—</option>{d.options.map((o) => <option key={o} value={o}>{o}</option>)}</select>
                : d.type === "checkbox" ? <input type="checkbox" checked={Boolean(v)} onChange={(e) => set(e.target.checked)} />
                : <input type={d.type === "number" ? "number" : d.type === "date" ? "date" : d.type === "url" ? "url" : "text"} defaultValue={String(v ?? "")} onBlur={(e) => { if (e.target.value !== String(v ?? "")) set(d.type === "number" ? (e.target.value === "" ? "" : Number(e.target.value)) : e.target.value); }} />}
            </label>
          );
        })}
      </div>
    </div>
  );
}
