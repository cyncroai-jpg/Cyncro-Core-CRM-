import assert from "node:assert/strict";
import * as I from "../lib/prospecting/intel.ts";
const wp = `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link href="/wp-content/themes/x.css">
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123"></script></head><body>
<a href="https://www.facebook.com/joesplumbing">fb</a><a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a>
<a href="https://instagram.com/joesplumbing/">ig</a> mailto:Joe@JoesPlumbing.com info@joesplumbing.com logo@2x.png
<footer>© 2019 Joe's Plumbing</footer></body></html>`;
const a = I.analyzeSiteHtml(wp, "https://joesplumbing.com/");
assert.equal(a.platform, "WordPress");
assert.equal(a.mobileFriendly, true);
assert.equal(a.pixels.googleAnalytics, true);
assert.equal(a.pixels.metaPixel, false);
assert.equal(a.copyrightYear, 2019);
assert.equal(a.outdated, true);
assert.equal(a.socials.facebook, "https://www.facebook.com/joesplumbing");
assert.ok(a.socials.instagram);
assert.equal(a.ssl, true);
const pix = I.detectPixels(`<script>!function(f,b,e,v,n,t,s){}(window, document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init', '123');</script>`);
assert.equal(pix.metaPixel, true);
assert.equal(I.classifyWebsite("https://www.facebook.com/mybiz"), "social");
assert.equal(I.classifyWebsite("linktr.ee/x"), "social");
assert.equal(I.classifyWebsite("https://mybiz.wixsite.com/home"), "directory");
assert.equal(I.classifyWebsite("https://mybiz.com"), "site");
assert.equal(I.classifyWebsite(null), "none");
assert.deepEqual(I.cleanEmails(["Joe@JoesPlumbing.com", "logo@2x.png", "info@joesplumbing.com.", "x@sentry.io"]), ["joe@joesplumbing.com", "info@joesplumbing.com"]);
assert.equal(I.classifyEmail("info@joesplumbing.com", "joesplumbing.com").type, "generic");
const p = I.classifyEmail("joe.smith@gmail.com", "joesplumbing.com");
assert.equal(p.type, "personal"); assert.equal(p.freeMail, true); assert.equal(p.onDomain, false);
assert.deepEqual(I.guessOwnerEmails(["Jane Smith — Owner"], "www.abc.com"), ["jane@abc.com", "jane.smith@abc.com", "jsmith@abc.com"]);
assert.equal(I.classifyStage({ businessName: "Great Clips", reviewCount: 40, websiteKind: "site", corporateSignals: [], domainAgeYears: 20 }).stage, "CORPORATE");
assert.equal(I.classifyStage({ businessName: "Joe Plumbing", reviewCount: 40, websiteKind: "site", corporateSignals: [], domainAgeYears: 8, sameNameCount: 4 }).stage, "CORPORATE");
assert.equal(I.classifyStage({ businessName: "Glow Lash Studio", reviewCount: 4, websiteKind: "social", corporateSignals: [], domainAgeYears: null }).stage, "JUST STARTING");
assert.equal(I.classifyStage({ businessName: "New Spa", reviewCount: 6, websiteKind: "site", corporateSignals: [], domainAgeYears: 0.5 }).stage, "JUST STARTING");
assert.equal(I.classifyStage({ businessName: "Joe Plumbing", reviewCount: 120, websiteKind: "site", corporateSignals: [], domainAgeYears: 8 }).stage, "SMALL BUSINESS");
assert.deepEqual(I.detectCorporateSignals("<p>Find a location near you. Franchise opportunities available. Corporate office in Dallas</p>"), ["Multiple locations", "Franchise system", "Corporate HQ"]);
const fit = I.stageFitScore("JUST STARTING", { websiteKind: "none", pixels: { metaPixel: false, googleAnalytics: false, googleAds: false, googleTagManager: false, tiktokPixel: false }, mobileFriendly: null, outdated: false }, 5, true);
assert.equal(fit, 95); assert.equal(I.fitGrade(fit), "A");
const t = I.templatePitch("Glow Lash", "Lash studio", ["no website"], "JUST STARTING");
assert.ok(t.sms.length <= 160, t.sms);
assert.equal(I.detectCopyrightYear("<p>Copyright 2012 - 2025 Acme</p>"), 2025);
console.log("all intel tests passed");
