/**
 * Twilio Voice webhook: missed-call text-back and call logging.
 * Point your number's "A call comes in" URL at POST /api/webhooks/twilio/voice.
 *
 *   step=inbound (default): rings the company's forwarding number for 25s. No forwarding number → short greeting, hang up, text back.
 *   step=status : Twilio reports how the <Dial> ended. Anything but "completed" counts as missed → text the caller,
 *                 log the call on the matching contact, fire the MISSED_CALL automation trigger, and put the text in the inbox.
 */
import { env } from "cloudflare:workers";
import { coreDb, ensureCoreSchema, normalizePhone } from "@/lib/core/db";
import { companySettings } from "@/lib/core/companySettings";
import { emitAutomationEvent, render, varsFor } from "@/lib/automations/engine";
import { sendSms } from "@/lib/automations/sms";

const xml = (inner: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, { headers: { "Content-Type": "text/xml" } });
const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

async function validSignature(request: Request, params: URLSearchParams): Promise<boolean> {
  const token = String((env as unknown as Record<string, string | undefined>).TWILIO_AUTH_TOKEN || "");
  if (!token) return true;
  const sig = request.headers.get("x-twilio-signature") || ""; if (!sig) return false;
  const url = new URL(request.url); url.protocol = "https:";
  const base = url.origin + url.pathname + url.search + [...params.keys()].sort().map((k) => k + (params.get(k) || "")).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(base));
  return btoa(String.fromCharCode(...new Uint8Array(mac))) === sig;
}

/** The company a call belongs to: the one whose number was dialled, else the one the platform owner belongs to. */
async function tenantForCall(to: string): Promise<{ tenantId: string; settings: Awaited<ReturnType<typeof companySettings>> } | null> {
  const db = coreDb();
  const digits = (to || "").replace(/\D/g, "").slice(-10);
  const { results } = await db.prepare("SELECT id, settings_json FROM tenants WHERE active=1 AND settings_json LIKE '%forwardPhone%' ORDER BY created_at DESC LIMIT 200").all<{ id: string; settings_json: string }>();
  for (const r of results) { const s = await companySettings(r.id); if (s.twilioNumber && s.twilioNumber.replace(/\D/g, "").slice(-10) === digits) return { tenantId: r.id, settings: s }; }
  if (results.length === 1) return { tenantId: results[0].id, settings: await companySettings(results[0].id) };
  return null;
}

export async function POST(request: Request) {
  try {
    await ensureCoreSchema();
    const params = new URLSearchParams(await request.text());
    if (!(await validSignature(request, params))) return new Response("invalid signature", { status: 403 });
    const url = new URL(request.url); const step = url.searchParams.get("step") || "inbound";
    const from = String(params.get("From") || ""); const to = String(params.get("To") || "");
    const found = await tenantForCall(to);
    if (step === "inbound") {
      if (!found?.settings.forwardPhone) return xml(`<Say voice="alice">Thanks for calling. We can't take the call right now, but we're texting you back in a moment.</Say><Redirect method="POST">${esc(`${url.pathname}?step=status&amp;forced=1`)}</Redirect>`);
      return xml(`<Dial timeout="25" action="${esc(`${url.pathname}?step=status`)}" method="POST">${esc(found.settings.forwardPhone)}</Dial>`);
    }
    if (step === "status") {
      const outcome = url.searchParams.get("forced") ? "no-answer" : String(params.get("DialCallStatus") || "no-answer");
      const missed = outcome !== "completed" && outcome !== "answered";
      const db = coreDb(); const t = new Date().toISOString();
      if (!found) return xml(``);
      const digits = normalizePhone(from) || from.replace(/\D/g, "");
      const contact = digits ? await db.prepare("SELECT id, full_name FROM crm_contacts WHERE tenant_id=? AND replace(replace(replace(replace(replace(COALESCE(phone,''),'+',''),'-',''),' ',''),'(',''),')','') LIKE ? LIMIT 1").bind(found.tenantId, `%${digits.slice(-10)}`).first<{ id: string; full_name: string }>() : null;
      let contactId = contact?.id || "";
      if (!contactId && digits) {
        const { linkContact } = await import("@/lib/automations/link");
        contactId = await linkContact(found.tenantId, { name: `Caller ${from}`, phone: from, source: "PHONE" });
      }
      if (contactId) await db.prepare("INSERT INTO crm_activities (id,contact_id,activity_type,title,details,status,created_by,tenant_id,created_at,updated_at) VALUES (?,?,'CALL',?,?,'COMPLETED','twilio',?,?,?)").bind(crypto.randomUUID(), contactId, missed ? "Missed call" : "Call answered", `From ${from} · ${outcome}${params.get("CallDuration") ? ` · ${params.get("CallDuration")}s` : ""}`, found.tenantId, t, t).run();
      if (missed) {
        const vars = await varsFor(found.tenantId, { contactId });
        const text = render(found.settings.missedCallText || "Sorry we missed your call! This is {{company.name}}. How can we help?", vars);
        const optedOut = contactId ? Number((await db.prepare("SELECT sms_opt_out FROM crm_contacts WHERE id=?").bind(contactId).first<{ sms_opt_out: number }>())?.sms_opt_out || 0) : 0;
        let textedBack = false;
        if (!optedOut && found.settings.missedCallTextBack !== false) {
          const r = await sendSms(from, text); textedBack = r.sent;
          if (contactId) {
            const { ingestInbound, sendOutbound } = await import("@/lib/messages/inbox");
            const ing = await ingestInbound({ tenantId: found.tenantId, kind: "SMS", externalUserId: from, name: contact?.full_name || `Caller ${from}`, phone: from, body: "[Missed call]", messageKind: "MESSAGE", externalMessageId: `call:${params.get("CallSid") || t}` }).catch(() => null);
            if (ing && !ing.duplicate) await db.prepare("INSERT INTO msg_messages (id, tenant_id, thread_id, direction, kind, body, sent_by, status, error, created_at) VALUES (?,?,?,'OUT','MESSAGE',?,?,?,?,?)").bind(crypto.randomUUID(), found.tenantId, ing.threadId, text, "missed-call", r.sent ? "SENT" : "FAILED", r.sent ? null : r.detail.slice(0, 200), new Date().toISOString()).run().catch(() => undefined);
            void sendOutbound;
          }
        }
        await emitAutomationEvent(found.tenantId, "MISSED_CALL", { contactId, from, outcome, textedBack: textedBack ? "true" : "false", customerPhone: from, trigger: "MISSED_CALL" }).catch(() => 0);
      }
      return xml(missed && !url.searchParams.get("forced") ? `<Say voice="alice">Sorry we missed you. We're texting you right now.</Say>` : ``);
    }
    return xml(``);
  } catch (error) {
    console.error("webhooks.twilio_voice_failed", error);
    return xml(``);
  }
}
