// Lead Finder (D7-style): website intelligence (platform, pixels, mobile, SSL, copyright, socials, emails ranked),
// stage + grade (Just Starting / Small Business / Corporate), pitches, filters + leaderboards, and "Add to Cyncro CRM"
// (tags + custom fields on the CRM contact, opportunity in the pipeline). Needs PROSPECTING_ALLOW_LOCAL=1 in .dev.vars.
import http from "node:http";
import { chromium } from "playwright-core";
const BASE="http://127.0.0.1:5177"; const stamp=Date.now(); const OUT=process.env.OUT||".";
let pass=0, fail=0; const check=(n,ok,x="")=>{(ok?pass++:fail++);console.log(`${ok?"PASS":"FAIL"} ${n}${x?" — "+x:""}`)};
async function api(p,init={},cookie=""){const r=await fetch(BASE+p,{...init,headers:{"Content-Type":"application/json",...(cookie?{Cookie:cookie}:{})}});let b=null;try{b=await r.json()}catch{}return{r,b,cookie:(r.headers.get("set-cookie")||"").split(";")[0]}}
// A small-business WordPress site: GA tag, no Meta pixel, old copyright, Facebook + Instagram, owner in JSON-LD, two emails.
const site=`<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Glow Lash Studio</title>
<link rel="stylesheet" href="/wp-content/themes/glow/style.css"><script async src="https://www.googletagmanager.com/gtag/js?id=G-TEST123"></script>
<script type="application/ld+json">{"@type":"LocalBusiness","name":"Glow Lash Studio","founder":{"@type":"Person","name":"Dana Reyes","jobTitle":"Owner"}}</script></head>
<body><h1>Glow Lash Studio</h1><p>Book your lash appointment. Call now! <a href="mailto:hello@glowlash.test">hello@glowlash.test</a> dana@glowlash.test</p>
<a href="https://www.facebook.com/glowlashstudio">Facebook</a> <a href="https://instagram.com/glowlashstudio/">Instagram</a>
<footer>© 2019 Glow Lash Studio</footer></body></html>`;
const web=http.createServer((req,res)=>{res.writeHead(200,{"content-type":"text/html"});res.end(site)}); await new Promise(r=>web.listen(5192,"127.0.0.1",r));
const su=await api("/api/tenants/signup",{method:"POST",body:JSON.stringify({tenantName:`Lead Co ${stamp}`,displayName:"Lee",email:`lee+${stamp}@example.com`,password:"Password123!"})}); const A=su.cookie;

// 1) auth + validation on the finder endpoints
check("search refuses without a session", (await api("/api/prospecting/search",{method:"POST",body:"{}"})).r.status===401);
check("analyze refuses without a session", (await api("/api/prospecting/analyze",{method:"POST",body:"{}"})).r.status===401);
check("search validates the form", (await api("/api/prospecting/search",{method:"POST",body:JSON.stringify({keyword:"",city:"Miami",state:"FL"})},A)).r.status===400);

