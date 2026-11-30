import { prisma } from "@/lib/db/client";
import { ExistingPostNotFoundError, manifestSchema, runManifest } from "@/lib/publishing/instagram";

// Grace window when attaching a campaign to a manually scheduled IG post that
// may appear on Graph API a few minutes after its scheduled time.
const EXISTING_RETRY_WINDOW_MS = 20 * 60_000;

/**
 * Publish every ScheduledPost whose time has come, oldest first, one at a time.
 * Each row is claimed with a conditional update, so two workers (or a restart
 * during a deploy) cannot publish the same row twice. A row that fails, or that
 * was left PUBLISHING by a crash, is never retried here: a half-finished
 * publish may already be live, so a person decides what to rerun.
 */
export async function publishDueScheduledPosts(now = new Date()) {
  const due = await prisma.scheduledPost.findMany({
    where: { status: "PENDING", publishAt: { lte: now } },
    orderBy: { publishAt: "asc" },
    select: { id: true },
  });

  let done = 0;
  let failed = 0;
  for (const { id } of due) {
    const claim = await prisma.scheduledPost.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "PUBLISHING", startedAt: new Date() },
    });
    if (claim.count === 0) continue;

    const row = await prisma.scheduledPost.findUniqueOrThrow({ where: { id } });
    const lines: string[] = [];
    const log = (line: string) => {
      lines.push(line);
      console.log(`[Scheduler] ${row.label}: ${line}`);
    };
    try {
      const manifest = manifestSchema.parse(row.manifest);
      const result = await runManifest(manifest, { publish: true, log });
      await prisma.scheduledPost.update({
        where: { id },
        data: { status: "DONE", result: { ...result, log: lines }, finishedAt: new Date() },
      });
      done++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        error instanceof ExistingPostNotFoundError &&
        now.getTime() - row.publishAt.getTime() < EXISTING_RETRY_WINDOW_MS
      ) {
        log(`waiting for existing post, will retry: ${message}`);
        await prisma.scheduledPost.update({
          where: { id },
          data: { status: "PENDING", startedAt: null, error: message, result: { log: lines } },
        });
        continue;
      }
      log(`failed: ${message}`);
      await prisma.scheduledPost.update({
        where: { id },
        data: { status: "FAILED", error: message, result: { log: lines }, finishedAt: new Date() },
      });
      failed++;
    }
  }
  return { due: due.length, done, failed };
}
