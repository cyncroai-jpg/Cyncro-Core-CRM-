/**
 * Bulk actions on selected contacts.
 *   POST {ids:[...], action:"tag"|"untag"|"assign"|"lifecycle"|"enroll"|"optout_email"|"optout_sms"|"optin"|"delete", value?}
 */
import { cleanText, coreDb, ensureCoreSchema } from "@/lib/core/db";
import { requireTenantAction } from "@/lib/core/tenantAuth";
import { enroll, runEnrollment } from "@/lib/automations/engine";

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    const body = (await request.json().catch(() => ({}))) as { ids?: unknown; action?: unknown; value?: unknown };
    const action = cleanText(body.action, 20);
    const t = await requireTenantAction(request, action === "delete" ? "delete" : "edit"); if (t instanceof Response) return t;
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map((x) => cleanText(x, 80)).filter(Boolean))].slice(0, 2000) : [];
    if (!ids.length) return Response.json({ error: "Select at least one contact." }, { status: 400 });
    const db = coreDb(); const now = new Date().toISOString(); const value = cleanText(body.value, 160);
    const owned = (await db.prepare(`SELECT id, tags FROM crm_contacts WHERE tenant_id=? AND id IN (${ids.map(() => "?").join(",")})`).bind(t.tenantId, ...ids).all<{ id: string; tags: string | null }>()).results;
    if (!owned.length) return Response.json({ error: "None of those contacts are in this company." }, { status: 404 });
    let changed = 0;
    if (action === "tag" || action === "untag") {
      const tag = value.toLowerCase(); if (!tag) return Response.json({ error: "Which tag?" }, { status: 400 });
      const stmts = owned.map((c) => { let tags: string[] = []; try { tags = JSON.parse(c.tags || "[]"); } catch { tags = []; } const set = new Set(tags); if (action === "tag") set.add(tag); else set.delete(tag); return db.prepare("UPDATE crm_contacts SET tags=?, updated_at=? WHERE id=?").bind(JSON.stringify([...set]), now, c.id); });
      for (let i = 0; i < stmts.length; i += 80) await db.batch(stmts.slice(i, i + 80)); changed = owned.length;
    } else if (action === "assign") {
      if (!value) return Response.json({ error: "Who should get them?" }, { status: 400 });
      changed = (await db.prepare(`UPDATE crm_contacts SET assigned_rep=?, updated_at=? WHERE tenant_id=? AND id IN (${owned.map(() => "?").join(",")})`).bind(value, now, t.tenantId, ...owned.map((c) => c.id)).run()).meta?.changes ?? owned.length;
      await db.prepare(`UPDATE crm_opportunities SET assigned_rep=?, updated_at=? WHERE tenant_id=? AND primary_contact_id IN (${owned.map(() => "?").join(",")})`).bind(value, now, t.tenantId, ...owned.map((c) => c.id)).run();
    } else if (action === "lifecycle") {
      const stage = value.toUpperCase(); if (!stage) return Response.json({ error: "Which stage?" }, { status: 400 });
      changed = (await db.prepare(`UPDATE crm_contacts SET lifecycle=?, updated_at=? WHERE tenant_id=? AND id IN (${owned.map(() => "?").join(",")})`).bind(stage, now, t.tenantId, ...owned.map((c) => c.id)).run()).meta?.changes ?? owned.length;
    } else if (action === "enroll") {
      const wf = await db.prepare("SELECT id, name FROM automation_workflows WHERE id=? AND tenant_id=?").bind(value, t.tenantId).first<{ id: string; name: string }>();
      if (!wf) return Response.json({ error: "Pick a workflow." }, { status: 400 });
      for (const c of owned) { const eid = await enroll(t.tenantId, wf.id, { contactId: c.id, trigger: "MANUAL", by: t.email }); if (eid) { changed++; await runEnrollment(eid).catch((e) => console.error("bulk.enroll_run_failed", e)); } }
    } else if (action === "optout_email" || action === "optout_sms" || action === "optin") {
      const set = action === "optout_email" ? "email_opt_out=1" : action === "optout_sms" ? "sms_opt_out=1" : "email_opt_out=0, sms_opt_out=0";
      changed = (await db.prepare(`UPDATE crm_contacts SET ${set}, updated_at=? WHERE tenant_id=? AND id IN (${owned.map(() => "?").join(",")})`).bind(now, t.tenantId, ...owned.map((c) => c.id)).run()).meta?.changes ?? owned.length;
    } else if (action === "delete") {
      const list = owned.map((c) => c.id); const q = list.map(() => "?").join(",");
      await db.batch([db.prepare(`DELETE FROM crm_activities WHERE contact_id IN (${q})`).bind(...list), db.prepare(`UPDATE calendar_bookings SET contact_id=NULL WHERE contact_id IN (${q})`).bind(...list), db.prepare(`UPDATE crm_opportunities SET primary_contact_id=NULL WHERE primary_contact_id IN (${q})`).bind(...list), db.prepare(`DELETE FROM crm_contacts WHERE tenant_id=? AND id IN (${q})`).bind(t.tenantId, ...list)]);
      changed = list.length;
    } else return Response.json({ error: "Unknown action." }, { status: 400 });
    return Response.json({ ok: true, changed, action });
  } catch (error) { console.error("contacts.bulk_failed", error); return Response.json({ error: "Bulk action failed." }, { status: 500 }); }
}
