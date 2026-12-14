import { enforceRateLimit, RateLimitError } from "@/lib/prospecting/rate-limit";
import { ensureCoreSchema, hasModuleAccess } from "@/lib/core/db";
import {
  aiPitch, analyzeSiteHtml, buildEmailInsights, classifyStage, classifyWebsite,
  domainAge, fitGrade, guessOwnerEmails, stageFitScore, templatePitch, type SiteIntel,
} from "@/lib/prospecting/intel";

type Signals = {
  websiteExists: boolean;
  booking: boolean;
  contactForm: boolean;
  chat: boolean;
  sms: boolean;
  strongCta: boolean;
  facebook: boolean;
  instagram: boolean;
};

function rank(score: number) {
  if (score >= 90) return "CALL FIRST";
  if (score >= 80) return "HOT";
  if (score >= 60) return "HIGH POTENTIAL";
  if (score >= 40) return "RESEARCH";
  return "LOW";
}

function safeWebsite(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Unsupported website URL.");
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
  )
    throw new Error("Private network URLs are not allowed.");
  return url;
}

async function fetchPublicHtml(start: URL, signal?: AbortSignal) {
  let current = start;
  for (let redirects = 0; redirects < 4; redirects += 1) {
    const response = await fetch(current, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": "CyncroProspecting/1.0 (+public-website-analysis)" },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return null;
      current = safeWebsite(new URL(location, current).toString()) as URL;
      continue;
    }
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !contentType.includes("text/html")) return null;
    return { html: (await response.text()).slice(0, 500_000), url: current };
  }
  return null;
}

function discoverInternalPages(html: string, base: URL) {
  const links = html.match(/href=["'][^"']+["']/gi) || [];
  const preferred = /(contact|about|team|staff|leadership|company|location|support|book|appointment)/i;
  const pages: URL[] = [];
  for (const token of links) {
    const href = token.slice(6, -1).trim();
    if (!preferred.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (url.hostname !== base.hostname || !["http:", "https:"].includes(url.protocol)) continue;
      url.hash = "";
      if (!pages.some((item) => item.toString() === url.toString())) pages.push(url);
    } catch { /* Ignore malformed links. */ }
    if (pages.length >= 8) break;
  }
  return pages;
}

