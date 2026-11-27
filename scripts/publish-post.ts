/**
 * Publish a Reel, a carousel and/or a Threads post now, then attach OpenReply
 * campaigns to the new posts. Manifest format: lib/publishing/instagram.ts.
 *
 *   npx tsx --env-file=.env scripts/publish-post.ts <manifest.json> --dry-run
 *   npx tsx --env-file=.env scripts/publish-post.ts <manifest.json> --yes [--out result.json]
 *
 * Without --yes nothing is published. --dry-run checks the manifest, the
 * account and its token, and that every media URL is reachable.
 * To publish later instead, use scripts/schedule-post.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { prisma } from "@/lib/db/client";
import { manifestSchema, runManifest } from "@/lib/publishing/instagram";

function parseArgs(argv: string[]) {
  const args = { file: "", yes: false, dryRun: false, out: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--yes") args.yes = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--out") args.out = argv[++i] ?? "";
    else if (!args.file) args.file = a;
  }
  if (!args.file) throw new Error("Usage: publish-post.ts <manifest.json> (--dry-run | --yes) [--out file]");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(args.file, "utf8")));
  const publish = args.yes && !args.dryRun;
  const result = await runManifest(manifest, { publish });
  if (!publish) {
    console.log(args.dryRun ? "dry run: nothing published" : "add --yes to publish");
    return;
  }
  if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
