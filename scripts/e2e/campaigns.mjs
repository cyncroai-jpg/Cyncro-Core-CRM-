// Batch 1 parity: campaigns (email + text, audiences, batches, unsubscribe, STOP), bulk actions, custom fields + merge vars,
// missed-call text-back via the Twilio voice webhook, review-request step. Needs the same mock .dev.vars as messages.mjs.
import http from "node:http";
import { createHmac } from "node:crypto";
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||"."; const NUM=(i)=>"555"+String(stamp).slice(-6)+i;
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const texts=[]; const twilio=http.createServer((req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{texts.push(Object.fromEntries(new URLSearchParams(body)));res.writeHead(201,{"content-type":"application/json"});res.end(JSON.stringify({sid:"SM"+texts.length,status:"queued"}))})});
const mails=[]; const resend=http.createServer((req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{try{mails.push(JSON.parse(body))}catch{} res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({id:"em"+mails.length}))})});
const model=http.createServer((req,res)=>{let body="";req.on("data",c=>body+=c);req.on("end",()=>{res.writeHead(200,{"content-type":"application/json"}); res.end(JSON.stringify({content:[{type:"text",text:JSON.stringify({intent:"OTHER",draft:""})}],stop_reason:"end_turn",usage:{input_tokens:10,output_tokens:5}}));});});
await Promise.all([new Promise(r=>twilio.listen(5196,"127.0.0.1",r)),new Promise(r=>resend.listen(5197,"127.0.0.1",r)),new Promise(r=>model.listen(5199,"127.0.0.1",r))]);
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Blast Co ${stamp}`,displayName:"Bea",email:`bea+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;
await api("/api/tenants/settings",{method:"PATCH",body:JSON.stringify({settings:{reviewLink:"https://g.page/r/blastco/review",forwardPhone:"+15550109000",twilioNumber:"+15550100000",missedCallText:"Sorry we missed you, this is {{company.name}}! Text us back here."}})},A);
// contacts: 3 vip customers with email+phone, 1 lead email only, 1 vip no phone
const mk=async(name,email,phone,lifecycle)=>{const r=await api("/api/crm/contacts",{method:"POST",body:JSON.stringify({fullName:name,email,phone,lifecycle})},A); return r.b.contact?.id;};
const ids={}; ids.a=await mk(`Ana Vip ${stamp}`,`ana+${stamp}@example.com`,NUM(1),"CUSTOMER"); ids.b=await mk(`Ben Vip ${stamp}`,`ben+${stamp}@example.com`,NUM(2),"CUSTOMER"); ids.c=await mk(`Cal Vip ${stamp}`,`cal+${stamp}@example.com`,NUM(3),"CUSTOMER"); ids.d=await mk(`Dee Lead ${stamp}`,`dee+${stamp}@example.com`,"","LEAD"); ids.e=await mk(`Eli Vip ${stamp}`,`eli+${stamp}@example.com`,"","CUSTOMER");
check("5 contacts created", Object.values(ids).every(Boolean));
// 1) bulk tag
const bt=await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:[ids.a,ids.b,ids.c,ids.e],action:"tag",value:"VIP"})},A);
check("bulk tag 4 contacts", bt.r.ok && bt.b.changed===4, JSON.stringify(bt.b));
check("bulk assign + lifecycle", (await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:[ids.d],action:"assign",value:`bea+${stamp}@example.com`})},A)).b.changed===1 && (await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:[ids.d],action:"lifecycle",value:"mql"})},A)).b.changed===1);
check("bulk on someone else's ids is refused", (await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:["nope"],action:"tag",value:"x"})},A)).r.status===404);
// 2) custom fields + value + merge var
const f1=await api("/api/crm/fields",{method:"POST",body:JSON.stringify({label:"Vehicle",type:"text"})},A);
const f2=await api("/api/crm/fields",{method:"POST",body:JSON.stringify({label:"Plan tier",type:"select",options:["Gold","Silver"]})},A);
check("custom fields defined with derived keys", f1.r.status===201 && f1.b.field.key==="vehicle" && f2.b.field.key==="plan_tier" && f2.b.field.options.length===2, JSON.stringify(f1.b));
check("value saved on a contact (unknown keys ignored)", (await api("/api/crm/contacts",{method:"PATCH",body:JSON.stringify({id:ids.a,updates:{custom:{vehicle:"2022 Accord",plan_tier:"Gold",bogus:"x"}}})},A)).r.ok && JSON.parse((await api(`/api/crm/contacts?q=ana%2B${stamp}`,{},A)).b.contacts[0].custom_json).vehicle==="2022 Accord" && !JSON.parse((await api(`/api/crm/contacts?q=ana%2B${stamp}`,{},A)).b.contacts[0].custom_json).bogus);
// 3) email campaign to VIP tag → preview counts, send, batches, unsubscribe
let pv=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"preview",channel:"EMAIL",audience:{tags:["vip"]}})},A);
check("audience preview: 4 VIPs reachable by email", pv.b.matched===4 && pv.b.reachable===4, JSON.stringify(pv.b));
pv=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"preview",channel:"SMS",audience:{tags:["vip"]}})},A);
check("same audience by text: 3 reachable, 1 skipped (no phone)", pv.b.matched===4 && pv.b.reachable===3 && pv.b.skipped===1, JSON.stringify(pv.b));
const sv=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"save",name:"VIP thank you",channel:"EMAIL",subject:"Thanks {{contact.first_name}}, your {{custom.vehicle}}",body:"Hi {{contact.first_name}},\nThanks for being a {{custom.plan_tier}} customer of {{company.name}}.",audience:{tags:["vip"]}})},A);
check("campaign saved as draft", sv.r.status===201 && sv.b.campaign.status==="DRAFT", JSON.stringify(sv.b).slice(0,120));
const cid=sv.b.campaign.id;
const tst=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"test",id:cid})},A);
check("test email goes to me with [TEST]", tst.r.ok && mails.some(m=>m.to[0]===`bea+${stamp}@example.com` && /^\[TEST\]/.test(m.subject)), JSON.stringify(tst.b));
const before=mails.length;
const snd=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"send",id:cid})},A);
check("send now: 4 recipients frozen, first batch went out", snd.r.ok && snd.b.total===4 && snd.b.firstBatch.sent===4 && snd.b.firstBatch.done===true, JSON.stringify(snd.b));
const ana=mails.find(m=>m.to[0]===`ana+${stamp}@example.com`);
check("merge fields rendered incl. custom.vehicle + unsubscribe link in footer", ana && ana.subject===`Thanks Ana, your 2022 Accord` && /Gold customer of Blast Co/.test(ana.html) && /api\/unsubscribe\?t=[a-f0-9]{32}/.test(ana.html), ana?.subject);
check("4 emails sent total for the blast", mails.length-before===4);
let det=(await api(`/api/crm/campaigns?id=${cid}`,{},A)).b;
check("campaign SENT with per-person rows", det.campaign.status==="SENT" && det.campaign.sent===4 && det.recipients.filter(r=>r.status==="SENT").length===4);
check("activities logged on contacts", JSON.stringify((await api(`/api/crm/activities?contactId=${ids.a}`,{},A)).b).includes("Campaign: VIP thank you"));
// unsubscribe link works and the next campaign skips her
const tok=ana.html.match(/api\/unsubscribe\?t=([a-f0-9]{32})/)[1];
const un=await fetch(`${BASE}/api/unsubscribe?t=${tok}`); const unHtml=await un.text();
check("unsubscribe page confirms", un.status===200 && /unsubscribed/i.test(unHtml));
check("bad token → 404 page", (await fetch(`${BASE}/api/unsubscribe?t=deadbeefdeadbeefdeadbeefdeadbeef`)).status===404);
pv=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"preview",channel:"EMAIL",audience:{tags:["vip"]}})},A);
check("after unsubscribe only 3 VIPs reachable by email", pv.b.reachable===3 && pv.b.skipped===1, JSON.stringify(pv.b));
// 4) SMS campaign: STOP → opt out; scheduled campaign waits; pause/resume
const sms=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"save",name:"VIP text",channel:"SMS",body:"{{contact.first_name}}, 20% off this week at {{company.name}}.",audience:{tags:["vip"]}})},A);
const sendSms=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"send",id:sms.b.campaign.id})},A);
check("text blast: 3 sent, 1 skipped (no phone), STOP footer added", sendSms.b.total===4 && sendSms.b.skipped===1 && sendSms.b.firstBatch.sent===3 && texts.filter(t=>/20% off/.test(t.Body)).every(t=>/Reply STOP/.test(t.Body)), JSON.stringify(sendSms.b));
const smsIn=async(from,body)=>{const params={From:from,To:"+15550100000",Body:body,MessageSid:"SMx"+Date.now()+Math.random()}; const base="https://127.0.0.1:5177/api/webhooks/twilio"+Object.keys(params).sort().map(k=>k+params[k]).join(""); const sig=createHmac("sha1","mocktoken").update(base).digest("base64"); return fetch(BASE+"/api/webhooks/twilio",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","x-twilio-signature":sig},body:new URLSearchParams(params)});};
await smsIn("+1"+NUM(2),"STOP"); await sleep(500);
check("STOP flips sms_opt_out", Number((await api(`/api/crm/contacts?q=ben%2B${stamp}`,{},A)).b.contacts[0].sms_opt_out)===1);
pv=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"preview",channel:"SMS",audience:{tags:["vip"]}})},A);
check("text audience now 2 reachable", pv.b.reachable===2, JSON.stringify(pv.b));
const later=new Date(Date.now()+3600_000).toISOString();
const sch=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"save",name:"Tomorrow",channel:"SMS",body:"Reminder from {{company.name}}",audience:{lifecycle:"CUSTOMER"}})},A);
const schd=await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"send",id:sch.b.campaign.id,at:later})},A);
check("scheduled campaign is frozen but nothing sent yet", schd.r.ok && schd.b.firstBatch.sent===0 && (await api("/api/crm/campaigns",{},A)).b.campaigns.find(c=>c.id===sch.b.campaign.id).status==="SCHEDULED");
check("process before its time sends nothing", (await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"process",id:sch.b.campaign.id})},A)).b.sent===0);
check("pause works", (await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"pause",id:sch.b.campaign.id})},A)).r.ok && (await api("/api/crm/campaigns",{},A)).b.campaigns.find(c=>c.id===sch.b.campaign.id).status==="PAUSED");
check("can't edit a sent campaign", (await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"save",id:cid,name:"x",channel:"EMAIL",subject:"s",body:"b",audience:{}})},A)).r.status===400);
check("email campaign without subject is refused at send", (await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"send",id:(await api("/api/crm/campaigns",{method:"POST",body:JSON.stringify({action:"save",name:"nosubj",channel:"EMAIL",body:"hi",audience:{}})},A)).b.campaign.id})},A)).r.status===400);
// 5) missed call → text back + activity + MISSED_CALL automation + inbox thread
await api("/api/crm/automations",{method:"POST",body:JSON.stringify({name:`Missed call task ${stamp}`,trigger:"MISSED_CALL",steps:[{type:"CREATE_TASK",title:"Call back {{contact.name}} ({{call.from}})"}]})},A);
const voice=async(step,params)=>{const path="/api/webhooks/twilio/voice"+(step?`?step=${step}`:""); const base="https://127.0.0.1:5177"+path+Object.keys(params).sort().map(k=>k+params[k]).join(""); const sig=createHmac("sha1","mocktoken").update(base).digest("base64"); const r=await fetch(BASE+path,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded","x-twilio-signature":sig},body:new URLSearchParams(params)}); return {status:r.status,text:await r.text()};};
const inb=await voice("",{From:"+1"+NUM(1),To:"+15550100000",CallSid:"CA1"+stamp});
check("incoming call rings the forwarding number with a status action", inb.status===200 && /<Dial[^>]*action="[^"]*step=status"[^>]*>\+15550109000<\/Dial>/.test(inb.text), inb.text.slice(0,200));
const beforeTexts=texts.length;
const st=await voice("status",{From:"+1"+NUM(1),To:"+15550100000",CallSid:"CA1"+stamp,DialCallStatus:"no-answer"});
await sleep(800);
check("missed call → text back with the company's wording", st.status===200 && texts.length===beforeTexts+1 && texts[texts.length-1].To==="+1"+NUM(1) && /Sorry we missed you, this is Blast Co/.test(texts[texts.length-1].Body), JSON.stringify(texts[texts.length-1]||null));
const acts=JSON.stringify((await api(`/api/crm/activities?contactId=${ids.a}`,{},A)).b);
check("missed call logged on Ana + task created by the MISSED_CALL automation", /Missed call/.test(acts) && JSON.stringify((await api("/api/crm/tasks",{},A)).b).includes(`Call back Ana Vip ${stamp}`));
check("the missed call shows in Messages as a text thread", ((await api("/api/messages?view=threads&kind=SMS",{},A)).b.threads||[]).some(t=>t.display_name===`Ana Vip ${stamp}`));
const ans=await voice("status",{From:"+1"+NUM(3),To:"+15550100000",CallSid:"CA2"+stamp,DialCallStatus:"completed",CallDuration:"95"});
check("answered call is logged, no text back", ans.status===200 && texts.length===beforeTexts+1 && /Call answered/.test(JSON.stringify((await api(`/api/crm/activities?contactId=${ids.c}`,{},A)).b)));
// 6) review request step (email via Resend, sms via Twilio) through a manual enrollment
const wf=await api("/api/crm/automations",{method:"POST",body:JSON.stringify({name:`Review ask ${stamp}`,trigger:"MANUAL",steps:[{type:"SEND_REVIEW_REQUEST",via:"both"}]})},A);
const wfId=wf.b.id;
const en=await api("/api/crm/contacts/bulk",{method:"POST",body:JSON.stringify({ids:[ids.c],action:"enroll",value:wfId})},A);
await sleep(1500);
check("bulk enroll ran the review step: email + text with the review link", en.b.changed===1 && mails.some(m=>m.to[0]===`cal+${stamp}@example.com` && /g\.page\/r\/blastco/.test(m.html)) && texts.some(t=>t.To==="+1"+NUM(3) && /g\.page\/r\/blastco/.test(t.Body)), JSON.stringify(en.b));
check("review request counted for the month", (await api("/api/crm/campaigns",{},A)).b.reviewRequestsThisMonth>=1);
// 7) UI
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1440,height:960}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",dd=>dd.accept());
await page.goto(`${BASE}/#crm`,{waitUntil:"load"}); await page.waitForTimeout(2500); await page.locator(".wlActions .cyAiMini").click({timeout:1500}).catch(()=>{});
await page.locator(".crmNav button, .crmSidebar button, nav button",{hasText:"Campaigns"}).first().click(); await page.waitForTimeout(1200);
check("Campaigns view lists the blasts with progress bars", (await page.locator(".cpCard").count())>=3 && /VIP thank you/.test(await page.locator(".cpList").textContent()));
await page.locator(".cpCard",{hasText:"VIP thank you"}).first().click(); await page.waitForTimeout(600);
check("campaign detail shows per-person rows", (await page.locator(".cpTable tbody tr").count())===4);
await page.locator("button",{hasText:"+ New campaign"}).click(); await page.waitForTimeout(300);
await page.locator(".cpTags button",{hasText:"vip"}).click(); await page.waitForTimeout(700);
check("audience counter updates live", /3 will get it/.test(await page.locator(".cpAudience").textContent()));
await page.screenshot({path:`${OUT}/campaigns.png`});
await page.locator(".crmNav button, .crmSidebar button, nav button",{hasText:"Contacts"}).first().click(); await page.waitForTimeout(1200);
await page.locator(".contactRow input[type=checkbox]").nth(0).check(); await page.locator(".contactRow input[type=checkbox]").nth(1).check(); await page.waitForTimeout(200);
check("bulk bar appears for the selection", (await page.locator(".bulkBar").count())===1 && /2 selected/.test(await page.locator(".bulkBar").textContent()));
await page.locator(".bulkBar button",{hasText:"+ Tag"}).click(); await page.locator(".bulkBar input").fill("spring-promo"); await page.locator(".bulkBar button",{hasText:"Add tag"}).click(); await page.waitForTimeout(900);
check("bulk tag from the UI landed", ((await api("/api/crm/campaigns",{},A)).b.options.tags||[]).includes("spring-promo"));
await page.locator(".contactRow",{hasText:"Ana Vip"}).first().locator(".contactRowActions button",{hasText:"Open"}).click(); await page.waitForTimeout(1200);
check("contact page shows custom fields with values", /Vehicle/.test(await page.locator(".cfBlock").textContent()) && (await page.locator(".cfField input").first().inputValue())==="2022 Accord");
await page.screenshot({path:`${OUT}/contact-fields.png`});
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); twilio.close(); resend.close(); model.close();
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
