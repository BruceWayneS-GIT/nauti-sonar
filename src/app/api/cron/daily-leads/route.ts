import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { isLinkedinProfileUrl, isAuthorLinkedinUrl, normalizeLinkedinUrl } from '@/lib/utils';

export const maxDuration = 300;

const DEFAULT_COUNT = 20;
const DEFAULT_ASSIGNEE = 'jake@nautilusmarketing.digital';

// Marks the history rows this job writes, so a second run on the same day can
// recognise its own work and refuse to hand out another batch.
const DIGEST_NOTE = 'Assigned by the daily Slack lead digest';
// Suffixed onto the note so company-page leads can be counted over a week
// without re-deriving which profile was chosen at the time.
const COMPANY_SUFFIX = ' (company page)';

// LinkedIn allows far fewer outreach messages to company pages than to
// personal profiles, so these are rationed weekly rather than daily.
const WEEKLY_COMPANY_LIMIT = Number(process.env.WEEKLY_COMPANY_LEAD_LIMIT) || 10;

const isCompanyPage = (profileKey: string) => profileKey.startsWith('linkedin.com/company/');

// Candidates are scanned in pages rather than loaded wholesale — most of the
// NEW backlog may have no contactable LinkedIn, and the table is large.
const SCAN_PAGE = 200;
const MAX_SCAN = 2000;

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** Bare domain of a source's rootUrl, for spotting the publication's own addresses. */
function sourceDomain(rootUrl: string | undefined): string | null {
  if (!rootUrl) return null;
  try {
    return new URL(rootUrl.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

type Lead = {
  id: string;
  title: string;
  url: string;
  source: string;
  linkedin: string;
  email: string | null;
  /** A company page rather than a person — rationed, and worth flagging. */
  company: boolean;
};

// Rotated by day so the digest does not read like the same robot every
// morning. Picked deterministically rather than at random, so a re-run on the
// same day says the same thing.
const GREETINGS = [
  'I did the boring part. The charming part is all yours.',
  '20 strangers who have no idea you are about to improve their week.',
  'Found these while you were asleep. No need to thank me. But you could.',
  'Warm from the crawler. Mind the LinkedIn.',
  'I scraped, you schmooze. Seems a fair split.',
  'Counted them twice. Still this many. Your move.',
  'Fresh leads, zero small talk included. Small talk sold separately.',
  'Coffee first, then clicking. I do not judge the order.',
];

// Genuine trivia, not invented — it is going out under the company's name
// every morning. Only shown when the assignee is actually called Jake.
const JAKE_FACTS = [
  'Jake is short for Jacob, from the Hebrew Ya\u2019aqov \u2014 "heel-holder". Genesis has him gripping his twin\u2019s heel on the way out.',
  'Jacob was the most popular boys\u2019 name in the US for fourteen straight years, 1999 to 2012.',
  'In 1920s American slang "everything\u2019s jake" meant everything\u2019s fine. You are, definitionally, fine.',
  'In Tudor English a "jakes" was an outhouse. Shakespeare used it. Make of that what you will.',
  'Jacob and James are the same name \u2014 both descend from the Latin Iacobus.',
  'The "Jake brake" on a lorry is named after Jacobs Vehicle Systems, not a man called Jake.',
  'The Jacobites took their name from Jacobus, the Latin for James. A whole rebellion, named after a Jake.',
  'Jacob\u2019s Ladder is a biblical dream, a flowering plant, and a folk toy. Busy name.',
];

/** Deterministic day index, so a re-run on the same day says the same thing. */
function dayOfYear(): number {
  const start = new Date(new Date().getFullYear(), 0, 0);
  return Math.floor((Date.now() - start.getTime()) / 86400000);
}

function greetingForToday(): string {
  return GREETINGS[dayOfYear() % GREETINGS.length];
}

/** Offset from the greeting so the same pairing does not recur. */
function nameFactForToday(assignee: string): string | null {
  if (!/\bjake\b/i.test(assignee)) return null;
  return JAKE_FACTS[(dayOfYear() + 3) % JAKE_FACTS.length];
}

/**
 * Slack message: a header, an @-mention with the day's greeting, then one
 * section per lead — well inside the 50-block cap.
 *
 * The mention has to live in an mrkdwn section: header blocks are plain_text
 * and render `<@U…>` literally instead of pinging anyone.
 */
function buildSlackMessage(leads: Lead[], assignee: string) {
  const mentionId = process.env.SLACK_MENTION_USER_ID;
  const who = mentionId ? `<@${mentionId}>` : assignee;

  return {
    text: `${who} — ${leads.length} new leads`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${leads.length} fresh leads 🎯`, emoji: true },
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `${who} ${greetingForToday()}` },
      },
      ...(nameFactForToday(assignee)
        ? [
            {
              type: 'context',
              elements: [
                { type: 'mrkdwn', text: `:bulb: *Today\u2019s Jake fact:* ${nameFactForToday(assignee)}` },
              ],
            },
          ]
        : []),
      ...leads.map((lead) => {
        const lines = [
          `*<${lead.url}|${lead.title.replace(/[<>&]/g, '').slice(0, 150)}>*`,
          `${lead.source}  ·  <https://${lead.linkedin}|${lead.linkedin}>` +
            (lead.company ? '  :office:  _company page_' : ''),
        ];
        if (lead.email) lines.push(`:email: ${lead.email}`);
        return { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } };
      }),
    ],
  };
}


