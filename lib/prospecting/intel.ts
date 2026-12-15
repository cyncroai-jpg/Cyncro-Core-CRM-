// Cyncro Lead Intelligence — D7-style website + contact enrichment, plus
// business-stage ranking (Corporate / Small Business / Just Starting).
// Pure helpers are exported separately from network helpers so they can be unit tested.

export type BusinessStage = "CORPORATE" | "SMALL BUSINESS" | "JUST STARTING";

export type EmailInsight = {
  email: string;
  type: "personal" | "generic";
  onDomain: boolean;
  freeMail: boolean;
  mx: boolean | null; // null = not checked
  guessed: boolean;
};

export type SiteIntel = {
  websiteKind: "none" | "social" | "directory" | "site";
  platform: string | null;
  pixels: { metaPixel: boolean; googleAnalytics: boolean; googleAds: boolean; googleTagManager: boolean; tiktokPixel: boolean };
  mobileFriendly: boolean | null;
  ssl: boolean | null;
  copyrightYear: number | null;
  outdated: boolean;
  socials: Partial<Record<"facebook" | "instagram" | "linkedin" | "tiktok" | "youtube" | "x" | "yelp" | "google", string>>;
  multiLocation: boolean;
  corporateSignals: string[];
  domainCreated: string | null;
  domainAgeYears: number | null;
  responseMs: number | null;
};

const SOCIAL_HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)facebook\.com$|(^|\.)fb\.com$|(^|\.)fb\.me$/, "facebook"],
  [/(^|\.)instagram\.com$/, "instagram"],
  [/(^|\.)linkedin\.com$/, "linkedin"],
  [/(^|\.)tiktok\.com$/, "tiktok"],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, "youtube"],
  [/(^|\.)twitter\.com$|(^|\.)x\.com$/, "x"],
  [/(^|\.)linktr\.ee$|(^|\.)beacons\.ai$|(^|\.)linkin\.bio$/, "linkinbio"],
];
const DIRECTORY_HOSTS = /(^|\.)(yelp\.com|google\.com|business\.site|g\.page|nextdoor\.com|angi\.com|homeadvisor\.com|thumbtack\.com|vagaro\.com|booksy\.com|styleseat\.com|square\.site|wixsite\.com|godaddysites\.com|sites\.google\.com)$/;

export function classifyWebsite(url?: string | null): SiteIntel["websiteKind"] {
  if (!url) return "none";
  let host = "";
  try { host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase(); } catch { return "none"; }
  if (SOCIAL_HOSTS.some(([pattern]) => pattern.test(host))) return "social";
  if (DIRECTORY_HOSTS.test(host)) return "directory";
  return "site";
}

const PLATFORMS: Array<[RegExp, string]> = [
  [/leadconnectorhq|msgsndr\.com|highlevel|gohighlevel|\/_preview\/funnel|clickfunnels/i, "GoHighLevel / Funnel"],
  [/wp-content|wp-includes|wordpress/i, "WordPress"],
  [/static\.wixstatic\.com|wix\.com|_wixCIDX|x-wix/i, "Wix"],
  [/squarespace\.com|static1\.squarespace|sqs-block/i, "Squarespace"],
  [/cdn\.shopify\.com|shopify\.theme|myshopify\.com/i, "Shopify"],
  [/img1\.wsimg\.com|godaddy|websites\.godaddy/i, "GoDaddy Builder"],
  [/webflow\.(com|io)|w-webflow|data-wf-page/i, "Webflow"],
  [/framerusercontent|framer\.(com|website)/i, "Framer"],
  [/duda(mobile)?\.com|dmAlbum|irp\.cdn-website\.com/i, "Duda"],
  [/weebly\.com|editmysite\.com/i, "Weebly / Square"],
  [/jimdo/i, "Jimdo"],
  [/\/media\/jui\/|joomla/i, "Joomla"],
  [/drupal-settings-json|\/sites\/default\/files/i, "Drupal"],
  [/lovable\.(app|dev)|gptengineer/i, "Lovable"],
  [/__next_data__|\/_next\/static/i, "Next.js (custom)"],
];

export function detectPlatform(html: string): string | null {
  for (const [pattern, name] of PLATFORMS) if (pattern.test(html)) return name;
  return html.trim() ? "Custom / Unknown" : null;
}