// 2) save a prospect and analyze its (local) website
const saved=await api("/api/prospecting/prospects",{method:"POST",body:JSON.stringify({businessName:`Glow Lash Studio ${stamp}`,category:"Lash studio",address:"12 Ocean Dr, Miami, FL",phone:"(305) 555-0199",website:"http://127.0.0.1:5192/",rating:4.9,reviewCount:6,lat:25.78,lng:-80.13})},A);
check("prospect saved", saved.r.ok && saved.b.prospect?.id, JSON.stringify(saved.b).slice(0,120));
const P=saved.b.prospect;
const an=await api("/api/prospecting/analyze",{method:"POST",body:JSON.stringify({...P,sameNameCount:1})},A);
const intel=an.b?.signals?.intel;
check("analyze returns lead intelligence", an.r.ok && intel, JSON.stringify(an.b).slice(0,160));
check("platform, tracking, mobile, SSL, copyright detected", intel?.platform==="WordPress" && intel.pixels.googleAnalytics===true && intel.pixels.metaPixel===false && intel.mobileFriendly===true && intel.ssl===false && intel.copyrightYear===2019 && intel.outdated===true, JSON.stringify({p:intel?.platform,px:intel?.pixels,m:intel?.mobileFriendly,s:intel?.ssl,y:intel?.copyrightYear}));
check("socials pulled from the site", intel?.socials?.facebook==="https://www.facebook.com/glowlashstudio" && /instagram\.com\/glowlashstudio/.test(intel?.socials?.instagram||""), JSON.stringify(intel?.socials));
check("stage JUST STARTING (6 reviews) with reasons, graded", intel?.stage==="JUST STARTING" && intel.stageReasons.length>0 && /^[ABCD]$/.test(intel.grade) && intel.stageFit>0, JSON.stringify({st:intel?.stage,g:intel?.grade,fit:intel?.stageFit,r:intel?.stageReasons}));
const found=(intel?.emailInsights||[]).filter(e=>!e.guessed).map(e=>e.email);
check("emails found, personal ranked before generic, none passed off as verified", found[0]==="dana@glowlash.test" && found[1]==="hello@glowlash.test" && intel.emailInsights.every(e=>e.mx!==true), JSON.stringify(intel?.emailInsights?.map(e=>[e.email,e.type,e.mx])));
check("owner pulled from structured data", (an.b.leadership||[]).some(l=>/Dana Reyes/.test(l)), JSON.stringify(an.b.leadership));
check("pitch: call opener, email, SMS (<=320 chars) present", intel?.pitch?.callOpener && intel.pitch.emailBody && intel.pitch.sms && intel.pitch.sms.length<=320, JSON.stringify(intel?.pitch).slice(0,200));
check("gaps mention no Meta pixel / outdated site; Website Build recommended", /outdated|tracking|mobile/i.test(an.b.whatFound||"") && /Website Build/.test(an.b.recommendedSolution||""), `${an.b.whatFound} | ${an.b.recommendedSolution}`);
check("existing fields kept (score, rank, signals, AI/brief fields)", typeof an.b.score==="number" && an.b.rankLabel && an.b.signals?.booking===true && "aiSummary" in an.b && an.b.whyCall, JSON.stringify([an.b.score,an.b.rankLabel]));
const up=await api("/api/prospecting/prospects",{method:"PATCH",body:JSON.stringify({id:P.id,updates:an.b})},A);
check("analysis saved on the prospect with intel", up.r.ok && up.b.prospect?.signals?.intel?.stage==="JUST STARTING", JSON.stringify(up.b).slice(0,120));

// 3) a social-page-only business classifies without crawling
const soc=await api("/api/prospecting/analyze",{method:"POST",body:JSON.stringify({businessName:"Brow Bar by Mia",category:"Beauty salon",website:"https://www.facebook.com/browbarmia",reviewCount:3,rating:5})},A);
check("Facebook-page 'website' = social page only, no crawl, JUST STARTING", soc.r.ok && soc.b.signals.intel.websiteKind==="social" && soc.b.signals.websiteExists===false && soc.b.signals.intel.stage==="JUST STARTING" && /social page/i.test(soc.b.whatFound), JSON.stringify([soc.b.signals?.intel?.websiteKind,soc.b.whatFound]));
const corp=await api("/api/prospecting/analyze",{method:"POST",body:JSON.stringify({businessName:"Great Clips",category:"Hair salon",website:null,reviewCount:420,rating:4.2,sameNameCount:5})},A);
check("known chain = CORPORATE", corp.r.ok && corp.b.signals.intel.stage==="CORPORATE", JSON.stringify(corp.b.signals?.intel?.stageReasons));

// 4) Add to Cyncro CRM: account + contact (tags, custom fields) + opportunity
const cv=await api("/api/crm/convert-prospect",{method:"POST",body:JSON.stringify({prospectIds:[P.id]})},A);
check("convert-prospect imports the lead", cv.r.status===201 && cv.b.imported===1, JSON.stringify(cv.b).slice(0,160));
const contactId=cv.b.results[0].contactId;
const c=await api(`/api/crm/contacts?q=glowlash`,{},A);
const contact=(c.b?.contacts||[]).find(x=>x.id===contactId);
const tags=JSON.parse(contact?.tags||"[]"); const custom=JSON.parse(contact?.custom_json||"{}");
check("CRM contact tagged by stage, grade, priority", tags.includes("prospecting") && tags.includes("just-starting") && tags.some(t=>/^grade-[abcd]$/.test(t)) && tags.some(t=>t.startsWith("priority-")) && tags.includes("site-wordpress"), JSON.stringify(tags));
check("CRM contact carries the pitch + best email as custom fields", custom.lead_stage==="JUST STARTING" && custom.pitch_sms && custom.pitch_email && custom.website_platform==="WordPress" && custom.best_email, JSON.stringify(custom).slice(0,200));
check("contact source is PROSPECTING with the owner's email", contact?.source==="PROSPECTING" && /glowlash\.test$/.test(contact?.email||""), JSON.stringify([contact?.source,contact?.email,contact?.full_name]));
const opp=await api(`/api/crm/opportunities`,{},A);
check("opportunity created in the pipeline", (opp.b?.opportunities||[]).some(o=>o.id===cv.b.results[0].opportunityId), JSON.stringify(opp.b).slice(0,100));

