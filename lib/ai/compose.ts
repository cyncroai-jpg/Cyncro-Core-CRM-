/**
 * "Write it for me": one short model call that drafts an email or text for a
 * workflow step from the company's facts and the step's purpose. Counts
 * against the company's monthly AI cap like every other call.
 */
import { env } from "cloudflare:workers";
import { coreDb } from "@/lib/core/db";
import { companySettings } from "@/lib/core/companySettings";

const cf = () => env as unknown as Record<string, string | undefined>;
const month = () => new Date().toISOString().slice(0, 7);

export async function composeMessage(tenantId: string, p: { kind: "email" | "sms"; goal: string; workflowName?: string; trigger?: string; tone?: string }): Promise<{ subject?: string; body: string }> {
  const key = cf().ANTHROPIC_API_KEY; if (!key) throw new Error("Cyncro AI isn't switched on for this deployment yet (no AI key on the server).");
  const st = await companySettings(tenantId);
  const usage = await coreDb().prepare("SELECT calls FROM ai_usage WHERE tenant_id=? AND month=?").bind(tenantId, month()).first<{ calls: number }>();
  if (Number(usage?.calls || 0) >= st.aiMonthlyCap) throw new Error("This company's monthly Cyncro AI allowance is used up.");
  const tenant = await coreDb().prepare("SELECT name FROM tenants WHERE id=?").bind(tenantId).first<{ name: string }>();
  const company = st.brandName || tenant?.name || "the business";
  const system = `You write ${p.kind === "sms" ? "text messages" : "emails"} that a business sends automatically from its CRM. Business: ${company}. Phone ${st.phone || "n/a"}, website ${st.website || "n/a"}.
Use merge fields exactly as written where they fit: {{contact.first_name}}, {{company.name}}, {{booking.link}}, {{rep}}. Never invent prices or dates. Tone: ${p.tone || "warm, plain, human, no hype, no emojis"}.
${p.kind === "sms" ? "Keep it under 300 characters, one message, no subject." : "Subject under 8 words. Body 3 to 6 short lines, greeting, one clear ask, sign-off with {{company.name}}."}
Respond with JSON only: ${p.kind === "sms" ? '{"body":"..."}' : '{"subject":"...","body":"..."}'}`;
  const user = `Workflow: ${p.workflowName || "untitled"}. Fires when: ${p.trigger || "unknown"}. This message should: ${p.goal}`;
  const base = (cf().ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/$/, "");
  const r = await fetch(`${base}/v1/messages`, { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: cf().CYNCRO_AI_MODEL || "claude-opus-5", max_tokens: 400, system, messages: [{ role: "user", content: user }] }) });
  const data = (await r.json().catch(() => ({}))) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string } };
  if (!r.ok) throw new Error(data.error?.message || `AI request failed (${r.status})`);
  await coreDb().prepare("INSERT INTO ai_usage (tenant_id, month, calls, input_tokens, output_tokens) VALUES (?,?,1,?,?) ON CONFLICT(tenant_id, month) DO UPDATE SET calls=calls+1, input_tokens=input_tokens+excluded.input_tokens, output_tokens=output_tokens+excluded.output_tokens").bind(tenantId, month(), Number(data.usage?.input_tokens || 0), Number(data.usage?.output_tokens || 0)).run();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text || "").join("");
  const m = text.match(/\{[\s\S]*\}/);
  try { const o = JSON.parse(m ? m[0] : text) as { subject?: string; body?: string }; return { subject: String(o.subject || "").trim().slice(0, 200) || undefined, body: String(o.body || "").trim().slice(0, 4000) }; }
  catch { return { body: text.trim().slice(0, 4000) }; }
}