type SlackMessage = ReturnType<typeof buildSlackMessage>;
type Delivery = { ok: true } | { ok: false; error: string; status: number };

/**
 * Deliver via a bot token if one is configured, otherwise an incoming webhook.
 *
 * A bot token is preferred when present because it is not tied to a single
 * channel, but it must be invited to a private channel first.
 */
async function postToSlack(message: SlackMessage): Promise<Delivery> {
  const botToken = process.env.SLACK_BOT_TOKEN;
  const channel = process.env.SLACK_CHANNEL;
  const webhook = process.env.SLACK_WEBHOOK_URL;

  if (botToken && channel) {
    try {
      const res = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Authorization: `Bearer ${botToken}`,
        },
        body: JSON.stringify({ channel, ...message }),
        signal: AbortSignal.timeout(15000),
      });

      // chat.postMessage answers 200 even when it refuses, so the body is what
      // actually says whether the message landed.
      const body = (await res.json()) as { ok?: boolean; error?: string };
      if (!body.ok) {
        const hint =
          body.error === 'not_in_channel'
            ? ` — invite the app to ${channel} with: /invite @Nauti Sonar`
            : body.error === 'channel_not_found'
              ? ` — check SLACK_CHANNEL; for a private channel use its ID, not the name`
              : body.error === 'missing_scope'
                ? ' — add the chat:write scope under OAuth & Permissions, then reinstall'
                : '';
        return { ok: false, error: `Slack refused the message: ${body.error}${hint}`, status: 502 };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Could not reach Slack: ${msg}`, status: 502 };
    }
  }

  if (webhook) {
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const text = await res.text();
        return {
          ok: false,
          error: `Slack rejected the message: HTTP ${res.status} ${text.slice(0, 200)}`,
          status: 502,
        };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Could not reach Slack: ${msg}`, status: 502 };
    }
  }

  return {
    ok: false,
    error: 'No Slack delivery configured. Set SLACK_BOT_TOKEN + SLACK_CHANNEL, or SLACK_WEBHOOK_URL.',
    status: 500,
  };
}