// 5) UI: leaderboard, filters, drawer intel + pitches, Add to CRM
const browser=await chromium.launch({executablePath:"/opt/pw-browsers/chromium",headless:true,args:["--no-sandbox"]}); const errors=[];
const ctx=await browser.newContext({viewport:{width:1500,height:1000}}); await ctx.addCookies([{name:"cyncro_session",value:A.split("=")[1],domain:"127.0.0.1",path:"/"}]);
const page=await ctx.newPage(); page.on("pageerror",e=>errors.push(e.message)); page.on("dialog",d=>d.accept());
await page.goto(`${BASE}/#prospecting`,{waitUntil:"load"}); await page.waitForTimeout(3000);
check("search bar is bulk-ready (comma = bulk, up to 200)", (await page.locator(".ccSearchBar label",{hasText:"COMMA = BULK"}).count())===2 && (await page.locator(".ccSearchBar option",{hasText:"200"}).count())===1);
const board=page.locator(".leaderboardGrid article",{hasText:"JUST STARTING"});
check("JUST STARTING leaderboard lists the graded lead", /Glow Lash Studio/.test(await board.textContent()) && (await board.locator(".grade").count())>=1, (await board.textContent()).slice(0,120));
await page.locator(".stageTabs button",{hasText:"CORPORATE"}).click(); await page.waitForTimeout(300);
check("stage filter narrows the ranked list", /No prospects match/.test(await page.locator("#prospect-database").textContent()));
await page.locator(".stageTabs button",{hasText:/^ALL$/}).click(); await page.locator(".leadFilterBar label",{hasText:"No real website"}).click(); await page.waitForTimeout(300);
check("no-website filter hides a business with its own site", /No prospects match/.test(await page.locator("#prospect-database").textContent()));
await page.locator(".leadFilterBar label",{hasText:"No real website"}).click(); await page.waitForTimeout(300);
check("ranked row shows grade + stage + platform", /JUST STARTING · WordPress/.test(await page.locator("#prospect-database .leadTags").first().textContent()));
check("Add to Cyncro CRM button, no HighLevel anywhere", (await page.locator(".ccTopActions button",{hasText:"TO CYNCRO CRM"}).count())===1 && !/highlevel/i.test(await page.locator(".prospectingShell").textContent()));
await page.locator("#prospect-database .ccRank button").first().click(); await page.locator(".ccPanel button",{hasText:"FULL BRIEF"}).click(); await page.waitForTimeout(600);
const drawer=await page.locator(".prospectDrawer").textContent();
check("drawer: stage card, intel grid, emails ranked, owner, pitches", /LEAD STAGE/.test(drawer) && /WordPress/.test(drawer) && /DOMAIN VERIFIED|UNCHECKED|DOMAIN CAN'T RECEIVE/.test(drawer) && /Dana Reyes/.test(drawer) && /Call opener/.test(drawer) && /Text message/.test(drawer) && (await page.locator(".intelGrid span").count())===10);
check("drawer button adds to Cyncro CRM (not HighLevel)", (await page.locator(".prospectDrawer button",{hasText:"ADD TO CYNCRO CRM"}).count())===1);
await page.locator(".prospectDrawer > header button",{hasText:"×"}).click(); await page.waitForTimeout(300);
await page.locator(".ccTopActions button",{hasText:"TO CYNCRO CRM"}).click(); await page.waitForTimeout(1500);
check("bulk Add to CRM reports the import", /added to Cyncro CRM/.test(await page.locator(".ccAlert.success").textContent().catch(()=>"")), await page.locator(".ccAlert").first().textContent().catch(()=>""));
await page.screenshot({path:`${OUT}/lead-finder.png`});
check("no page errors", errors.length===0, errors.join(" | ").slice(0,200));
await browser.close(); web.close(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
