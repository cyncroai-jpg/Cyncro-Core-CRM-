// Webhooks in workflows: inbound "Webhook received" trigger with its own URL (contact linking, {{hook.*}} merge fields, hits, last payload, rotate),
// outbound webhook step with method/headers/body presets + Send test, and the builder's webhook panel.
import http from "node:http";
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const got=[]; const receiver=http.createServer((req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{got.push({method:req.method,url:req.url,headers:req.headers,body}); if(req.url==="/fail"){res.writeHead(500);return res.end("boom");} res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({received:true}))})});
await new Promise(r=>receiver.listen(5194,"127.0.0.1",r));
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Hook Co ${stamp}`,displayName:"Hal",email:`hal+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;
// 1) inbound workflow: tag from the payload, then post to our receiver with merge fields + header
const wf=await api("/api/crm/automations",{method:"POST",body:JSON.stringify({name:`Zap in ${stamp}`,trigger:"WEBHOOK_RECEIVED",steps:[{type:"ADD_TAG",tag:"{{hook.plan}}"},{type:"WEBHOOK",method:"POST",url:"http://127.0.0.1:5194/out",headers:"X-Key: abc{{hook.plan}}\nAuthorization: Bearer t0k",body:'{"name":"{{contact.name}}","plan":"{{hook.plan}}","city":"{{hook.address.city}}"}'}]})},A);
check("workflow created with a webhook URL", wf.r.status===201 && wf.b.hook?.url?.includes("/api/hooks/in?k=") && /[a-f0-9]{40}/.test(wf.b.hook.url), JSON.stringify(wf.b.hook));
const url=wf.b.hook.url; const token=new URL(url).searchParams.get("k");
check("GET on the URL answers Zapier-style tests", (await fetch(url)).status===200 && (await (await fetch(url)).json()).workflow===`Zap in ${stamp}`);
check("wrong token is a 404", (await fetch(`${BASE}/api/hooks/in?k=${"0".repeat(40)}`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status===404);
const post=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:`Zoe Zap ${stamp}`,email:`zoe+${stamp}@example.com`,phone:"5550102222",plan:"gold",address:{city:"Jupiter"}})}); const pb=await post.json();
await new Promise(r=>setTimeout(r,1200));
check("POST creates/links the contact and enrolls it", post.status===200 && pb.ok && pb.enrolled===true && pb.contactId, JSON.stringify(pb));
const zoe=(await api(`/api/crm/contacts?q=zoe%2B${stamp}`,{},A)).b.contacts[0];
check("contact exists with source WEBHOOK and the tag from {{hook.plan}}", zoe && zoe.source==="WEBHOOK" && JSON.parse(zoe.tags||"[]").includes("gold") && zoe.phone==="5550102222", JSON.stringify(zoe||null).slice(0,160));
const out=got.find(g=>g.url==="/out");
check("outbound step hit our endpoint with rendered body + headers", out && out.method==="POST" && out.headers["x-key"]==="abcgold" && out.headers.authorization==="Bearer t0k" && JSON.parse(out.body).name===`Zoe Zap ${stamp}` && JSON.parse(out.body).plan==="gold" && JSON.parse(out.body).city==="Jupiter", JSON.stringify(out?.body));
const det=(await api(`/api/crm/automations?id=${wf.b.id}`,{},A)).b;
check("hook info: 1 hit, last payload stored", det.hook.hits===1 && det.hook.lastPayload.plan==="gold" && det.hook.url===url);
// form-encoded body also works; duplicate contact reused
const post2=await fetch(url,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},body:new URLSearchParams({email:`zoe+${stamp}@example.com`,plan:"silver"})}); const pb2=await post2.json();
check("form post links the same contact; re-enroll rule skips while active/done", post2.status===200 && pb2.contactId===pb.contactId, JSON.stringify(pb2));
check("switched-off workflow refuses", (await api("/api/crm/automations",{method:"PATCH",body:JSON.stringify({id:wf.b.id,active:false})},A)).r.ok && (await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status===409);
await api("/api/crm/automations",{method:"PATCH",body:JSON.stringify({id:wf.b.id,active:true})},A);
// 2) rotate the URL
const rg=await api("/api/crm/automations?action=regenerate_hook",{method:"POST",body:JSON.stringify({workflowId:wf.b.id})},A);
check("regenerate gives a new URL and the old one dies", rg.r.ok && rg.b.url!==url && (await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status===404 && (await fetch(rg.b.url)).status===200);
// 3) test_webhook action + failed webhook logged honestly
const tw=await api("/api/crm/automations?action=test_webhook",{method:"POST",body:JSON.stringify({step:{type:"WEBHOOK",url:"http://127.0.0.1:5194/test",method:"PUT",headers:"X-Test: {{company.name}}",body:'{"hello":"{{contact.first_name}}"}'},contactId:pb.contactId})},A);
const t=got.find(g=>g.url==="/test");
check("Send test fires the step with merge fields and reports the status", tw.b.ok===true && tw.b.status===200 && t && t.method==="PUT" && t.headers["x-test"]===`Hook Co ${stamp}` && JSON.parse(t.body).hello==="Zoe", JSON.stringify(tw.b));
const bad=await api("/api/crm/automations?action=test_webhook",{method:"POST",body:JSON.stringify({step:{type:"WEBHOOK",url:"http://127.0.0.1:5194/fail"}})},A);
check("a 500 from the endpoint is reported, not hidden", bad.b.ok===false && bad.b.status===500 && /boom/.test(bad.b.body));
const wf2=await api("/api/crm/automations",{method:"POST",body:JSON.stringify({name:`Fails ${stamp}`,trigger:"MANUAL",steps:[{type:"WEBHOOK",url:"http://127.0.0.1:5194/fail"}]})},A);
await api("/api/crm/automations?action=enroll",{method:"POST",body:JSON.stringify({workflowId:wf2.b.id,contactId:pb.contactId})},A);
const ev=(await api(`/api/crm/automations?id=${wf2.b.id}`,{},A)).b.events;
check("real run: failing webhook marks the enrollment failed with the reason", ev.some(e=>e.kind==="FAILED" && /answered 500/.test(e.detail)), JSON.stringify(ev.map(e=>[e.kind,e.detail]).slice(0,3)));
// 4) UI: trigger panel shows URL + merge-field chips; drawer has presets + Send test
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1500,height:950}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#crm/automations`,{waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
await page.locator(".fxLendChips button",{hasText:"Workflows"}).click(); await page.waitForTimeout(600);
await page.locator(".auCards article",{hasText:`Zap in ${stamp}`}).click(); await page.waitForTimeout(900);
check("workflow detail shows the webhook URL", /api\/hooks\/in\?k=/.test(await page.locator(".auDetail .auHook code").textContent()));
await page.locator(".auDetail .fxCCMini",{hasText:"Edit"}).click(); await page.waitForTimeout(1000);
const panel=await page.locator(".auBuilderLeft .auHook").textContent();
check("builder trigger panel: URL, sample curl, received count and {{hook.*}} chips from the last payload", /YOUR WEBHOOK URL/.test(panel) && /2 received/.test(panel) && (await page.locator(".auHookKeys button",{hasText:"{{hook.plan}}"}).count())===1 && (await page.locator(".auHookKeys button",{hasText:"{{hook.email}}"}).count())===1, panel.slice(0,160));
await page.locator(".wcNode").nth(1).click(); await page.waitForTimeout(400);
check("webhook step drawer: preset picker, method, headers, body, Send test", (await page.locator(".wcDrawer select").first().locator("option").count())>=7 && (await page.locator(".wcDrawer textarea").count())===2 && (await page.locator(".wcDrawer button",{hasText:"Send test"}).count())===1);
await page.locator(".wcDrawer select").first().selectOption("slack"); await page.waitForTimeout(200);
check("Slack preset fills a text body", /"text"/.test(await page.locator(".wcDrawer textarea").nth(1).inputValue()));
await page.locator(".wcDrawer select").first().selectOption("custom"); await page.locator(".wcDrawer input[placeholder='https://…']").fill("http://127.0.0.1:5194/ui"); await page.locator(".wcDrawer textarea").nth(1).fill('{"from":"ui"}');
await page.locator(".wcDrawer button",{hasText:"Send test"}).click(); await page.waitForTimeout(1200);
check("Send test from the drawer shows the response", /200/.test(await page.locator(".wcHookResult").textContent()) && got.some(g=>g.url==="/ui" && JSON.parse(g.body).from==="ui"));
await page.screenshot({path:`${OUT}/workflow-hooks.png`});
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); receiver.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