/**
 * GET /api/cron/daily-leads[?secret=CRON_SECRET][&dryRun=true]
 *
 * Picks the oldest unworked articles that have a genuine third-party LinkedIn
 * profile, posts them to Slack, and assigns them to the configured user,
 * moving each NEW -> READY.
 *
 * Deliberately does NOT mark them SENT: that fires the Supabase mirrors and
 * would record 20 "Contacted" rows a day before anyone has been contacted.
 * READY means assigned and ready to pitch; the assignee marks SENT when they
 * actually reach out, and the mirror then carries their name as rep/member.
 *
 * Exempt from session auth via proxy.ts — set CRON_SECRET to require a secret.
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && request.nextUrl.searchParams.get('secret') !== cronSecret) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const dryRun = request.nextUrl.searchParams.get('dryRun') === 'true';
  const assigneeEmail = process.env.LEAD_ASSIGNEE_EMAIL || DEFAULT_ASSIGNEE;
  const count = Number(process.env.DAILY_LEAD_COUNT) || DEFAULT_COUNT;

  const assignee = await prisma.user.findUnique({ where: { email: assigneeEmail } });
  if (!assignee) {
    return NextResponse.json(
      { error: `No user with email ${assigneeEmail}. Run /api/users/seed first.` },
      { status: 400 },
    );
  }

  // Already delivered today? Plesk retries and manual triggers must not hand
  // out a second batch.
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  const deliveredToday = await prisma.articleStatusHistory.count({
    where: { note: { startsWith: DIGEST_NOTE }, createdAt: { gte: startOfDay } },
  });
  // Top up rather than repeat: if an earlier run managed only part of the
  // quota, a retry should deliver the balance, never a second full batch.
  const target = dryRun ? count : count - deliveredToday;
  if (target <= 0) {
    return NextResponse.json({
      skipped: true,
      reason: `${deliveredToday} leads already delivered today`,
    });
  }

  // How much of the weekly company-page ration is left. Rolling seven days,
  // not a calendar week, so the limit holds however the schedule shifts.
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const companySentThisWeek = await prisma.articleStatusHistory.count({
    where: { note: { contains: COMPANY_SUFFIX }, createdAt: { gte: weekAgo } },
  });
  let companyAllowance = Math.max(0, WEEKLY_COMPANY_LIMIT - companySentThisWeek);

  // Profiles that are not contactable: publisher footer links, and bylines
  // identified by recurring across one author's articles.
  const ignoredRows = await prisma.articleLinkedin.findMany({
    where: { ignored: true },
    select: { linkedinUrl: true },
  });
  const ignoredProfiles = new Set(ignoredRows.map((r) => r.linkedinUrl));

  const leads: Lead[] = [];
  let scanned = 0;

  while (leads.length < target && scanned < MAX_SCAN) {
    const page = await prisma.article.findMany({
      where: { status: 'NEW', ownerId: null },
      orderBy: { createdAt: 'asc' },
      skip: scanned,
      take: SCAN_PAGE,
      select: {
        id: true,
        title: true,
        url: true,
        author: true,
        contactEmail: true,
        linkedinUrls: true,
        scrapedEmails: true,
        websiteEmails: true,
        source: { select: { name: true, rootUrl: true } },
      },
    });

    if (page.length === 0) break;
    scanned += page.length;

    for (const a of page) {
      if (leads.length >= target) break;

      // Same lead test the crawler and clean-linkedin apply.
      const usable = asStrings(a.linkedinUrls)
        .filter(isLinkedinProfileUrl)
        .filter((u) => {
          if (isAuthorLinkedinUrl(u, a.author)) return false;
          const key = normalizeLinkedinUrl(u);
          return !(key && ignoredProfiles.has(key));
        });
      if (usable.length === 0) continue;

      // Prefer a person over a company page where the article offers both —
      // a personal profile is both a warmer approach and far less rationed.
      const profile =
        usable.find((u) => !isCompanyPage(normalizeLinkedinUrl(u) ?? u)) ?? usable[0];
      const company = isCompanyPage(normalizeLinkedinUrl(profile) ?? profile);

      // Out of company-page allowance: leave this one for a later week rather
      // than spending outreach Jake cannot make.
      if (company && companyAllowance <= 0) continue;
      if (company) companyAllowance--;

      // An address on the publication's own domain is their editor, not the
      // client — the same trap as a publisher's sitewide LinkedIn link, and
      // handing it over would send Jake to the outlet instead of the lead.
      const publisherDomain = sourceDomain(a.source?.rootUrl);
      const email =
        [a.contactEmail, ...asStrings(a.websiteEmails), ...asStrings(a.scrapedEmails)]
          .filter((e): e is string => Boolean(e))
          .find((e) => {
            const domain = e.split('@')[1];
            return Boolean(domain) && domain !== publisherDomain;
          }) ?? null;

      leads.push({
        id: a.id,
        title: a.title,
        url: a.url,
        source: a.source?.name ?? '—',
        linkedin: normalizeLinkedinUrl(profile) ?? profile,
        email,
        company,
      });
    }
  }

  if (leads.length === 0) {
    return NextResponse.json({
      sent: 0,
      reason: 'No unassigned articles with a contactable LinkedIn profile',
      scanned,
    });
  }

  if (dryRun) {
    return NextResponse.json({
      dryRun: true,
      wouldSend: leads.length,
      assignee: assignee.name,
      companyPages: leads.filter((l) => l.company).length,
      companyAllowanceLeftThisWeek: companyAllowance,
      scanned,
      leads: leads.map((l) => ({
        title: l.title,
        source: l.source,
        linkedin: l.linkedin,
        email: l.email,
        type: l.company ? 'company page' : 'person',
      })),
      note: 'Nothing posted or assigned. Remove dryRun to deliver.',
    });
  }

  // Post before assigning: a Slack failure must not leave articles silently
  // assigned to someone who never received them.
  const delivery = await postToSlack(buildSlackMessage(leads, assignee.name));
  if (!delivery.ok) {
    return NextResponse.json({ error: delivery.error }, { status: delivery.status });
  }

  let assigned = 0;
  for (const lead of leads) {
    try {
      await prisma.article.update({
        where: { id: lead.id },
        data: { ownerId: assignee.id, status: 'READY' },
      });
      await prisma.articleStatusHistory.create({
        data: {
          articleId: lead.id,
          fromStatus: 'NEW',
          toStatus: 'READY',
          changedBy: assignee.id,
          note: lead.company ? DIGEST_NOTE + COMPANY_SUFFIX : DIGEST_NOTE,
        },
      });
      assigned++;
    } catch (err) {
      console.error(`[daily-leads] failed to assign ${lead.id}:`, err);
    }
  }

  return NextResponse.json({
    sent: leads.length,
    assigned,
    assignee: assignee.name,
    companyPages: leads.filter((l) => l.company).length,
    companyAllowanceLeftThisWeek: companyAllowance,
    scanned,
    titles: leads.map((l) => l.title),
  });
}
