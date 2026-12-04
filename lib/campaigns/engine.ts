/**
 * Campaigns: one email or text to everyone who matches an audience, sent in
 * batches from the cron so a 5,000-person blast never blocks a request.
 *
 *   - audience = live filter over crm_contacts (tags, lifecycle, source, rep, search, pipeline stage)
 *   - recipients are frozen when the campaign is scheduled, one row each, so stats are exact
 *   - email gets a per-contact unsubscribe link and the company address in the footer
 *   - text gets "Reply STOP to opt out"; STOP in the Twilio webhook flips sms_opt_out
 *   - opted-out people and people without that channel's address are skipped, and counted as skipped
 */
import { coreDb } from "@/lib/core/db";
import { companySettings } from "@/lib/core/companySettings";
import { appOrigin, render, varsFor } from "@/lib/automations/engine";
import { sendEmail, emailTransportStatus } from "@/lib/core/email";
import { sendSms, smsConfigured } from "@/lib/automations/sms";

export type Audience = { tags?: string[]; lifecycle?: string; source?: string; assignedRep?: string; q?: string; stage?: string; contactIds?: string[] };
export type Campaign = { id: string; tenant_id: string; name: string; channel: "EMAIL" | "SMS"; subject: string | null; body: string; audience_json: string; status: string; scheduled_at: string | null; created_by: string; total: number; sent: number; failed: number; skipped: number; started_at: string | null; finished_at: string | null; created_at: string; updated_at: string };
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
export const BATCH_PER_TICK = 40;

export function parseAudience(raw: unknown): Audience {
  let o: Record<string, unknown> = {};
  if (typeof raw === "string") { try { o = JSON.parse(raw) as Record<string, unknown>; } catch { o = {}; } } else if (raw && typeof raw === "object") o = raw as Record<string, unknown>;
  const s = (v: unknown, n: number) => String(v ?? "").trim().slice(0, n);
  return {
    tags: Array.isArray(o.tags) ? o.tags.map((t) => s(t, 40).toLowerCase()).filter(Boolean).slice(0, 10) : [],
    lifecycle: s(o.lifecycle, 40).toUpperCase(), source: s(o.source, 80), assignedRep: s(o.assignedRep, 160), q: s(o.q, 100), stage: s(o.stage, 60),
    contactIds: Array.isArray(o.contactIds) ? o.contactIds.map((x) => s(x, 80)).filter(Boolean).slice(0, 5000) : [],
  };
}

/** WHERE clause + binds for an audience; channel adds "has an address and hasn't opted out". */
function audienceWhere(tenantId: string, a: Audience, channel?: "EMAIL" | "SMS") {
  const where = ["c.tenant_id=?"]; const binds: unknown[] = [tenantId];
  for (const t of a.tags || []) { where.push("COALESCE(c.tags,'[]') LIKE ?"); binds.push(`%"${t}"%`); }
  if (a.lifecycle) { where.push("upper(c.lifecycle)=?"); binds.push(a.lifecycle); }
  if (a.source) { where.push("c.source=?"); binds.push(a.source); }
  if (a.assignedRep) { where.push("c.assigned_rep=?"); binds.push(a.assignedRep); }
  if (a.q) { where.push("(c.full_name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)"); binds.push(`%${a.q}%`, `%${a.q}%`, `%${a.q}%`); }
  if (a.stage) { where.push("EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.primary_contact_id=c.id AND o.stage=?)"); binds.push(a.stage); }
  if (a.contactIds?.length) { where.push(`c.id IN (${a.contactIds.map(() => "?").join(",")})`); binds.push(...a.contactIds); }
  if (channel === "EMAIL") where.push("c.email IS NOT NULL AND c.email<>'' AND COALESCE(c.email_opt_out,0)=0");
  if (channel === "SMS") where.push("c.phone IS NOT NULL AND c.phone<>'' AND COALESCE(c.sms_opt_out,0)=0");
  return { where: where.join(" AND "), binds };
}