function decodePublicText(html: string) {
  return html
    .replace(/&#64;|&#x40;|\s*\[at\]\s*|\s*\(at\)\s*/gi, "@")
    .replace(/&#46;|&#x2e;|\s*\[dot\]\s*|\s*\(dot\)\s*/gi, ".")
    .replace(/&amp;/gi, "&");
}

function publicLeadership(html: string) {
  const people = new Set<string>();
  const scripts = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const kind = String(record["@type"] || "").toLowerCase();
    const role = String(record.jobTitle || "");
    const name = String(record.name || "").trim();
    if (kind === "person" && name && (!role || /(owner|founder|president|chief|director|manager|partner)/i.test(role))) {
      people.add(role ? `${name} — ${role}` : name);
    }
    Object.values(record).forEach(visit);
  };
  for (const script of scripts) {
    const json = script.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    try { visit(JSON.parse(json)); } catch { /* Ignore invalid structured data. */ }
  }
  return [...people].slice(0, 10);
}

export async function POST(request: Request) {
  try {
    enforceRateLimit(request, "website-analyze", 60, 60_000);
    await ensureCoreSchema();
    if (!(await hasModuleAccess(request, "prospecting")))
      return Response.json({ error: "Prospecting access is required." }, { status: 403 });
    const body = (await request.json()) as Record<string, unknown>;
    const businessName = String(body.businessName || "This business").slice(
      0,
      120,
    );
    const category = String(body.category || "business").slice(0, 80);
    const rating = Number(body.rating) || 0;
    const reviewCount = Math.max(Number(body.reviewCount) || 0, 0);
    const websiteKind = classifyWebsite(typeof body.website === "string" ? body.website : null);
    const website = websiteKind === "site" ? safeWebsite(body.website) : null;
    const sameNameCount = Math.max(1, Number(body.sameNameCount) || 1);
    let responseMs: number | null = null;
    let html = "";
    let rawHtml = "";
    let sourceUrl = website?.toString() || "";
    let websiteReachable = false;

    if (website) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const started = Date.now();
        const home = await fetchPublicHtml(website, controller.signal);
        responseMs = Date.now() - started;
        if (home) {
          const pages = [home];
          for (const pageUrl of discoverInternalPages(home.html, home.url)) {
            const page = await fetchPublicHtml(pageUrl, controller.signal);
            if (page) pages.push(page);
          }
          rawHtml = decodePublicText(pages.map((page) => page.html).join("\n")).slice(0, 2_500_000);
          html = rawHtml.toLowerCase();
          websiteReachable = true;
          sourceUrl = home.url.toString();
        }
      } finally {
        clearTimeout(timer);
      }
    }

    const has = (pattern: RegExp) => pattern.test(html);
    const foundEmails = (rawHtml.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).slice(0, 40);
    const extractedPhones = [...new Set((rawHtml.match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g) || [])
      .map((phone) => phone.trim()).slice(0, 12))];
    const socialUrls = [...new Set((rawHtml.match(/https?:\/\/(?:www\.)?(?:facebook|instagram|linkedin)\.com\/[^\s"'<>]+/gi) || [])
      .map((url) => url.replace(/&amp;.*/, "").replace(/[),.;]+$/, "")).slice(0, 12))];
    const signals: Signals = {
      websiteExists: Boolean(website && websiteReachable),
      booking: has(
        /calendly|acuityscheduling|booksy|mindbody|squareup\.com\/appointments|schedule (a|an|your)|book (a|an|your|now)|appointment/,
      ),
      contactForm: has(
        /<form\b|contact-form|wpforms|gravityforms|hubspot-form/,
      ),
      chat: has(
        /intercom|drift|tawk\.to|crisp\.chat|livechat|zendesk|chat-widget|chatbot/,
      ),
      sms: has(/sms:|text us|text message|text now|message us/),
      strongCta: has(
        /get started|get a quote|request (a )?(quote|consultation)|call now|book now|schedule now|free consultation/,
      ),
      facebook: has(/facebook\.com|fb\.com/),
      instagram: has(/instagram\.com/),
    };

    // ---- Website + contact intelligence ----
    const finalUrl = websiteReachable ? sourceUrl : null;
    const site = analyzeSiteHtml(rawHtml, finalUrl);
    const domain = website ? website.hostname.replace(/^www\./, "") : null;
    const leadership = publicLeadership(rawHtml);
    const age = websiteReachable ? await domainAge(domain) : { created: null, years: null };
    const emailInsights = await buildEmailInsights(foundEmails, guessOwnerEmails(leadership, domain), domain);
    const deliverable = emailInsights.filter((item) => !item.guessed && item.mx !== false);
    const intel: SiteIntel = {
      ...site,
      websiteKind: website && !websiteReachable ? "none" : websiteKind,
      domainCreated: age.created,
      domainAgeYears: age.years,
      responseMs,
    };
    if (websiteKind === "social" && typeof body.website === "string") {
      if (/facebook|fb\./i.test(body.website)) intel.socials.facebook ||= body.website;
      if (/instagram/i.test(body.website)) intel.socials.instagram ||= body.website;
    }
    const noTracking = !intel.pixels.metaPixel && !intel.pixels.googleAnalytics && !intel.pixels.googleTagManager;
    const { stage, stageReasons } = classifyStage({
      businessName,
      reviewCount,
      websiteKind: intel.websiteKind,
      corporateSignals: intel.corporateSignals,
      domainAgeYears: intel.domainAgeYears,
      sameNameCount,
    });

    let score = 18;
    const reasons: string[] = [];
    if (reviewCount >= 1000) {
      score += 24;
      reasons.push(`${reviewCount.toLocaleString()} reviews signal proven demand.`);
    } else if (reviewCount >= 300) {
      score += 19;
      reasons.push(`${reviewCount.toLocaleString()} reviews show strong market traction.`);
    } else if (reviewCount >= 75) {
      score += 13;
      reasons.push(`${reviewCount.toLocaleString()} reviews provide meaningful demand.`);
    } else if (reviewCount >= 20) {
      score += 7;
      reasons.push("Established local review activity.");
    }
    if (rating >= 4.5) {
      score += 8;
      reasons.push(`Strong ${rating.toFixed(1)}★ reputation.`);
    } else if (rating >= 4) score += 5;
    if (intel.websiteKind === "social") {
      score += 14;
      reasons.push("Uses a social page as its website — prime website build.");
    } else if (intel.websiteKind === "directory") {
      score += 10;
      reasons.push("Only a directory or free builder page — no real website.");
    } else if (signals.websiteExists) score += 6;
    else {
      score += 12;
      reasons.push("No website found — digital foundation opportunity.");
    }
    if (signals.websiteExists) {
      if (!signals.booking) { score += 10; reasons.push("No online booking path."); }
      if (!signals.contactForm) { score += 6; reasons.push("No contact form."); }
      if (!signals.chat) { score += 6; reasons.push("No website chat."); }
      if (!signals.sms) score += 4;
      if (!signals.strongCta) score += 4;
      if (noTracking) { score += 7; reasons.push("No Meta pixel or Google tracking — ads and attribution opportunity."); }
      if (intel.mobileFriendly === false) { score += 6; reasons.push("Website is not mobile-friendly."); }
      if (intel.outdated) { score += 5; reasons.push(`Website looks outdated (© ${intel.copyrightYear}).`); }
      if (intel.ssl === false) { score += 4; reasons.push("No SSL — browsers flag the site as not secure."); }
      if (responseMs != null && responseMs > 4000) { score += 3; reasons.push("Slow homepage load."); }
    }
    if (signals.facebook || signals.instagram || intel.socials.facebook || intel.socials.instagram) score += 3;
    if (deliverable.length) { score += 4; reasons.push("Reachable email found."); }
    if (stage === "CORPORATE") score -= 6; // longer sales cycle, gatekeepers
    score = Math.max(0, Math.min(score, 100));

    const gaps = [
      intel.websiteKind === "none" && "no website",
      intel.websiteKind === "social" && "a social page instead of a website",
      intel.websiteKind === "directory" && "no real website of its own",
      signals.websiteExists && !signals.booking && "no online booking",
      signals.websiteExists && noTracking && "no ad tracking installed",
      intel.mobileFriendly === false && "a site that isn't mobile-friendly",
      intel.outdated && "an outdated website",
      signals.websiteExists && !signals.chat && "no AI receptionist or chat",
      signals.websiteExists && !signals.sms && "no SMS follow-up",
    ].filter(Boolean) as string[];
    const solutions = [
      (intel.websiteKind !== "site" || intel.outdated || intel.mobileFriendly === false) && "Website Build",
      signals.websiteExists && !signals.chat && "AI Receptionist",
      !signals.booking && "Appointment Setter",
      noTracking && "Paid Ads + Tracking",
      !signals.sms && "SMS Follow-Up",
      "Cyncro CRM",
    ].filter(Boolean) as string[];
    const fit = stageFitScore(stage, intel, reviewCount, deliverable.length > 0);
    const pitch = await aiPitch(
      process.env.ANTHROPIC_API_KEY,
      { businessName, category, stage, rating, reviewCount, gaps, platform: intel.platform, recommended: solutions },
      templatePitch(businessName, category, gaps, stage),
    );

    return Response.json({
      score,
      rankLabel: rank(score),
      signals: {
        ...signals,
        intel: {
          ...intel,
          stage,
          stageReasons,
          stageFit: fit,
          grade: fitGrade(fit),
          emailInsights,
          pitch,
        },
      },
      reasons: reasons.slice(0, 7),
      whyCall: reviewCount
        ? `${businessName} has visible demand, but ${gaps[0] || "its follow-up path"} is leaving revenue on the table.`
        : `${businessName} is early — the right foundation now wins the account long-term.`,
      whatFound: gaps.length
        ? `${gaps.slice(0, 3).join(", ")}.`.replace(/^./, (c) => c.toUpperCase())
        : "Strong public conversion fundamentals; focus the call on speed-to-lead and CRM follow-up.",
      recommendedSolution: solutions.slice(0, 4).join(" + "),
      callOpener: pitch.callOpener,
      nextAction: deliverable.length
        ? `Call ${businessName}; if no answer, send the email to ${deliverable[0].email} and the SMS.`
        : `Call ${businessName}, confirm the decision-maker, then offer a 15-minute demo.`,
      emails: emailInsights.filter((item) => !item.guessed).map((item) => item.email),
      extractedPhones,
      leadership,
      sourceUrls: [sourceUrl, ...Object.values(intel.socials), ...socialUrls].filter((value, index, list) => value && list.indexOf(value) === index).slice(0, 15),
      lastExtractedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("prospecting.analyze.failed", error);
    if (error instanceof RateLimitError)
      return Response.json({ error: error.message }, { status: error.status });
    return Response.json(
      { error: "Website analysis could not be completed." },
      { status: 422 },
    );
  }
}
