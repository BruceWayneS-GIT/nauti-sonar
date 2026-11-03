import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/db';
import { isLinkedinProfileUrl, isAuthorLinkedinUrl, normalizeLinkedinUrl } from '@/lib/utils';

export const maxDuration = 300;

const DEFAULT_COUNT = 20;
const DEFAULT_ASSIGNEE = 'jake@nautilusmarketing.digital';

// Marks the history rows this job writes, so a second run on the same day can
// recognise its own work and refuse to hand out another batch.
const DIGEST_NOTE = 'Assigned by the daily Slack lead digest';

// Candidates are scanned in pages rather than loaded wholesale — most of the
// NEW backlog may have no contactable LinkedIn, and the table is large.
const SCAN_PAGE = 200;
const MAX_SCAN = 2000;

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

type Lead = {
  id: string;
  title: string;
  url: string;
  source: string;
  linkedin: string;
  email: string | null;
};

/** Slack message: a header plus one section per lead, well inside the 50-block cap. */
function buildSlackMessage(leads: Lead[], assignee: string) {
  return {
    text: `${leads.length} new leads for ${assignee}`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${leads.length} leads for ${assignee}`, emoji: true },
      },
      ...leads.map((lead) => {
        const lines = [
          `*<${lead.url}|${lead.title.replace(/[<>&]/g, '').slice(0, 150)}>*`,
          `${lead.source}  ·  <https://${lead.linkedin}|${lead.linkedin}>`,
        ];
        if (lead.email) lines.push(`:email: ${lead.email}`);
        return { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } };
      }),
    ],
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
    where: { note: DIGEST_NOTE, createdAt: { gte: startOfDay } },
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
        source: { select: { name: true } },
      },
    });

    if (page.length === 0) break;
    scanned += page.length;

    for (const a of page) {
      if (leads.length >= target) break;

      // Same lead test the crawler and clean-linkedin apply.
      const profile = asStrings(a.linkedinUrls)
        .filter(isLinkedinProfileUrl)
        .find((u) => {
          if (isAuthorLinkedinUrl(u, a.author)) return false;
          const key = normalizeLinkedinUrl(u);
          return !(key && ignoredProfiles.has(key));
        });
      if (!profile) continue;

      leads.push({
        id: a.id,
        title: a.title,
        url: a.url,
        source: a.source?.name ?? '—',
        linkedin: normalizeLinkedinUrl(profile) ?? profile,
        email:
          a.contactEmail ??
          asStrings(a.websiteEmails)[0] ??
          asStrings(a.scrapedEmails)[0] ??
          null,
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
      scanned,
      leads: leads.map((l) => ({ title: l.title, source: l.source, linkedin: l.linkedin, email: l.email })),
      note: 'Nothing posted or assigned. Remove dryRun to deliver.',
    });
  }

  const webhook = process.env.SLACK_WEBHOOK_URL;
  if (!webhook) {
    return NextResponse.json(
      { error: 'SLACK_WEBHOOK_URL is not set' },
      { status: 500 },
    );
  }

  // Post before assigning: a Slack failure must not leave articles silently
  // assigned to someone who never received them.
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildSlackMessage(leads, assignee.name)),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const body = await res.text();
      return NextResponse.json(
        { error: `Slack rejected the message: HTTP ${res.status} ${body.slice(0, 200)}` },
        { status: 502 },
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Could not reach Slack: ${message}` }, { status: 502 });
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
          note: DIGEST_NOTE,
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
    scanned,
    titles: leads.map((l) => l.title),
  });
}
