/**
 * Inbound webhook for a workflow whose trigger is "Webhook received".
 *   POST /api/hooks/in?k=<workflow hook token>   JSON or form body
 *   GET  /api/hooks/in?k=<token>                  → { ok, workflow } so Zapier/Make "test" calls succeed
 *
 * The payload's email / phone / name fields link or create the CRM contact; every
 * key is available in the workflow as {{hook.<key>}} (nested keys as {{hook.a.b}}).
 * Only active workflows accept; the token is the secret, rotate it from the builder.
 */
import { coreDb, ensureCoreSchema } from "@/lib/core/db";
import { enroll, runEnrollment, flattenPayload } from "@/lib/automations/engine";
import { linkContact } from "@/lib/automations/link";

const pick = (o: Record<string, unknown>, keys: string[]): string => { for (const k of keys) { const v = k.split(".").reduce<unknown>((a, p) => (a && typeof a === "object" ? (a as Record<string, unknown>)[p] : undefined), o); if (v !== undefined && v !== null && String(v).trim()) return String(v).trim(); } return ""; };

async function findWorkflow(token: string) {
  if (!/^[a-f0-9]{32,64}$/i.test(token)) return null;
  return coreDb().prepare("SELECT id, tenant_id, name, active, trigger FROM automation_workflows WHERE hook_token=?").bind(token).first<{ id: string; tenant_id: string; name: string; active: number; trigger: string }>();
}

export async function GET(request: Request) {
  await ensureCoreSchema();
  const wf = await findWorkflow(String(new URL(request.url).searchParams.get("k") || ""));
  if (!wf) return Response.json({ error: "Unknown webhook." }, { status: 404 });
  return Response.json({ ok: true, workflow: wf.name, active: Boolean(wf.active), method: "POST", accepts: "application/json or form fields", contactFields: ["email", "phone", "name (or first_name + last_name)"], mergeFields: "{{hook.<any key you send>}}" });
}

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    const url = new URL(request.url);
    const wf = await findWorkflow(String(url.searchParams.get("k") || ""));
    if (!wf) return Response.json({ error: "Unknown webhook." }, { status: 404 });
    if (!wf.active || wf.trigger !== "WEBHOOK_RECEIVED") return Response.json({ error: "This workflow is switched off." }, { status: 409 });
    const ct = request.headers.get("content-type") || ""; let payload: Record<string, unknown> = {};
    const raw = await request.text();
    if (/json/.test(ct)) { try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { return Response.json({ error: "Body isn't valid JSON." }, { status: 400 }); } }
    else if (/form/.test(ct)) payload = Object.fromEntries(new URLSearchParams(raw));
    else { try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { payload = Object.fromEntries(new URLSearchParams(raw)); } }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = { value: payload };
    for (const [k, v] of url.searchParams) if (k !== "k" && payload[k] === undefined) payload[k] = v;
    const email = pick(payload, ["email", "Email", "contact.email", "customer.email", "data.email", "lead.email"]).toLowerCase();
    const phone = pick(payload, ["phone", "Phone", "phone_number", "mobile", "contact.phone", "customer.phone", "data.phone", "lead.phone"]);
    const first = pick(payload, ["first_name", "firstName", "contact.first_name"]); const last = pick(payload, ["last_name", "lastName", "contact.last_name"]);
    const name = pick(payload, ["name", "full_name", "fullName", "contact.name", "customer.name", "data.name", "lead.name"]) || `${first} ${last}`.trim() || email || phone || "Webhook contact";
    const db = coreDb(); const t = new Date().toISOString();
    let contactId = email || phone ? await linkContact(wf.tenant_id, { name, email: email || null, phone: phone || null, source: "WEBHOOK" }) : "";
    if (!contactId) { contactId = crypto.randomUUID(); await db.prepare("INSERT INTO crm_contacts (id,full_name,email,phone,lifecycle,source,tenant_id,created_at,updated_at) VALUES (?,?,NULL,NULL,'LEAD','WEBHOOK',?,?,?)").bind(contactId, name.slice(0, 160), wf.tenant_id, t, t).run(); }
    const flat = flattenPayload(payload);
    await db.prepare("UPDATE automation_workflows SET hook_last_payload=?, hook_last_at=?, hook_hits=COALESCE(hook_hits,0)+1 WHERE id=?").bind(JSON.stringify(payload).slice(0, 20000), t, wf.id).run();
    const enrollmentId = await enroll(wf.tenant_id, wf.id, { contactId, trigger: "WEBHOOK_RECEIVED", payload, ...Object.fromEntries(Object.entries(flat).map(([k, v]) => [`hook.${k}`, v])), customerName: name, customerEmail: email, customerPhone: phone });
    if (enrollmentId) await runEnrollment(enrollmentId);
    return Response.json({ ok: true, workflow: wf.name, contactId, enrolled: Boolean(enrollmentId), note: enrollmentId ? undefined : "Contact is already in this workflow (re-enrollment rule)." });
  } catch (error) { console.error("hooks.in_failed", error); return Response.json({ error: "Webhook failed." }, { status: 500 }); }
}
