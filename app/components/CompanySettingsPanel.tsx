"use client";
import { useEffect, useState } from "react";

type BH = { days: number[]; start: string; end: string };
type Settings = { timezone: string; businessHours: BH; logoUrl: string; phone: string; website: string; address: string; senderName: string; replyTo: string; brandColor: string; bookingIntro: string; aiMonthlyCap: number; aiAutoAct: boolean; apps: string[]; forwardPhone: string; missedCallText: string; missedCallTextBack: boolean; twilioNumber: string; reviewLink: string; appsAvailable: string[] };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "America/Toronto", "America/Vancouver", "America/Mexico_City", "Europe/London", "Europe/Paris", "Europe/Berlin", "Europe/Madrid", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney"];

/** Company profile: the settings that booking pages, reminders and automations read (timezone, hours, branding, sender). */
export function CompanySettingsPanel({ onFlash }: { onFlash: (m: string) => void }) {
  const [name, setName] = useState("");
  const [s, setS] = useState<Settings | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [platformOwner, setPlatformOwner] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  useEffect(() => { void fetch("/api/tenants/settings").then((r) => (r.ok ? r.json() : null)).then((d) => { if (!d) return; setName(String(d.company?.name || "")); setS(d.settings); setCanEdit(Boolean(d.canEdit)); setPlatformOwner(Boolean(d.platformOwner)); }); }, []);
  if (!s) return null;
  const set = (patch: Partial<Settings>) => { setS({ ...s, ...patch }); setDirty(true); };
  const save = async () => {
    setSaving(true);
    const r = await fetch("/api/tenants/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, settings: s }) });
    const d = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) { onFlash(d.error || "Could not save company settings"); return; }
    setS(d.settings); setDirty(false); onFlash("Company settings saved"); window.dispatchEvent(new Event("cyncro-settings-changed"));
  };
  const local = (() => { try { return new Date().toLocaleTimeString([], { timeZone: s.timezone, hour: "numeric", minute: "2-digit" }); } catch { return ""; } })();
  return (
    <section className="crmPanel coSettings">
      <div className="crmPanelHead"><div><small>COMPANY PROFILE</small><h2>{name || "Your company"}</h2><p>Booking pages, reminders and automations read these. Time now in your zone: {local}.</p></div>{canEdit && <button className="coSave" disabled={saving || !dirty} onClick={() => void save()}>{saving ? "Saving…" : dirty ? "Save changes" : "Saved"}</button>}</div>
      <div className="coGrid">
        <label>Company name<input value={name} disabled={!canEdit} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></label>
        <label>Timezone<select value={s.timezone} disabled={!canEdit} onChange={(e) => set({ timezone: e.target.value })}>{[...new Set([s.timezone, ...ZONES])].map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}</select></label>
        <label>Phone<input value={s.phone} disabled={!canEdit} onChange={(e) => set({ phone: e.target.value })} placeholder="(555) 555-0100" /></label>
        <label>Website<input value={s.website} disabled={!canEdit} onChange={(e) => set({ website: e.target.value })} placeholder="https://" /></label>
        <label className="wide">Address<input value={s.address} disabled={!canEdit} onChange={(e) => set({ address: e.target.value })} placeholder="Street, city, state" /></label>
        <label>Logo URL<input value={s.logoUrl} disabled={!canEdit} onChange={(e) => set({ logoUrl: e.target.value })} placeholder="https://…/logo.png" /></label>
        <label>Brand color<span className="coColor"><input type="color" value={s.brandColor} disabled={!canEdit} onChange={(e) => set({ brandColor: e.target.value })} /><input value={s.brandColor} disabled={!canEdit} onChange={(e) => set({ brandColor: e.target.value })} /></span></label>
        <label>Email sender name<input value={s.senderName} disabled={!canEdit} onChange={(e) => set({ senderName: e.target.value })} placeholder={name || "Your company"} /></label>
        <label>Reply-to email<input value={s.replyTo} disabled={!canEdit} onChange={(e) => set({ replyTo: e.target.value })} placeholder="hello@yourcompany.com" /></label>
        <label>Cyncro AI requests per month<input type="number" min={0} value={s.aiMonthlyCap} disabled={!canEdit} onChange={(e) => set({ aiMonthlyCap: Number(e.target.value) })} /></label>
        <label className="coToggle"><input type="checkbox" checked={Boolean(s.aiAutoAct)} disabled={!canEdit} onChange={(e) => set({ aiAutoAct: e.target.checked })} /><span><b>Let Cyncro act without asking</b><small>Bookings, tasks, notes, tags, new contacts and deals happen immediately when a teammate asks. Edits, deal moves and workflow enrollments still wait for approval. Everything is logged.</small></span></label>
        <div className="wide coApps">
          <small>APPS · what this company sees in Products and the assistant{platformOwner ? " · you're the platform owner, ticking a locked product unlocks it for this company" : ""}</small>
          <div className="coAppGrid">{[["dispatch", "Dispatch", "Field service: jobs, techs, map"], ["automotive", "Automotive", "Dealership deals and finance"], ["dispute", "Dispute", "Credit repair rounds and letters"], ["apex", "Funds", "Lending broker submissions"], ["prime", "Prime", "Missions and agents"], ["messages", "Messages", "Unified inbox"], ["growth", "Growth", "Landing pages, forms, automations dashboards"]].filter(([key]) => platformOwner || (s.appsAvailable || []).includes(key)).map(([key, label, hint]) => { const avail = (s.appsAvailable || []).includes(key); return <label key={key} className={`coApp ${(s.apps || []).includes(key) ? "on" : ""} ${avail ? "" : "locked"}`}><input type="checkbox" checked={(s.apps || []).includes(key)} disabled={!canEdit || (!avail && !platformOwner)} onChange={(e) => set({ apps: e.target.checked ? [...(s.apps || []), key] : (s.apps || []).filter((a) => a !== key), appsAvailable: e.target.checked && platformOwner && !avail ? [...(s.appsAvailable || []), key] : s.appsAvailable })} /><span><b>{label}{!avail ? " · not on your plan yet" : ""}</b><small>{hint}</small></span></label>; })}</div>
          {!platformOwner && <p className="coAppsNote">Your plan includes Cyncro CRM. Dispatch is a paid add-on (Team Access → Billing). Dealership, Credit Repair and Funds are rolling out; ask us when you want one switched on.</p>}
        </div>
        <label>Forward calls to<input value={s.forwardPhone} disabled={!canEdit} onChange={(e) => set({ forwardPhone: e.target.value })} placeholder="+1 555 555 0123 (your cell or front desk)" /></label>
        <label>Review link<input value={s.reviewLink} disabled={!canEdit} onChange={(e) => set({ reviewLink: e.target.value })} placeholder="https://g.page/r/…/review" /></label>
        <label className="wide">Missed-call text<input value={s.missedCallText} disabled={!canEdit} onChange={(e) => set({ missedCallText: e.target.value })} placeholder="Sorry we missed your call! This is {{company.name}}. How can we help?" /></label>
        <label className="coToggle"><input type="checkbox" checked={s.missedCallTextBack !== false} disabled={!canEdit} onChange={(e) => set({ missedCallTextBack: e.target.checked })} /><span><b>Text back after a missed call</b><small>When nobody picks up the forwarded call, the caller gets the text above within seconds and the call lands in Messages. Point your Twilio number's voice webhook at /api/webhooks/twilio/voice.</small></span></label>
        <label className="wide">Booking page intro<input value={s.bookingIntro} disabled={!canEdit} onChange={(e) => set({ bookingIntro: e.target.value })} placeholder="Pick a time and we'll confirm right away." /></label>
        <div className="wide coHours">
          <small>BUSINESS HOURS · automations can hold messages until you're open</small>
          <div className="coDays">{DAYS.map((d, i) => <button key={d} type="button" className={s.businessHours.days.includes(i) ? "on" : ""} disabled={!canEdit} onClick={() => set({ businessHours: { ...s.businessHours, days: s.businessHours.days.includes(i) ? s.businessHours.days.filter((x) => x !== i) : [...s.businessHours.days, i].sort() } })}>{d}</button>)}</div>
          <div className="coRange"><input type="time" value={s.businessHours.start} disabled={!canEdit} onChange={(e) => set({ businessHours: { ...s.businessHours, start: e.target.value } })} /><span>to</span><input type="time" value={s.businessHours.end} disabled={!canEdit} onChange={(e) => set({ businessHours: { ...s.businessHours, end: e.target.value } })} /></div>
        </div>
      </div>
    </section>
  );
}
