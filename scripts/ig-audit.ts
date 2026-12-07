/**
 * Read-only Instagram quality audit script for Bimbim Promo (via OpenReply DB & Meta Graph API).
 *
 * Usage (from ~/Developer/openreply):
 *   npx tsx --env-file=.env scripts/ig-audit.ts
 *   npx tsx --env-file=.env scripts/ig-audit.ts --limit 30 --out /path/to/audit.json
 *   npx tsx --env-file=.env scripts/ig-audit.ts --json
 */
import { writeFileSync } from "node:fs";
import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/provider";
import {
  getAllUserMedia,
  getFollowerCountSeries,
  getMediaInsights,
} from "@/lib/meta/client";

function parseArgs(argv: string[]) {
  const args = { limit: 30, json: false, out: "", days: 28 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--limit") args.limit = Math.max(1, Number(argv[++i]) || 30);
    else if (a === "--days") args.days = Math.min(30, Math.max(1, Number(argv[++i]) || 28));
    else if (a === "--out") args.out = argv[++i] ?? "";
  }
  return args;
}

async function safeFetchJson(url: string) {
  const res = await fetch(url);
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(text) };
  } catch {
    return { ok: res.ok, status: res.status, raw: text };
  }
}

function toWib(iso: string): { label: string; hour: number } {
  const d = new Date(iso);
  const wib = new Date(d.getTime() + 7 * 3600 * 1000);
  const mm = String(wib.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(wib.getUTCDate()).padStart(2, "0");
  const hh = wib.getUTCHours();
  const min = String(wib.getUTCMinutes()).padStart(2, "0");
  return { label: `${dd}/${mm} ${String(hh).padStart(2, "0")}:${min}`, hour: hh };
}

function pct(num: number, den: number): string {
  if (!den) return "0.00%";
  return `${((num / den) * 100).toFixed(2)}%`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const account = await prisma.instagramAccount.findFirst({
    orderBy: { connectedAt: "desc" },
  });
  if (!account) {
    throw new Error("No Instagram account found in OpenReply DB.");
  }

  const ctx = await createInstagramContext(account);
  if (ctx.provider !== "META") {
    throw new Error(`Unsupported provider: ${ctx.provider}`);
  }

  const token = ctx.accessToken;
  const login = ctx.unifiedLogin ? "UNIFIED" : "INSTAGRAM";
  const auth = { accessToken: token, unifiedLogin: ctx.unifiedLogin };
  const base =
    login === "INSTAGRAM"
      ? "https://graph.instagram.com/v22.0"
      : "https://graph.facebook.com/v22.0";
  const node = login === "INSTAGRAM" ? "me" : account.instagramId;

  // 1. Profile info
  const profileUrl = new URL(`${base}/${node}`);
  profileUrl.searchParams.set(
    "fields",
    "id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url"
  );
  profileUrl.searchParams.set("access_token", token);
  let profileRes = await safeFetchJson(profileUrl.toString());
  if (!profileRes.ok) {
    const fallbackUrl = new URL(`${base}/${node}`);
    fallbackUrl.searchParams.set(
      "fields",
      "id,username,name,biography,followers_count,follows_count,media_count"
    );
    fallbackUrl.searchParams.set("access_token", token);
    profileRes = await safeFetchJson(fallbackUrl.toString());
  }
  const profile = profileRes.data ?? {};

  // 2. Account insights (last N days)
  const now = Math.floor(Date.now() / 1000);
  const since = now - args.days * 86400;
  const accountMetrics = [
    "reach",
    "views",
    "profile_views",
    "accounts_engaged",
    "total_interactions",
    "website_clicks",
  ];

  const accountInsights: Record<string, number | null | string> = {};
  for (const metric of accountMetrics) {
    const u = new URL(`${base}/${account.instagramId}/insights`);
    u.searchParams.set("metric", metric);
    u.searchParams.set("period", "day");
    u.searchParams.set("metric_type", "total_value");
    u.searchParams.set("since", String(since));
    u.searchParams.set("until", String(now));
    u.searchParams.set("access_token", token);
    const r = await safeFetchJson(u.toString());
    if (r.ok) {
      accountInsights[metric] = r.data?.data?.[0]?.total_value?.value ?? 0;
    } else {
      accountInsights[metric] = `ERROR: ${r.data?.error?.message ?? r.status}`;
    }
  }

  const followerSeries = await getFollowerCountSeries(
    auth,
    account.instagramId,
    args.days
  ).catch(() => null);

  const snapshots = await prisma.followerSnapshot.findMany({
    where: { instagramAccountId: account.id },
    orderBy: { date: "asc" },
    take: 60,
  });

  // 3. Media + per-media insights
  const mediaList = await getAllUserMedia(auth, args.limit, account.instagramId);
  const posts = [];
  const flags: string[] = [];

  for (const m of mediaList) {
    const isReel = m.media_product_type === "REELS" || m.media_type === "VIDEO";
    let ins: Record<string, number | string> = {};
    const metrics = isReel
      ? [
          "views",
          "reach",
          "saved",
          "shares",
          "likes",
          "comments",
          "total_interactions",
          "ig_reels_avg_watch_time",
        ]
      : ["views", "reach", "saved", "shares", "likes", "comments", "total_interactions"];

    try {
      ins = (await getMediaInsights(auth, m.id, metrics)) as Record<string, number>;
    } catch {
      try {
        ins = (await getMediaInsights(auth, m.id, ["views", "reach", "saved", "shares"])) as Record<
          string,
          number
        >;
      } catch (e) {
        ins = { error: e instanceof Error ? e.message : String(e) };
      }
    }

    const firstLine = (m.caption ?? "").split("\n")[0].trim();
    const wib = toWib(m.timestamp);
    const views = typeof ins.views === "number" ? ins.views : 0;
    const reach = typeof ins.reach === "number" ? ins.reach : 0;
    const saved = typeof ins.saved === "number" ? ins.saved : 0;
    const shares = typeof ins.shares === "number" ? ins.shares : 0;
    const likes = typeof ins.likes === "number" ? ins.likes : m.like_count ?? 0;
    const comments = typeof ins.comments === "number" ? ins.comments : m.comments_count ?? 0;
    const interactions =
      typeof ins.total_interactions === "number"
        ? ins.total_interactions
        : likes + comments + saved + shares;
    const avgWatchSec =
      typeof ins.ig_reels_avg_watch_time === "number"
        ? Number((ins.ig_reels_avg_watch_time / 1000).toFixed(2))
        : null;

    if (/^alasannya:/i.test(firstLine)) {
      flags.push(`CAPTION_LEAK: ${m.permalink} diawali "Alasannya:..."`);
    }
    if (isReel && (wib.hour >= 23 || wib.hour < 6)) {
      flags.push(`LATE_POST: ${m.permalink} tayang ${wib.label} WIB`);
    }
    if (isReel && avgWatchSec !== null && avgWatchSec < 5 && views >= 50) {
      flags.push(`LOW_WATCH_TIME: ${m.permalink} avg ${avgWatchSec}s (${views} views)`);
    }

    posts.push({
      id: m.id,
      timestamp: m.timestamp,
      wib: wib.label,
      format: isReel ? "REEL" : m.media_type,
      permalink: m.permalink,
      captionFirstLine: firstLine.slice(0, 100),
      views,
      reach,
      avgWatchSec,
      likes,
      comments,
      saved,
      shares,
      interactions,
      sharesPerReach: reach ? Number(((shares / reach) * 100).toFixed(2)) : 0,
      savesPerReach: reach ? Number(((saved / reach) * 100).toFixed(2)) : 0,
      erByReach: reach ? Number(((interactions / reach) * 100).toFixed(2)) : 0,
      insightsError: typeof ins.error === "string" ? ins.error : null,
    });
  }

  // Profile hygiene checks
  if (typeof profile.name === "string" && !/cpns|skd|tryout/i.test(profile.name)) {
    flags.push(`SEO_NAME_FIELD: Name field "${profile.name}" belum mengandung keyword CPNS/SKD/Tryout`);
  }
  if (typeof profile.website === "string" && profile.website.startsWith("http://")) {
    flags.push(`HTTP_LINK: Website di bio masih "${profile.website}" (sebaiknya https://)`);
  }

  // 4. OpenReply stats
  const dmStats = await prisma.dmLog.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  const totalLinkClicks = await prisma.linkClick.count();

  const report = {
    fetchedAt: new Date().toISOString(),
    windowDays: args.days,
    profile: {
      username: profile.username,
      name: profile.name,
      biography: profile.biography,
      website: profile.website,
      followers: profile.followers_count,
      following: profile.follows_count,
      mediaCount: profile.media_count,
    },
    accountInsights,
    followerSeries,
    followerSnapshots: snapshots.map((s) => ({
      date: s.date.toISOString().slice(0, 10),
      followers: s.followersCount,
    })),
    openReply: {
      dmStats: Object.fromEntries(dmStats.map((d) => [d.status, d._count._all])),
      totalLinkClicks,
    },
    flags,
    posts,
  };

  if (args.out) {
    writeFileSync(args.out, JSON.stringify(report, null, 2));
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  // Human-readable markdown summary
  const reach28 = typeof accountInsights.reach === "number" ? accountInsights.reach : 0;
  const views28 = typeof accountInsights.views === "number" ? accountInsights.views : 0;
  const pv28 = typeof accountInsights.profile_views === "number" ? accountInsights.profile_views : 0;
  const eng28 = typeof accountInsights.accounts_engaged === "number" ? accountInsights.accounts_engaged : 0;
  const int28 = typeof accountInsights.total_interactions === "number" ? accountInsights.total_interactions : 0;
  const web28 = typeof accountInsights.website_clicks === "number" ? accountInsights.website_clicks : 0;

  console.log(`# IG Audit Snapshot — @${profile.username ?? account.username} (${args.days}d)`);
  console.log(`Followers: ${profile.followers_count} | Following: ${profile.follows_count} | Posts: ${profile.media_count}`);
  console.log(`Name: ${profile.name} | Website: ${profile.website}`);
  console.log(`Bio:\n${profile.biography}\n`);
  console.log(`## Account Insights (${args.days}d)`);
  console.log(
    `Reach: ${reach28} | Views: ${views28} (${reach28 ? (views28 / reach28).toFixed(2) : "0"}x) | Engaged: ${eng28} (${pct(eng28, reach28)}) | Interactions: ${int28} (${pct(int28, reach28)})`
  );
  console.log(
    `Profile Visits: ${pv28} (${pct(pv28, reach28)}) | Bio Link Clicks: ${web28} | OpenReply DM SENT: ${report.openReply.dmStats.SENT ?? 0} | OpenReply Link Clicks: ${totalLinkClicks}\n`
  );

  if (flags.length > 0) {
    console.log("## Auto Flags");
    for (const f of flags) console.log(`- ${f}`);
    console.log("");
  }

  console.log("## Posts (Newest First)");
  console.log("| WIB | Type | Views | Reach | Watch | Likes | Komen | Saves | Shares | Sh/Rch | ER/Rch | Hook |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const p of posts) {
    console.log(
      `| ${p.wib} | ${p.format} | ${p.views} | ${p.reach} | ${p.avgWatchSec ?? "-"}s | ${p.likes} | ${p.comments} | ${p.saved} | ${p.shares} | ${p.sharesPerReach}% | ${p.erByReach}% | ${p.captionFirstLine.replace(/\|/g, "/").slice(0, 55)} |`
    );
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
