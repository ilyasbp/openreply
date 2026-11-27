/**
 * Publish a Reel and/or a carousel to a connected Instagram account, then
 * attach OpenReply campaigns to the new posts.
 *
 *   npx tsx --env-file=.env scripts/publish-post.ts <manifest.json> --dry-run
 *   npx tsx --env-file=.env scripts/publish-post.ts <manifest.json> --yes [--out result.json]
 *
 * Without --yes nothing is published. --dry-run checks the manifest, the
 * account and its token, and that every media URL is reachable.
 *
 * Manifest:
 * {
 *   "account": "bimbim.education",             // Instagram username in OpenReply
 *   "reel": { "videoUrl": "https://…mp4", "coverUrl": "https://…jpg", "caption": "…" },
 *   "carousel": { "imageUrls": ["https://…jpg", …], "caption": "…" },   // optional
 *   "existing": { "reel": "https://instagram.com/reel/…" | "latest" },  // optional: a post made by hand
 *   "campaign": {                                // optional, same fields as the dashboard form
 *     "attachTo": ["reel", "carousel"],
 *     "name": "…", "keywords": ["PDF"], "dmMessage": "…", …
 *   }
 * }
 * Media URLs must be public HTTPS. Images must be JPEG.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/context";
import {
  createAutomationRecord,
  createAutomationSchema,
} from "@/lib/campaigns/create";
import {
  createCarouselContainer,
  createImageContainer,
  createReelContainer,
  getMediaPermalink,
  getUserInfo,
  getUserMedia,
  publishContainer,
  waitForContainer,
  type MetaAuth,
} from "@/lib/meta/client";

const httpsUrl = z.string().url().refine((u) => u.startsWith("https://"), "must be https");

const manifestSchema = z
  .object({
    account: z.string().min(1),
    reel: z
      .object({
        videoUrl: httpsUrl,
        coverUrl: httpsUrl.optional(),
        caption: z.string().max(2200).optional(),
      })
      .optional(),
    carousel: z
      .object({
        imageUrls: z.array(httpsUrl).min(2).max(10),
        caption: z.string().max(2200).optional(),
      })
      .optional(),
    // Posts already on the account (posted by hand) to attach the campaign to:
    // a permalink, or "latest" for the newest post of that kind.
    existing: z
      .object({ reel: z.string().min(1).optional(), carousel: z.string().min(1).optional() })
      .optional(),
    // postId, postUrl and the trigger mode are filled in from the published post.
    campaign: z
      .object({ attachTo: z.array(z.enum(["reel", "carousel"])).min(1) })
      .passthrough()
      .optional(),
  })
  .refine(
    (m) => m.reel || m.carousel || m.existing?.reel || m.existing?.carousel,
    "Nothing to do: add reel, carousel or existing"
  )
  .refine(
    (m) => !(m.reel && m.existing?.reel) && !(m.carousel && m.existing?.carousel),
    "A post kind is either published or existing, not both"
  )
  .refine(
    (m) => !m.campaign || m.campaign.attachTo.every((t) => Boolean(m[t] || m.existing?.[t])),
    "campaign.attachTo names a post the manifest neither publishes nor lists as existing"
  );

type Manifest = z.infer<typeof manifestSchema>;
type Published = { kind: "reel" | "carousel"; mediaId: string; permalink: string };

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

function campaignInput(manifest: Manifest, post: Published) {
  const fields: Record<string, unknown> = { ...manifest.campaign! };
  delete fields.attachTo;
  const suffix = manifest.campaign!.attachTo.length > 1 ? ` (${post.kind})` : "";
  return createAutomationSchema.parse({
    ...fields,
    name: `${String(fields.name ?? "Campaign")}${suffix}`.slice(0, 100),
    postId: post.mediaId,
    postUrl: post.permalink,
    pendingNextReel: false,
    matchAnyPost: false,
  });
}

const shortcode = (url: string) => url.match(/instagram\.com\/(?:p|reel|reels)\/([^/?#]+)/)?.[1];

async function findExisting(
  auth: MetaAuth,
  igUserId: string,
  kind: "reel" | "carousel",
  ref: string
): Promise<Published> {
  const media = await getUserMedia(auth, 50, igUserId);
  const isKind = (m: (typeof media)[number]) =>
    kind === "reel" ? m.media_product_type === "REELS" : m.media_type === "CAROUSEL_ALBUM";
  const found =
    ref === "latest"
      ? media.filter(isKind).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0]
      : media.find((m) => m.permalink && shortcode(m.permalink) === shortcode(ref));
  if (!found?.permalink) throw new Error(`No ${kind} found for ${ref} among the last 50 posts`);
  console.log(`${kind}: existing ${found.permalink} (${found.timestamp})`);
  return { kind, mediaId: found.id, permalink: found.permalink };
}

async function assertReachable(url: string) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) throw new Error(`Media URL not reachable (${res.status}): ${url}`);
}

async function publishReel(auth: MetaAuth, igUserId: string, reel: NonNullable<Manifest["reel"]>) {
  const container = await createReelContainer(auth, igUserId, reel);
  console.log(`reel: container ${container.id}, waiting for Meta to process the video…`);
  await waitForContainer(auth, container.id);
  const media = await publishContainer(auth, igUserId, container.id);
  const { permalink } = await getMediaPermalink(auth, media.id);
  console.log(`reel: published ${permalink}`);
  return { kind: "reel" as const, mediaId: media.id, permalink };
}

async function publishCarousel(
  auth: MetaAuth,
  igUserId: string,
  carousel: NonNullable<Manifest["carousel"]>
) {
  const children: string[] = [];
  for (const imageUrl of carousel.imageUrls) {
    const child = await createImageContainer(auth, igUserId, { imageUrl, isCarouselItem: true });
    await waitForContainer(auth, child.id, { intervalMs: 2_000 });
    children.push(child.id);
  }
  const container = await createCarouselContainer(auth, igUserId, {
    children,
    caption: carousel.caption,
  });
  await waitForContainer(auth, container.id, { intervalMs: 2_000 });
  const media = await publishContainer(auth, igUserId, container.id);
  const { permalink } = await getMediaPermalink(auth, media.id);
  console.log(`carousel: published ${permalink}`);
  return { kind: "carousel" as const, mediaId: media.id, permalink };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(args.file, "utf8")));

  const account = await prisma.instagramAccount.findFirst({
    where: { username: manifest.account },
    orderBy: { connectedAt: "desc" },
  });
  if (!account) throw new Error(`No connected Instagram account named ${manifest.account}`);
  const ctx = await createInstagramContext(account);
  if (ctx.provider !== "META") throw new Error("Publishing is only wired for direct Meta connections");
  const auth: MetaAuth = { accessToken: ctx.accessToken, unifiedLogin: ctx.unifiedLogin };

  // Validate the campaign fields before anything is published, so a typo
  // cannot leave a live post without its auto reply.
  if (manifest.campaign) {
    campaignInput(manifest, { kind: manifest.campaign.attachTo[0], mediaId: "check", permalink: "https://instagram.com/p/check" });
  }

  const user = await getUserInfo(auth, account.instagramId);
  console.log(`account: @${user.username} (${account.instagramId}), token OK`);
  const urls = [
    manifest.reel?.videoUrl,
    manifest.reel?.coverUrl,
    ...(manifest.carousel?.imageUrls ?? []),
  ].filter((u): u is string => Boolean(u));
  for (const url of urls) await assertReachable(url);
  console.log(`media: ${urls.length} URL(s) reachable`);

  // Read-only, so it runs in a dry run too and shows which post would get the campaign.
  const published: Published[] = [];
  for (const kind of ["reel", "carousel"] as const) {
    const ref = manifest.existing?.[kind];
    if (ref) published.push(await findExisting(auth, account.instagramId, kind, ref));
  }

  if (args.dryRun || !args.yes) {
    console.log(args.dryRun ? "dry run: nothing published" : "add --yes to publish");
    return;
  }


  if (manifest.reel) published.push(await publishReel(auth, account.instagramId, manifest.reel));
  if (manifest.carousel) published.push(await publishCarousel(auth, account.instagramId, manifest.carousel));

  const campaigns: { kind: string; id: string; name: string }[] = [];
  for (const post of published) {
    if (!manifest.campaign?.attachTo.includes(post.kind)) continue;
    const input = campaignInput(manifest, post);
    // A rerun or a campaign made in the dashboard must not double the DMs.
    const clash = await prisma.automation.findFirst({
      where: { postId: post.mediaId, isActive: true, keywords: { hasSome: input.keywords } },
      select: { name: true },
    });
    if (clash) {
      console.log(`campaign: skipped, "${clash.name}" already answers these keywords on the ${post.kind}`);
      continue;
    }
    const created = await createAutomationRecord({
      workspaceId: account.workspaceId,
      instagramAccountId: account.id,
      data: input,
    });
    campaigns.push({ kind: post.kind, id: created.id, name: created.name });
    console.log(`campaign: "${created.name}" active on the ${post.kind}`);
  }

  const result = { published, campaigns };
  if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