/** How many people match, how many can actually receive on this channel, and a few names. */
export async function previewAudience(tenantId: string, a: Audience, channel: "EMAIL" | "SMS") {
  const db = coreDb();
  const all = audienceWhere(tenantId, a); const ok = audienceWhere(tenantId, a, channel);
  const matched = Number((await db.prepare(`SELECT COUNT(*) n FROM crm_contacts c WHERE ${all.where}`).bind(...all.binds).first<{ n: number }>())?.n || 0);
  const reachable = Number((await db.prepare(`SELECT COUNT(*) n FROM crm_contacts c WHERE ${ok.where}`).bind(...ok.binds).first<{ n: number }>())?.n || 0);
  const sample = (await db.prepare(`SELECT c.full_name FROM crm_contacts c WHERE ${ok.where} ORDER BY c.updated_at DESC LIMIT 5`).bind(...ok.binds).all<{ full_name: string }>()).results.map((r) => r.full_name);
  return { matched, reachable, skipped: matched - reachable, sample };
}

export async function saveCampaign(tenantId: string, by: string, c: { id?: string; name: string; channel: "EMAIL" | "SMS"; subject?: string; body: string; audience: Audience }): Promise<Campaign> {
  const db = coreDb(); const t = now();
  if (c.id) {
    const cur = await db.prepare("SELECT status FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(c.id, tenantId).first<{ status: string }>();
    if (!cur) throw new Error("Campaign not found.");
    if (cur.status !== "DRAFT" && cur.status !== "PAUSED") throw new Error("Only drafts and paused campaigns can be edited.");
    await db.prepare("UPDATE crm_campaigns SET name=?, channel=?, subject=?, body=?, audience_json=?, updated_at=? WHERE id=?").bind(c.name, c.channel, c.subject || null, c.body, JSON.stringify(c.audience), t, c.id).run();
    return (await db.prepare("SELECT * FROM crm_campaigns WHERE id=?").bind(c.id).first<Campaign>())!;
  }
  const id = uid();
  await db.prepare("INSERT INTO crm_campaigns (id, tenant_id, name, channel, subject, body, audience_json, status, created_by, total, sent, failed, skipped, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'DRAFT',?,0,0,0,0,?,?)")
    .bind(id, tenantId, c.name, c.channel, c.subject || null, c.body, JSON.stringify(c.audience), by, t, t).run();
  return (await db.prepare("SELECT * FROM crm_campaigns WHERE id=?").bind(id).first<Campaign>())!;
}

/** Freezes the recipient list and queues the campaign; `at` in the future schedules it, otherwise it starts on the next tick (or now, if you call processCampaign). */
export async function scheduleCampaign(tenantId: string, id: string, at?: string | null): Promise<{ total: number; skipped: number; scheduledAt: string }> {
  const db = coreDb(); const t = now();
  const c = await db.prepare("SELECT * FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(id, tenantId).first<Campaign>();
  if (!c) throw new Error("Campaign not found.");
  if (!["DRAFT", "PAUSED"].includes(c.status)) throw new Error("This campaign is already queued or sent.");
  if (!c.body.trim()) throw new Error("Write the message first.");
  if (c.channel === "EMAIL" && !String(c.subject || "").trim()) throw new Error("Email campaigns need a subject.");
  if (c.channel === "EMAIL" && (await emailTransportStatus(tenantId)).transport === "none") throw new Error("No email sender is connected (Resend key or Connect my Google).");
  if (c.channel === "SMS" && !smsConfigured()) throw new Error("Texting isn't connected on this deployment (Twilio).");
  const a = parseAudience(c.audience_json);
  if (c.status === "DRAFT") {
    const all = audienceWhere(tenantId, a); const ok = audienceWhere(tenantId, a, c.channel);
    const people = (await db.prepare(`SELECT c.id, (CASE WHEN ${ok.where.replace(/c\.tenant_id=\?( AND )?/, "")} THEN 1 ELSE 0 END) AS reachable FROM crm_contacts c WHERE ${all.where}`).bind(...ok.binds.slice(1), ...all.binds).all<{ id: string; reachable: number }>()).results;
    const stmts = people.map((p) => db.prepare("INSERT INTO crm_campaign_recipients (id, campaign_id, tenant_id, contact_id, status, detail, created_at) VALUES (?,?,?,?,?,?,?)").bind(uid(), id, tenantId, p.id, p.reachable ? "PENDING" : "SKIPPED", p.reachable ? null : (c.channel === "EMAIL" ? "no email or unsubscribed" : "no phone or opted out"), t));
    for (let i = 0; i < stmts.length; i += 80) await db.batch(stmts.slice(i, i + 80));
    const skipped = people.filter((p) => !p.reachable).length;
    const scheduledAt = at && new Date(at).getTime() > Date.now() ? new Date(at).toISOString() : t;
    await db.prepare("UPDATE crm_campaigns SET status='SCHEDULED', scheduled_at=?, total=?, skipped=?, updated_at=? WHERE id=?").bind(scheduledAt, people.length, skipped, t, id).run();
    return { total: people.length, skipped, scheduledAt };
  }
  await db.prepare("UPDATE crm_campaigns SET status='SCHEDULED', scheduled_at=COALESCE(scheduled_at, ?), updated_at=? WHERE id=?").bind(t, t, id).run();
  return { total: c.total, skipped: c.skipped, scheduledAt: c.scheduled_at || t };
}

export async function pauseCampaign(tenantId: string, id: string) { await coreDb().prepare("UPDATE crm_campaigns SET status='PAUSED', updated_at=? WHERE id=? AND tenant_id=? AND status IN ('SCHEDULED','SENDING')").bind(now(), id, tenantId).run(); }

async function unsubToken(contactId: string): Promise<string> {
  const db = coreDb();
  const r = await db.prepare("SELECT unsub_token FROM crm_contacts WHERE id=?").bind(contactId).first<{ unsub_token: string | null }>();
  if (r?.unsub_token) return r.unsub_token;
  const tok = uid().replaceAll("-", "");
  await db.prepare("UPDATE crm_contacts SET unsub_token=? WHERE id=?").bind(tok, contactId).run();
  return tok;
}
const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
export function campaignEmailHtml(body: string, st: { logoUrl: string; brandColor: string; senderName: string; phone: string; website: string; address: string }, company: string, unsubscribeUrl: string) {
  const head = st.logoUrl ? `<img src="${esc(st.logoUrl)}" alt="${esc(company)}" style="max-height:34px;vertical-align:middle">` : esc(st.senderName || company);
  const foot = [st.address, st.phone, st.website].filter(Boolean).map(esc).join(" · ");
  const paragraphs = body.split("\n").map((l) => `<p style="margin:0 0 12px">${esc(l)}</p>`).join("");
  return `<!doctype html><html><body style="margin:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111"><div style="max-width:560px;margin:28px auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e5e7"><div style="background:${esc(st.brandColor || "#a91f39")};padding:16px 26px;color:#fff;font-weight:700;font-size:14px;letter-spacing:.04em">${head}</div><div style="padding:26px;font-size:15px;line-height:1.5">${paragraphs}</div><div style="padding:12px 26px;background:#fafafa;color:#8a8a8a;font-size:11px;line-height:1.6">${foot ? foot + "<br>" : ""}You're getting this because you've been in touch with ${esc(company)}. <a href="${esc(unsubscribeUrl)}" style="color:#8a8a8a">Unsubscribe</a></div></div></body></html>`;
}

/** Sends one campaign's next batch. Returns how many went out this call. */
export async function processCampaign(id: string, limit = BATCH_PER_TICK): Promise<{ sent: number; failed: number; done: boolean }> {
  const db = coreDb(); const t = now();
  const c = await db.prepare("SELECT * FROM crm_campaigns WHERE id=?").bind(id).first<Campaign>();
  if (!c || !["SCHEDULED", "SENDING"].includes(c.status)) return { sent: 0, failed: 0, done: true };
  if (c.scheduled_at && new Date(c.scheduled_at).getTime() > Date.now()) return { sent: 0, failed: 0, done: false };
  if (c.status === "SCHEDULED") await db.prepare("UPDATE crm_campaigns SET status='SENDING', started_at=COALESCE(started_at, ?), updated_at=? WHERE id=?").bind(t, t, id).run();
  const st = await companySettings(c.tenant_id);
  const tenant = await db.prepare("SELECT name FROM tenants WHERE id=?").bind(c.tenant_id).first<{ name: string }>();
  const company = st.brandName || tenant?.name || "our team";
  const { results: batch } = await db.prepare("SELECT r.id AS rid, r.contact_id, c.full_name, c.email, c.phone, c.email_opt_out, c.sms_opt_out FROM crm_campaign_recipients r JOIN crm_contacts c ON c.id=r.contact_id WHERE r.campaign_id=? AND r.status='PENDING' ORDER BY r.created_at LIMIT ?").bind(id, limit).all<{ rid: string; contact_id: string; full_name: string; email: string | null; phone: string | null; email_opt_out: number; sms_opt_out: number }>();
  let sent = 0, failed = 0;
  for (const r of batch) {
    let status = "SENT"; let detail: string | null = null;
    try {
      if ((c.channel === "EMAIL" && (!r.email || r.email_opt_out)) || (c.channel === "SMS" && (!r.phone || r.sms_opt_out))) { status = "SKIPPED"; detail = "opted out since scheduling"; }
      else {
        const vars = await varsFor(c.tenant_id, { contactId: r.contact_id });
        const text = render(c.body, vars);
        if (c.channel === "EMAIL") {
          const url = `${appOrigin()}/api/unsubscribe?t=${await unsubToken(r.contact_id)}`;
          const ok = await sendEmail({ to: String(r.email), subject: render(String(c.subject || ""), vars), html: campaignEmailHtml(text, st, company, url), tenantId: c.tenant_id, replyTo: st.replyTo || undefined });
          if (!ok) { status = "FAILED"; detail = "email send failed"; }
        } else {
          const res = await sendSms(String(r.phone), `${text}\nReply STOP to opt out`);
          if (!res.sent) { status = "FAILED"; detail = res.detail.slice(0, 200); }
        }
      }
    } catch (err) { status = "FAILED"; detail = (err instanceof Error ? err.message : "send error").slice(0, 200); }
    if (status === "SENT") sent++; else if (status === "FAILED") failed++;
    await db.prepare("UPDATE crm_campaign_recipients SET status=?, detail=?, sent_at=? WHERE id=?").bind(status, detail, status === "SENT" ? now() : null, r.rid).run();
    if (status === "SENT") await db.prepare("INSERT INTO crm_activities (id,contact_id,activity_type,title,details,status,created_by,tenant_id,created_at,updated_at) VALUES (?,?,?,?,?,'COMPLETED','campaign',?,?,?)").bind(uid(), r.contact_id, c.channel === "EMAIL" ? "EMAIL" : "SMS", `Campaign: ${c.name}`, c.channel === "EMAIL" ? String(c.subject || "") : c.body.slice(0, 300), c.tenant_id, now(), now()).run();
  }
  const left = Number((await db.prepare("SELECT COUNT(*) n FROM crm_campaign_recipients WHERE campaign_id=? AND status='PENDING'").bind(id).first<{ n: number }>())?.n || 0);
  const counts = await db.prepare("SELECT SUM(status='SENT') AS sent, SUM(status='FAILED') AS failed, SUM(status='SKIPPED') AS skipped FROM crm_campaign_recipients WHERE campaign_id=?").bind(id).first<{ sent: number; failed: number; skipped: number }>();
  await db.prepare(`UPDATE crm_campaigns SET sent=?, failed=?, skipped=?, status=CASE WHEN ?=0 THEN 'SENT' ELSE status END, finished_at=CASE WHEN ?=0 THEN ? ELSE finished_at END, updated_at=? WHERE id=?`).bind(Number(counts?.sent || 0), Number(counts?.failed || 0), Number(counts?.skipped || 0), left, left, now(), now(), id).run();
  return { sent, failed, done: left === 0 };
}

/** Cron entry: every due campaign gets one batch. */
export async function processDueCampaigns(): Promise<{ campaigns: number; sent: number }> {
  const db = coreDb();
  const { results } = await db.prepare("SELECT id FROM crm_campaigns WHERE status IN ('SCHEDULED','SENDING') AND (scheduled_at IS NULL OR scheduled_at<=?) ORDER BY scheduled_at LIMIT 25").bind(now()).all<{ id: string }>();
  let sent = 0;
  for (const r of results) { try { sent += (await processCampaign(r.id)).sent; } catch (err) { console.error("campaign.process_failed", r.id, err); } }
  return { campaigns: results.length, sent };
}

/** Sends the campaign to one teammate so they can see it before it goes out. */
export async function sendTest(tenantId: string, id: string, to: { email: string; phone?: string | null }): Promise<{ ok: boolean; detail: string }> {
  const db = coreDb();
  const c = await db.prepare("SELECT * FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(id, tenantId).first<Campaign>();
  if (!c) return { ok: false, detail: "Campaign not found." };
  const sample = await db.prepare("SELECT id FROM crm_contacts WHERE tenant_id=? ORDER BY updated_at DESC LIMIT 1").bind(tenantId).first<{ id: string }>();
  const vars = await varsFor(tenantId, { contactId: sample?.id || "" });
  const st = await companySettings(tenantId); const tenant = await db.prepare("SELECT name FROM tenants WHERE id=?").bind(tenantId).first<{ name: string }>();
  if (c.channel === "EMAIL") {
    const ok = await sendEmail({ to: to.email, subject: `[TEST] ${render(String(c.subject || ""), vars)}`, html: campaignEmailHtml(render(c.body, vars), st, st.brandName || tenant?.name || "our team", `${appOrigin()}/api/unsubscribe?t=test`), tenantId });
    return { ok, detail: ok ? `Test email sent to ${to.email}` : "No email sender connected" };
  }
  if (!to.phone) return { ok: false, detail: "Add your mobile number on your profile to test texts." };
  const r = await sendSms(to.phone, `[TEST] ${render(c.body, vars)}\nReply STOP to opt out`);
  return { ok: r.sent, detail: r.sent ? `Test text sent to ${to.phone}` : r.detail };
}

export async function listCampaigns(tenantId: string) {
  return (await coreDb().prepare("SELECT * FROM crm_campaigns WHERE tenant_id=? ORDER BY created_at DESC LIMIT 100").bind(tenantId).all<Campaign>()).results.map((c) => ({ ...c, audience: parseAudience(c.audience_json) }));
}
export async function campaignDetail(tenantId: string, id: string) {
  const db = coreDb();
  const c = await db.prepare("SELECT * FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(id, tenantId).first<Campaign>();
  if (!c) return null;
  const recipients = (await db.prepare("SELECT r.status, r.detail, r.sent_at, c.full_name, c.email, c.phone FROM crm_campaign_recipients r JOIN crm_contacts c ON c.id=r.contact_id WHERE r.campaign_id=? ORDER BY r.sent_at DESC, c.full_name LIMIT 500").bind(id).all<Record<string, unknown>>()).results;
  return { campaign: { ...c, audience: parseAudience(c.audience_json) }, recipients };
}
