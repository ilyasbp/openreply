/**
 * Queue a publish-post manifest for the worker to publish later.
 *
 *   npx tsx --env-file=.env scripts/schedule-post.ts add <manifest.json> --label "P-2 …" \
 *     [--at "2026-11-29 19:00"] [--reel-at …] [--carousel-at …] [--threads-at …] [--yes]
 *   npx tsx --env-file=.env scripts/schedule-post.ts list [--all]
 *   npx tsx --env-file=.env scripts/schedule-post.ts cancel <id>
 *
 * Times without an offset are WIB (+07:00). --at sets every part; --reel-at,
 * --carousel-at and --threads-at override it per part, and each distinct time
 * becomes its own queue row (a campaign goes with the post it attaches to).
 * Without --yes, add only checks: manifest, tokens, media URLs.
 * Manifest format: lib/publishing/instagram.ts. For Threads, a working token
 * must be stored already or THREADS_ACCESS_TOKEN must be set.
 */
import { readFileSync } from "node:fs";
import { prisma } from "@/lib/db/client";
import { manifestSchema, runManifest } from "@/lib/publishing/instagram";
import { PARTS, parseWib, splitByTime, type Part } from "@/lib/publishing/schedule-plan";

const fmt = (d: Date) =>
  d.toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }) + " WIB";

function opt(argv: string[], name: string) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function add(argv: string[]) {
  const file = argv[0];
  const label = opt(argv, "--label");
  if (!file || !label) throw new Error("Usage: add <manifest.json> --label \"…\" --at \"YYYY-MM-DD HH:mm\" [--yes]");
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(file, "utf8")));

  const base = opt(argv, "--at");
  const times: Partial<Record<Part, Date>> = {};
  for (const part of PARTS) {
    const value = opt(argv, `--${part}-at`) ?? base;
    if (value) times[part] = parseWib(value);
  }
  const rows = splitByTime(manifest, times);
  const now = Date.now();
  for (const row of rows) {
    if (row.publishAt.getTime() < now + 5 * 60_000) {
      throw new Error(`${fmt(row.publishAt)} is less than 5 minutes away; publish now with publish-post.ts`);
    }
  }

  // Same checks as a dry run of publish-post.ts (deferring existing-post lookup
  // because manually scheduled Instagram posts aren't live yet).
  await runManifest(manifest, { publish: false, skipExistingLookup: Boolean(manifest.existing) });

  const last = Math.max(...rows.map((r) => r.publishAt.getTime()));
  if (manifest.reel || manifest.carousel || manifest.existing?.reel || manifest.existing?.carousel) {
    const account = await prisma.instagramAccount.findFirst({
      where: { username: manifest.account },
      orderBy: { connectedAt: "desc" },
      select: { tokenExpiresAt: true },
    });
    if (account?.tokenExpiresAt && account.tokenExpiresAt.getTime() < last + 24 * 3_600_000) {
      console.log(
        `WARNING: the Instagram token expires ${fmt(account.tokenExpiresAt)}. Reconnect in OpenReply Settings before the post goes out.`
      );
    }
  }

  // Posts of this account within 3 hours of each new row.
  const nearby = await prisma.scheduledPost.findMany({
    where: { status: "PENDING", publishAt: { gte: new Date(now) } },
    select: { label: true, publishAt: true, manifest: true },
  });
  for (const row of rows) {
    for (const other of nearby) {
      const sameAccount = (other.manifest as { account?: string }).account === manifest.account;
      if (sameAccount && Math.abs(other.publishAt.getTime() - row.publishAt.getTime()) < 3 * 3_600_000) {
        console.log(`note: "${other.label}" is queued at ${fmt(other.publishAt)}, under 3 hours from the ${row.parts.join(" + ")}`);
      }
    }
  }

  for (const row of rows) console.log(`plan: ${row.parts.join(" + ")} at ${fmt(row.publishAt)}`);
  if (!argv.includes("--yes")) {
    console.log("check only: add --yes to queue");
    return;
  }
  for (const row of rows) {
    const created = await prisma.scheduledPost.create({
      data: {
        label: `${label} · ${row.parts.join(" + ")}`,
        publishAt: row.publishAt,
        manifest: row.manifest as object,
      },
    });
    console.log(`queued: ${created.id} ${created.label} at ${fmt(created.publishAt)}`);
  }
}

async function list(argv: string[]) {
  const rows = await prisma.scheduledPost.findMany({
    where: argv.includes("--all") ? {} : { OR: [{ status: { in: ["PENDING", "PUBLISHING", "FAILED"] } }, { finishedAt: { gte: new Date(Date.now() - 7 * 86_400_000) } }] },
    orderBy: { publishAt: "asc" },
  });
  if (rows.length === 0) console.log("queue is empty");
  for (const row of rows) {
    console.log(`${row.status.padEnd(10)} ${fmt(row.publishAt)}  ${row.label}  (${row.id})`);
    const result = row.result as { published?: { permalink: string }[]; campaigns?: { name: string; id: string }[]; threads?: { permalink: string } } | null;
    for (const p of result?.published ?? []) console.log(`           ${p.permalink}`);
    for (const c of result?.campaigns ?? []) console.log(`           campaign "${c.name}" ${c.id}`);
    if (result?.threads) console.log(`           ${result.threads.permalink}`);
    if (row.error) console.log(`           error: ${row.error}`);
    if (row.status === "PUBLISHING" && row.startedAt && Date.now() - row.startedAt.getTime() > 30 * 60_000) {
      console.log("           stuck: check Instagram before queuing it again, it may be live");
    }
  }
}

async function cancel(argv: string[]) {
  const id = argv[0];
  if (!id) throw new Error("Usage: cancel <id>");
  const r = await prisma.scheduledPost.updateMany({ where: { id, status: "PENDING" }, data: { status: "CANCELED" } });
  console.log(r.count ? `canceled ${id}` : `${id} is not pending; nothing changed`);
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, (argv: string[]) => Promise<void>> = { add, list, cancel };

if (process.argv[1]?.endsWith("schedule-post.ts")) {
  (commands[command] ?? (async () => { throw new Error("Commands: add, list, cancel"); }))(rest)
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
