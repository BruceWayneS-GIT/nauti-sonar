import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';
import crypto from 'crypto';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Normalize a URL for deduplication.
 *
 * Collapses the variants that otherwise produce different hashes for what is
 * really the same page: protocol, `www.` prefix, host casing, trailing slash,
 * fragments, tracking params, and query-parameter order.
 */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';

    // Remove common tracking params
    const trackingParams = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'ref'];
    trackingParams.forEach((p) => u.searchParams.delete(p));

    // Sort remaining params so ?a=1&b=2 and ?b=2&a=1 hash identically
    u.searchParams.sort();

    // http and https serve the same article — treat them as one
    u.protocol = 'https:';

    // Lowercase host and drop the www. prefix
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');

    // Remove trailing slash
    let normalized = u.toString();
    if (normalized.endsWith('/')) {
      normalized = normalized.slice(0, -1);
    }
    return normalized;
  } catch {
    return url;
  }
}

/**
 * True only for LinkedIn person (/in/) or company (/company/) pages.
 * Share buttons, feed posts and login links all return false.
 */
export function isLinkedinProfileUrl(url: string): boolean {
  return normalizeLinkedinUrl(url) !== null;
}

/**
 * Reduce a LinkedIn URL to a stable identity key, e.g.
 *   https://www.linkedin.com/in/Jane-Doe-123/?trk=abc  ->  linkedin.com/in/jane-doe-123
 *   https://uk.linkedin.com/company/Acme               ->  linkedin.com/company/acme
 *
 * Only profile (/in/) and company (/company/) URLs get a key — a shared link
 * to a post or feed identifies no one, so it must never trigger dedup.
 * Returns null for anything else.
 */
export function normalizeLinkedinUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)linkedin\.com$/.test(u.hostname.toLowerCase())) return null;

    // Drop any subdomain (www., uk., etc) — same profile either way
    const path = u.pathname.toLowerCase().replace(/\/+$/, '');
    const match = path.match(/^\/(in|company)\/([^/]+)/);
    if (!match) return null;

    return `linkedin.com/${match[1]}/${match[2]}`.slice(0, 255);
  } catch {
    return null;
  }
}

/**
 * True when a LinkedIn URL is the article author's own profile.
 *
 * A byline's LinkedIn is the journalist or editor who wrote the piece, not
 * the client being featured, so it must never count as a lead to contact.
 *
 * Matching requires every part of the author's name to appear in the profile
 * slug, and at least two name parts — a single common first name matching is
 * too weak, and wrongly archiving a real lead is worse than keeping a stray
 * byline. LinkedIn's numeric suffixes (jane-doe-8a12b3) are ignored.
 */
export function isAuthorLinkedinUrl(url: string, author: string | null | undefined): boolean {
  if (!author) return false;

  const key = normalizeLinkedinUrl(url);
  if (!key) return false;

  // Personal brand pages count too: "Ivan Misner" -> company/ivanmisner
  const slug = key.replace(/^linkedin\.com\/(in|company)\//, '');
  const slugTokens = new Set(slug.split('-').filter((t) => /^[a-z]{2,}$/.test(t)));

  // Post-nominals are part of the byline but never part of the profile slug,
  // e.g. "Portia Asli, P.Eng., MBA" -> in/portiaasli
  const CREDENTIALS = new Set([
    'phd', 'mba', 'md', 'cpa', 'cfa', 'esq', 'jr', 'sr', 'ii', 'iii', 'iv',
    'eng', 'pe', 'rn', 'dds', 'do', 'jd', 'msc', 'bsc', 'ma', 'ba', 'cepa',
  ]);

  const nameTokens = author
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !CREDENTIALS.has(t));

  if (nameTokens.length < 2) return false;

  // Hyphenated slug: madeline-garfinkle
  if (nameTokens.every((t) => slugTokens.has(t))) return true;

  const slugFlat = slug.replace(/[^a-z]/g, '');

  // Name parts in order, with anything allowed between them. Catches the
  // middle initials people put in handles — "Andrew Walker" ->
  // andrewjwalker, "Ryan Wong" -> ryanhywong — which a plain concatenated
  // comparison cannot see.
  if (containsInOrder(slugFlat, nameTokens)) return true;

  // Surname-first handles: "Amine Rahal" -> rahalamine
  if (containsInOrder(slugFlat, [...nameTokens].reverse())) return true;

  // A distinctive surname alone is enough: "Max Faldin" -> faldin,
  // "Mykola Srebniuk" -> srebniuk. Deliberately skips the first name, since
  // a common given name would otherwise match unrelated people.
  return nameTokens
    .slice(1)
    .some((t) => t.length >= 6 && slugFlat.includes(t));
}

