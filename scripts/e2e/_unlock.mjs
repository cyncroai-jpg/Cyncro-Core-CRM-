// Test helper: unlock the paid Dispatch add-on for a freshly signed-up company by replaying the Stripe webhook
// (customer.subscription.created with addon metadata). Needs STRIPE_WEBHOOK_SECRET=whsec_mock in .dev.vars; no Stripe API call is made.
import { createHmac } from "node:crypto";
export async function unlockDispatch(BASE, tenantId, secret = "whsec_mock") {
  const event = { id: `evt_dispatch_${tenantId}_${Date.now()}`, type: "customer.subscription.created", data: { object: { id: `sub_dispatch_${tenantId}`, customer: `cus_dispatch_${tenantId}`, status: "active", cancel_at_period_end: false, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, items: { data: [{ price: { id: "price_dispatch", unit_amount: 24900 } }] }, metadata: { tenant_id: tenantId, addon: "dispatch" } } } };
  const body = JSON.stringify(event); const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  const r = await fetch(`${BASE}/api/webhooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": sig }, body });
  if (!r.ok) throw new Error(`unlockDispatch failed: ${r.status} ${await r.text()}`);
  return r.json();
}
export async function lockDispatch(BASE, tenantId, secret = "whsec_mock") {
  const event = { id: `evt_dispatch_off_${tenantId}_${Date.now()}`, type: "customer.subscription.deleted", data: { object: { id: `sub_dispatch_${tenantId}`, customer: `cus_dispatch_${tenantId}`, status: "canceled", items: { data: [{ price: { id: "price_dispatch", unit_amount: 24900 } }] }, metadata: { tenant_id: tenantId, addon: "dispatch" } } } };
  const body = JSON.stringify(event); const t = Math.floor(Date.now() / 1000);
  const sig = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  return fetch(`${BASE}/api/webhooks/stripe`, { method: "POST", headers: { "Content-Type": "application/json", "stripe-signature": sig }, body });
}
