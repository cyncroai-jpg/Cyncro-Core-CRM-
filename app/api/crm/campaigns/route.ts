/**
 * Campaigns (email + text broadcasts).
 *   GET  ?view=list | ?id=… | ?view=audience&channel=&…filters   (audience preview)
 *   POST {action:"save", id?, name, channel, subject, body, audience}
 *   POST {action:"preview", channel, audience}
 *   POST {action:"send", id, at?}      queue now (first batch goes immediately) or at a time
 *   POST {action:"pause"|"resume"|"test"|"process", id}
 *   DELETE ?id=   (drafts only)
 */
import { cleanText, coreDb, ensureCoreSchema } from "@/lib/core/db";
import { requireTenant, requireTenantAction } from "@/lib/core/tenantAuth";
import { campaignDetail, listCampaigns, parseAudience, pauseCampaign, previewAudience, processCampaign, saveCampaign, scheduleCampaign, sendTest } from "@/lib/campaigns/engine";

export async function GET(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenant(request); if (t instanceof Response) return t;
    const url = new URL(request.url); const id = cleanText(url.searchParams.get("id"), 80);
    if (id) { const d = await campaignDetail(t.tenantId, id); return d ? Response.json(d) : Response.json({ error: "Campaign not found." }, { status: 404 }); }
    const db = coreDb();
    const [tags, sources, reps, stages] = await Promise.all([
      db.prepare("SELECT tags FROM crm_contacts WHERE tenant_id=? AND tags IS NOT NULL AND tags<>'[]' LIMIT 2000").bind(t.tenantId).all<{ tags: string }>(),
      db.prepare("SELECT DISTINCT source FROM crm_contacts WHERE tenant_id=? ORDER BY source LIMIT 50").bind(t.tenantId).all<{ source: string }>(),
      db.prepare("SELECT DISTINCT assigned_rep FROM crm_contacts WHERE tenant_id=? AND assigned_rep IS NOT NULL ORDER BY assigned_rep LIMIT 50").bind(t.tenantId).all<{ assigned_rep: string }>(),
      db.prepare("SELECT DISTINCT s.name FROM crm_pipeline_stages s WHERE s.tenant_id=? ORDER BY s.position LIMIT 40").bind(t.tenantId).all<{ name: string }>(),
    ]);
    const tagSet = new Set<string>(); for (const r of tags.results) { try { for (const x of JSON.parse(r.tags) as string[]) tagSet.add(x); } catch { /* ignore */ } }
    const month = new Date().toISOString().slice(0, 7);
    const reviews = await db.prepare("SELECT COUNT(*) n FROM crm_activities WHERE tenant_id=? AND activity_type='REVIEW_REQUEST' AND substr(created_at,1,7)=?").bind(t.tenantId, month).first<{ n: number }>();
    return Response.json({ campaigns: await listCampaigns(t.tenantId), options: { tags: [...tagSet].sort(), sources: sources.results.map((r) => r.source), reps: reps.results.map((r) => r.assigned_rep), stages: stages.results.map((r) => r.name) }, reviewRequestsThisMonth: Number(reviews?.n || 0) });
  } catch (error) { console.error("campaigns.get_failed", error); return Response.json({ error: "Unable to load campaigns." }, { status: 500 }); }
}

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenantAction(request, "edit"); if (t instanceof Response) return t;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const action = cleanText(body.action, 20); const id = cleanText(body.id, 80);
    const channel = cleanText(body.channel, 10) === "SMS" ? "SMS" : "EMAIL";
    if (action === "preview") return Response.json(await previewAudience(t.tenantId, parseAudience(body.audience), channel));
    if (action === "save") {
      const name = cleanText(body.name, 120); if (!name) return Response.json({ error: "Give the campaign a name." }, { status: 400 });
      const c = await saveCampaign(t.tenantId, t.email, { id: id || undefined, name, channel, subject: cleanText(body.subject, 200), body: String(body.body || "").trim().slice(0, 6000), audience: parseAudience(body.audience) });
      return Response.json({ campaign: c }, { status: id ? 200 : 201 });
    }
    if (!id) return Response.json({ error: "Campaign id is required." }, { status: 400 });
    if (action === "send" || action === "resume") {
      const r = await scheduleCampaign(t.tenantId, id, cleanText(body.at, 40) || null);
      const immediate = new Date(r.scheduledAt).getTime() <= Date.now() ? await processCampaign(id) : { sent: 0, failed: 0, done: false };
      return Response.json({ ...r, firstBatch: immediate });
    }
    if (action === "pause") { await pauseCampaign(t.tenantId, id); return Response.json({ ok: true }); }
    if (action === "test") {
      const me = await coreDb().prepare("SELECT phone FROM auth_users WHERE lower(email)=lower(?)").bind(t.email).first<{ phone: string | null }>();
      const r = await sendTest(t.tenantId, id, { email: t.email, phone: me?.phone || null }); return Response.json(r, { status: r.ok ? 200 : 400 });
    }
    if (action === "process") {
      if (t.role !== "OWNER" && t.role !== "ADMIN") return Response.json({ error: "Owners and admins only." }, { status: 403 });
      const own = await coreDb().prepare("SELECT id FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(id, t.tenantId).first(); if (!own) return Response.json({ error: "Campaign not found." }, { status: 404 });
      return Response.json(await processCampaign(id));
    }
    return Response.json({ error: "Unknown action." }, { status: 400 });
  } catch (error) { console.error("campaigns.post_failed", error); return Response.json({ error: error instanceof Error ? error.message : "Unable to update the campaign." }, { status: 400 }); }
}

export async function DELETE(request: Request) {
  try {
    await ensureCoreSchema();
    const t = await requireTenantAction(request, "delete"); if (t instanceof Response) return t;
    const id = cleanText(new URL(request.url).searchParams.get("id"), 80);
    const db = coreDb();
    const c = await db.prepare("SELECT status FROM crm_campaigns WHERE id=? AND tenant_id=?").bind(id, t.tenantId).first<{ status: string }>();
    if (!c) return Response.json({ error: "Campaign not found." }, { status: 404 });
    if (c.status === "SENDING") return Response.json({ error: "Pause it first." }, { status: 400 });
    await db.batch([db.prepare("DELETE FROM crm_campaign_recipients WHERE campaign_id=?").bind(id), db.prepare("DELETE FROM crm_campaigns WHERE id=?").bind(id)]);
    return Response.json({ deleted: true });
  } catch (error) { console.error("campaigns.delete_failed", error); return Response.json({ error: "Unable to delete." }, { status: 500 }); }
}