/** True if every part appears in the string, in order, gaps allowed. */
function containsInOrder(haystack: string, parts: string[]): boolean {
  let from = 0;
  for (const part of parts) {
    const at = haystack.indexOf(part, from);
    if (at === -1) return false;
    from = at + part.length;
  }
  return true;
}

/** Create a hash of a normalized URL for fast dedup lookups */
export function hashUrl(url: string): string {
  const normalized = normalizeUrl(url);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

/** Extract all email addresses from a string */
// Domains that only ever appear in sample markup and placeholder copy.
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'example.co.uk',
  'domain.com', 'yourdomain.com', 'yoursite.com', 'email.com',
  'test.com', 'sentry.io', 'wordpress.org',
]);

export function extractEmails(text: string): string[] {
  // TLD capped: unbounded, it swallows whatever follows when HTML text nodes
  // run together with no whitespace between them.
  const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,24}/g;
  const matches = text.match(emailRegex) || [];

  const cleaned = matches.map((raw) => {
    // "cbjrick@calbizjournal.comEducation" — the capital is where the next
    // text node started, so the address ends just before it.
    const trimmed = raw.replace(/^(.*@[a-zA-Z0-9.\-]+\.[a-z]{2,})[A-Z].*$/, '$1');
    return trimmed.toLowerCase();
  });

  return [...new Set(cleaned)].filter((email) => {
    const domain = email.split('@')[1];
    return Boolean(domain) && !PLACEHOLDER_EMAIL_DOMAINS.has(domain);
  });
}

/** Normalize an email address */
export function normalizeEmail(email: string): string {
  return email.toLowerCase().trim();
}

/** Check if a URL is likely a contact-related page */
export function isContactRelatedUrl(url: string): boolean {
  const contactPatterns = [
    /\/contact/i,
    /\/about/i,
    /\/team/i,
    /\/staff/i,
    /\/editorial/i,
    /\/advertise/i,
    /\/write-for-us/i,
    /\/contribute/i,
    /\/leadership/i,
    /\/imprint/i,
    /\/author/i,
    /\/people/i,
    /\/masthead/i,
  ];
  return contactPatterns.some((p) => p.test(url));
}

/** Check if a URL looks like an article (not a category/tag/archive page) */
export function isLikelyArticleUrl(url: string): boolean {
  const excludePatterns = [
    /\/category\//i,
    /\/tag\//i,
    /\/page\/\d+/i,
    /\/author\//i,
    /\/archive\//i,
    /\/wp-content\//i,
    /\/wp-admin\//i,
    /\/feed\//i,
    /\.(jpg|jpeg|png|gif|svg|css|js|pdf|xml)$/i,
    /^[^?]*\?.*p=$/i,
  ];
  return !excludePatterns.some((p) => p.test(url));
}

/** Check if two URLs are on the same domain */
export function isSameDomain(url1: string, url2: string): boolean {
  try {
    const a = new URL(url1);
    const b = new URL(url2);
    return a.hostname === b.hostname;
  } catch {
    return false;
  }
}

/** Filter out common non-personal email patterns */
export function classifyEmail(email: string): 'personal' | 'editorial' | 'generic' {
  const genericPrefixes = ['info@', 'contact@', 'hello@', 'support@', 'admin@', 'help@', 'sales@', 'noreply@', 'no-reply@', 'webmaster@'];
  const editorialPrefixes = ['editor@', 'editorial@', 'news@', 'press@', 'media@', 'pr@', 'tips@', 'submissions@', 'contribute@'];

  const lower = email.toLowerCase();
  if (genericPrefixes.some((p) => lower.startsWith(p))) return 'generic';
  if (editorialPrefixes.some((p) => lower.startsWith(p))) return 'editorial';
  return 'personal';
}

/** Format a date for display */
export function formatDate(date: Date | string | null): string {
  if (!date) return '—';
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Format relative time */
export function timeAgo(date: Date | string): string {
  const now = new Date();
  const d = typeof date === 'string' ? new Date(date) : date;
  const seconds = Math.floor((now.getTime() - d.getTime()) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return formatDate(d);
}