export function detectPixels(html: string): SiteIntel["pixels"] {
  return {
    metaPixel: /connect\.facebook\.net\/[^"']*fbevents\.js|fbq\(\s*['"]init/i.test(html),
    googleAnalytics: /googletagmanager\.com\/gtag\/js\?id=G-|google-analytics\.com\/(analytics|ga)\.js|gtag\(\s*['"]config['"]\s*,\s*['"]G-/i.test(html),
    googleAds: /gtag\(\s*['"]config['"]\s*,\s*['"]AW-|googleadservices\.com|\/gtag\/js\?id=AW-/i.test(html),
    googleTagManager: /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,}/i.test(html),
    tiktokPixel: /analytics\.tiktok\.com|ttq\.load/i.test(html),
  };
}

export function detectCopyrightYear(html: string): number | null {
  const text = html.replace(/<[^>]+>/g, " ");
  const years: number[] = [];
  for (const match of text.matchAll(/(?:©|&copy;|copyright)\s*(?:[^0-9]{0,40})?((?:19|20)\d{2})(?:\s*[-–]\s*((?:19|20)\d{2}))?/gi)) {
    years.push(Number(match[2] || match[1]));
  }
  const now = new Date().getUTCFullYear();
  const valid = years.filter((year) => year >= 1995 && year <= now + 1);
  return valid.length ? Math.max(...valid) : null;
}

export function extractSocials(html: string): SiteIntel["socials"] {
  const socials: SiteIntel["socials"] = {};
  const urls = html.match(/https?:\/\/[^\s"'<>()]+/gi) || [];
  for (const raw of urls) {
    const url = raw.replace(/&amp;.*/, "").replace(/[),.;\\]+$/, "");
    let host = "";
    let path = "";
    try { const parsed = new URL(url); host = parsed.hostname.toLowerCase(); path = parsed.pathname; } catch { continue; }
    if (/sharer|share\?|intent\/|plugins\/|\/tr\?|dialog\//i.test(url) || path === "/" || !path) continue;
    const pick = (key: keyof SiteIntel["socials"]) => { if (!socials[key]) socials[key] = url; };
    if (/(^|\.)facebook\.com$/.test(host)) pick("facebook");
    else if (/(^|\.)instagram\.com$/.test(host)) pick("instagram");
    else if (/(^|\.)linkedin\.com$/.test(host)) pick("linkedin");
    else if (/(^|\.)tiktok\.com$/.test(host)) pick("tiktok");
    else if (/(^|\.)youtube\.com$/.test(host)) pick("youtube");
    else if (/(^|\.)(twitter|x)\.com$/.test(host)) pick("x");
    else if (/(^|\.)yelp\.com$/.test(host) && path.startsWith("/biz/")) pick("yelp");
    else if (/(^|\.)(g\.page|maps\.app\.goo\.gl)$/.test(host) || (/google\.com$/.test(host) && path.startsWith("/maps/place"))) pick("google");
  }
  return socials;
}

const CORPORATE_PATTERNS: Array<[RegExp, string]> = [
  [/\b(our|all|find a|view all|\d{2,} ) ?locations\b|location finder|store locator|find a location/i, "Multiple locations"],
  [/\bfranchis(e|ing) (opportunit|inquir|info)|own a franchise|become a franchisee/i, "Franchise system"],
  [/\binvestor relations\b|\bNYSE\b|\bNASDAQ\b|\bshareholders?\b/i, "Public company"],
  [/\bcareers?\b.{0,40}\b(open positions|join our team|apply now)/i, "Hiring at scale"],
  [/\bheadquarter(s|ed)\b|\bcorporate office\b/i, "Corporate HQ"],
  [/\bnationwide\b|\bacross the (u\.?s\.?|country)\b|\bin \d{2,} states\b/i, "Nationwide footprint"],
];

export function detectCorporateSignals(html: string): string[] {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
  return CORPORATE_PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);
}

const KNOWN_CHAINS = /\b(starbucks|mcdonald|subway|great clips|supercuts|sport clips|planet fitness|anytime fitness|orangetheory|massage envy|hand ?& ?stone|european wax|aspen dental|heartland dental|smile direct|mr\.? rooter|roto-rooter|one hour heating|aire serv|servpro|stanley steemer|two men and a truck|re\/?max|keller williams|coldwell banker|century 21|sherwin|home depot|lowe'?s|walmart|target|cvs|walgreens|autozone|jiffy lube|valvoline|midas|meineke|firestone|goodyear|h&r block|jackson hewitt|state farm|allstate|geico|edward jones|ups store|fedex|the joint|ulta|sally beauty|regis|fantastic sams|cost cutters|benihana|chick-fil-a|dunkin|domino|pizza hut|papa john|wingstop|taco bell|wendy|burger king|kfc|chipotle|panera|jersey mike|firehouse subs|jimmy john|marriott|hilton|hyatt|holiday inn|best western|enterprise|hertz|avis)\b/i;

export function isKnownChain(name: string) {
  return KNOWN_CHAINS.test(name);
}

const FREE_MAIL = /@(gmail|yahoo|hotmail|outlook|aol|icloud|me|live|msn|comcast|att|bellsouth|protonmail|ymail)\.(com|net)$/i;
const GENERIC_LOCAL = /^(info|contact|hello|hi|support|sales|admin|office|team|service|services|help|booking|bookings|appointments?|reservations?|enquiries|inquiries|mail|marketing|billing|accounts|frontdesk|reception|customerservice|noreply|no-reply|webmaster|careers|jobs|hr)$/i;
const JUNK_EMAIL = /\.(png|jpe?g|gif|svg|webp|css|js)$|example\.|sentry|wixpress|cloudflare|domain\.com|yourdomain|email\.com$|@sentry|@2x|godaddy\.com$|squarespace\.com$|wix\.com$/i;

export function cleanEmails(emails: string[]): string[] {
  return [...new Set(emails.map((email) => email.toLowerCase().replace(/^mailto:/, "").replace(/[.,;:]+$/, "")))]
    .filter((email) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) && !JUNK_EMAIL.test(email) && email.length < 80);
}

export function classifyEmail(email: string, domain?: string | null): Omit<EmailInsight, "mx" | "guessed"> {
  const [local, host = ""] = email.split("@");
  const bareDomain = (domain || "").replace(/^www\./, "");
  return {
    email,
    type: GENERIC_LOCAL.test(local) ? "generic" : "personal",
    onDomain: Boolean(bareDomain) && (host === bareDomain || host.endsWith(`.${bareDomain}`)),
    freeMail: FREE_MAIL.test(email),
  };
}

/** Owner email guesses from a leadership line like "Jane Smith — Owner". Marked guessed, never presented as verified. */
export function guessOwnerEmails(leadership: string[], domain?: string | null): string[] {
  if (!domain) return [];
  const bare = domain.replace(/^www\./, "");
  const guesses: string[] = [];
  for (const line of leadership.slice(0, 2)) {
    const name = line.split(/—|-|,/)[0].trim().toLowerCase().replace(/[^a-z ]/g, "");
    const [first, ...rest] = name.split(/\s+/).filter(Boolean);
    const last = rest[rest.length - 1];
    if (!first) continue;
    guesses.push(`${first}@${bare}`);
    if (last) guesses.push(`${first}.${last}@${bare}`, `${first[0]}${last}@${bare}`);
  }
  return [...new Set(guesses)].slice(0, 6);
}

/**
 * Business stage classification.
 * CORPORATE: known chain, multi-location/franchise/public signals, or very high review volume with corporate signals.
 * JUST STARTING: few reviews, young domain, recent copyright with tiny footprint, or no/social-only web presence with low reviews.
 * SMALL BUSINESS: everything in between.
 */
export function classifyStage(input: {
  businessName: string;
  reviewCount: number;
  websiteKind: SiteIntel["websiteKind"];
  corporateSignals: string[];
  domainAgeYears: number | null;
  sameNameCount?: number;
}): { stage: BusinessStage; stageReasons: string[] } {
  const reasons: string[] = [];
  const corporate =
    isKnownChain(input.businessName) ||
    (input.sameNameCount ?? 1) >= 3 ||
    input.corporateSignals.length >= 2 ||
    (input.corporateSignals.length >= 1 && input.reviewCount >= 500);
  if (corporate) {
    if (isKnownChain(input.businessName)) reasons.push("Recognized national brand / franchise");
    if ((input.sameNameCount ?? 1) >= 3) reasons.push(`${input.sameNameCount} locations found under this name`);
    reasons.push(...input.corporateSignals);
    return { stage: "CORPORATE", stageReasons: [...new Set(reasons)].slice(0, 4) };
  }
  let newScore = 0;
  if (input.reviewCount < 10) { newScore += 2; reasons.push(`Only ${input.reviewCount} reviews so far`); }
  else if (input.reviewCount < 25) { newScore += 1; reasons.push(`Early review base (${input.reviewCount})`); }
  if (input.domainAgeYears != null && input.domainAgeYears < 1.5) { newScore += 2; reasons.push("Website domain registered recently"); }
  if (input.websiteKind === "none" || input.websiteKind === "social") { newScore += 1; reasons.push(input.websiteKind === "none" ? "No website yet" : "Runs off a social page instead of a website"); }
  if (newScore >= 3 || (input.reviewCount < 10 && newScore >= 2)) return { stage: "JUST STARTING", stageReasons: reasons.slice(0, 4) };
  return { stage: "SMALL BUSINESS", stageReasons: [`Established local business (${input.reviewCount} reviews)`] };
}

/** Stage-specific fit score: how good a Cyncro lead this is for its tier. */
export function stageFitScore(stage: BusinessStage, intel: Pick<SiteIntel, "websiteKind" | "pixels" | "mobileFriendly" | "outdated">, reviewCount: number, hasEmail: boolean) {
  const noTracking = !intel.pixels.metaPixel && !intel.pixels.googleAnalytics && !intel.pixels.googleTagManager;
  let fit = 40;
  if (stage === "JUST STARTING") {
    if (intel.websiteKind === "none" || intel.websiteKind === "social" || intel.websiteKind === "directory") fit += 30;
    if (noTracking) fit += 10;
    if (reviewCount >= 3) fit += 5; // real, active business
    if (hasEmail) fit += 10;
  } else if (stage === "SMALL BUSINESS") {
    if (intel.websiteKind !== "site") fit += 20;
    if (intel.outdated || intel.mobileFriendly === false) fit += 15;
    if (noTracking) fit += 10;
    if (reviewCount >= 50) fit += 10;
    if (hasEmail) fit += 5;
  } else {
    if (noTracking) fit += 15;
    if (intel.mobileFriendly === false || intel.outdated) fit += 10;
    if (reviewCount >= 200) fit += 15;
    if (hasEmail) fit += 10;
    fit -= 5; // longer sales cycle
  }
  return Math.max(0, Math.min(100, fit));
}

export function fitGrade(score: number) {
  return score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : "D";
}

export function analyzeSiteHtml(rawHtml: string, finalUrl: string | null): Omit<SiteIntel, "websiteKind" | "domainCreated" | "domainAgeYears" | "responseMs"> {
  const html = rawHtml || "";
  const copyrightYear = html ? detectCopyrightYear(html) : null;
  const corporateSignals = html ? detectCorporateSignals(html) : [];
  return {
    platform: html ? detectPlatform(html) : null,
    pixels: detectPixels(html),
    mobileFriendly: html ? /<meta[^>]+name=["']viewport["'][^>]*width=device-width/i.test(html) : null,
    ssl: finalUrl ? finalUrl.startsWith("https://") : null,
    copyrightYear,
    outdated: copyrightYear != null && copyrightYear < new Date().getUTCFullYear() - 2,
    socials: extractSocials(html),
    multiLocation: corporateSignals.includes("Multiple locations"),
    corporateSignals,
  };
}

// ---------- Network helpers (Workers-compatible fetch) ----------

const mxCache = new Map<string, boolean>();
export async function hasMx(host: string): Promise<boolean | null> {
  if (mxCache.has(host)) return mxCache.get(host)!;
  try {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=MX`, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { Status?: number; Answer?: Array<{ type: number }> };
    const ok = data.Status === 0 && Boolean(data.Answer?.some((answer) => answer.type === 15));
    mxCache.set(host, ok);
    return ok;
  } catch {
    return null;
  }
}

export async function buildEmailInsights(found: string[], guesses: string[], domain?: string | null): Promise<EmailInsight[]> {
  const all = [
    ...cleanEmails(found).map((email) => ({ email, guessed: false })),
    ...cleanEmails(guesses).filter((email) => !found.includes(email)).map((email) => ({ email, guessed: true })),
  ].slice(0, 15);
  const hosts = [...new Set(all.map((item) => item.email.split("@")[1]))];
  const mxByHost = new Map(await Promise.all(hosts.map(async (host) => [host, await hasMx(host)] as const)));
  const insights = all.map(({ email, guessed }) => ({ ...classifyEmail(email, domain), mx: mxByHost.get(email.split("@")[1]) ?? null, guessed }));
  // Best first: real > guessed, on-domain personal > on-domain generic > other
  const rank = (item: EmailInsight) => (item.guessed ? 10 : 0) + (item.mx === false ? 20 : 0) + (item.onDomain ? 0 : 3) + (item.type === "personal" ? 0 : 1);
  return insights.sort((a, b) => rank(a) - rank(b));
}

export async function domainAge(domain?: string | null): Promise<{ created: string | null; years: number | null }> {
  if (!domain) return { created: null, years: null };
  try {
    const response = await fetch(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { signal: AbortSignal.timeout(5_000), headers: { Accept: "application/rdap+json" } });
    if (!response.ok) return { created: null, years: null };
    const data = (await response.json()) as { events?: Array<{ eventAction?: string; eventDate?: string }> };
    const created = data.events?.find((event) => event.eventAction === "registration")?.eventDate || null;
    if (!created) return { created: null, years: null };
    const years = (Date.now() - new Date(created).getTime()) / (365.25 * 24 * 3600 * 1000);
    return { created, years: Math.round(years * 10) / 10 };
  } catch {
    return { created: null, years: null };
  }
}

// ---------- AI pitch (optional, Claude) ----------

export type Pitch = { callOpener: string; emailSubject: string; emailBody: string; sms: string; aiWritten: boolean };

export function templatePitch(name: string, category: string, gaps: string[], stage: BusinessStage, from = "Cyncro Media"): Pitch {
  const gapLine = gaps.length ? gaps.slice(0, 2).join(" and ") : "a few spots where leads slip through";
  const stageLine = stage === "JUST STARTING" ? "Congrats on getting started" : stage === "CORPORATE" ? "I work with multi-location teams" : "I work with local businesses";
  return {
    callOpener: `Hi, this is [your name] with ${from}. ${stageLine}. I was looking at ${name} and noticed ${gapLine}. Do you have two minutes?`,
    emailSubject: `Quick idea for ${name}`,
    emailBody: `Hi there,\n\n${stageLine}. I took a look at ${name}'s online presence and noticed ${gapLine}. For ${category.toLowerCase()} businesses, fixing that usually means more booked customers without more front-desk work.\n\nCould I show you a 15-minute walkthrough this week?\n\n${from}`,
    sms: `Hi! It's ${from}. Noticed ${name} has ${gapLine}. Mind if I send a free 2-min video on how to fix it?`,
    aiWritten: false,
  };
}

export async function aiPitch(apiKey: string | undefined, facts: Record<string, unknown>, fallback: Pitch, options: { baseUrl?: string; model?: string } = {}): Promise<Pitch> {
  if (!apiKey) return fallback;
  try {
    const base = (options.baseUrl || "https://api.anthropic.com").replace(/\/$/, "");
    const response = await fetch(`${base}/v1/messages`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: options.model || "claude-sonnet-5-5",
        max_tokens: 700,
        system: `You write short, specific cold outreach for ${String(facts.from || "Cyncro Media")}, a digital agency (websites, AI receptionists, appointment setters, SMS follow-up, paid ads, CRM). Use only the facts given; never invent numbers or claims. Friendly, direct, no hype. Reply with JSON only: {\"callOpener\":string,\"emailSubject\":string,\"emailBody\":string,\"sms\":string}. SMS under 160 characters. Email under 110 words.`,
        messages: [{ role: "user", content: JSON.stringify(facts) }],
      }),
    });
    if (!response.ok) return fallback;
    const data = (await response.json()) as { content?: Array<{ type: string; text?: string }> };
    const textOut = data.content?.find((part) => part.type === "text")?.text || "";
    const json = JSON.parse(textOut.slice(textOut.indexOf("{"), textOut.lastIndexOf("}") + 1)) as Partial<Pitch>;
    if (!json.callOpener || !json.emailBody || !json.sms) return fallback;
    return { callOpener: json.callOpener, emailSubject: json.emailSubject || fallback.emailSubject, emailBody: json.emailBody, sms: json.sms.slice(0, 320), aiWritten: true };
  } catch {
    return fallback;
  }
}
