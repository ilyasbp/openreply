/**
 * Publish a Reel, a carousel and/or a Threads post from one manifest, then
 * attach OpenReply campaigns to the new Instagram posts. Shared by
 * scripts/publish-post.ts (publish now) and the worker's scheduler.
 *
 * Manifest:
 * {
 *   "account": "bimbim.education",             // Instagram username in OpenReply
 *   "reel": { "videoUrl": "https://…mp4", "coverUrl": "https://…jpg", "caption": "…" },
 *   "carousel": { "imageUrls": ["https://…jpg", …], "caption": "…" },   // optional
 *   "threads": { "text": "…", "imageUrl": "https://…jpg", "topic": "CPNS 2026" },  // optional
 *   "existing": { "reel": "https://instagram.com/reel/…" | "latest" },  // optional: a post made by hand
 *   "campaign": {                                // optional, same fields as the dashboard form
 *     "attachTo": ["reel", "carousel"],
 *     "name": "…", "keywords": ["PDF"], "dmMessage": "…", …
 *   }
 * }
 * Media URLs must be public HTTPS. Images must be JPEG.
 */
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { createInstagramContext } from "@/lib/instagram/context";
import { createAutomationRecord, createAutomationSchema } from "@/lib/campaigns/create";
import { getThreadsToken, publishThreadsPost, threadsTopicSchema } from "@/lib/publishing/threads";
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

export const manifestSchema = z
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
    threads: z
      .object({
        text: z.string().min(1).refine((t) => [...t].length <= 500, "Threads allows 500 characters"),
        imageUrl: httpsUrl.optional(),
        topic: threadsTopicSchema.optional(),
      })
      .optional(),
    // Posts already on the account (posted by hand) to attach the campaign to:
    // a permalink, or "latest" for the newest post of that kind.
    // Optional matchCaption guards "latest" against attaching to an older post
    // when a manually scheduled Instagram post goes live a few minutes late.
    existing: z
      .object({
        reel: z.string().min(1).optional(),
        carousel: z.string().min(1).optional(),
        matchCaption: z.string().min(1).optional(),
      })
      .optional(),
    // postId, postUrl and the trigger mode are filled in from the published post.
    campaign: z
      .object({ attachTo: z.array(z.enum(["reel", "carousel"])).min(1) })
      .passthrough()
      .optional(),
  })
  .refine(
    (m) => m.reel || m.carousel || m.threads || m.existing?.reel || m.existing?.carousel,
    "Nothing to do: add reel, carousel, threads or existing"
  )
  .refine(
    (m) => !(m.reel && m.existing?.reel) && !(m.carousel && m.existing?.carousel),
    "A post kind is either published or existing, not both"
  )
  .refine(
    (m) => !m.campaign || m.campaign.attachTo.every((t) => Boolean(m[t] || m.existing?.[t])),
    "campaign.attachTo names a post the manifest neither publishes nor lists as existing"
  );

export type Manifest = z.infer<typeof manifestSchema>;
type Published = { kind: "reel" | "carousel"; mediaId: string; permalink: string };
export type PublishResult = {
  published: Published[];
  campaigns: { kind: string; id: string; name: string }[];
  threads?: { threadsId: string; permalink: string };
};
type Log = (line: string) => void;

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

export class ExistingPostNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExistingPostNotFoundError";
  }
}

const shortcode = (url: string) => url.match(/instagram\.com\/(?:p|reel|reels)\/([^/?#]+)/)?.[1];

async function findExisting(
  auth: MetaAuth,
  igUserId: string,
  kind: "reel" | "carousel",
  ref: string,
  log: Log,
  matchCaption?: string
): Promise<Published> {
  const media = await getUserMedia(auth, 50, igUserId);
  const isKind = (m: (typeof media)[number]) =>
    kind === "reel" ? m.media_product_type === "REELS" : m.media_type === "CAROUSEL_ALBUM";
  const needle = matchCaption?.toLowerCase();
  const matchesCaption = (m: (typeof media)[number]) =>
    !needle || (m.caption ?? "").toLowerCase().includes(needle);
  const found =
    ref === "latest"
      ? media
          .filter((m) => isKind(m) && matchesCaption(m))
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0]
      : media.find((m) => m.permalink && shortcode(m.permalink) === shortcode(ref));
  if (!found?.permalink) {
    const hint = needle ? ` matching "${matchCaption}"` : "";
    throw new ExistingPostNotFoundError(`No ${kind} found for ${ref}${hint} among the last 50 posts`);
  }
  log(`${kind}: existing ${found.permalink} (${found.timestamp})`);
  return { kind, mediaId: found.id, permalink: found.permalink };
}

async function assertReachable(url: string) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) throw new Error(`Media URL not reachable (${res.status}): ${url}`);
}

async function publishReel(auth: MetaAuth, igUserId: string, reel: NonNullable<Manifest["reel"]>, log: Log) {
  const container = await createReelContainer(auth, igUserId, reel);
  log(`reel: container ${container.id}, waiting for Meta to process the video…`);
  await waitForContainer(auth, container.id);
  const media = await publishContainer(auth, igUserId, container.id);
  const { permalink } = await getMediaPermalink(auth, media.id);
  log(`reel: published ${permalink}`);
  return { kind: "reel" as const, mediaId: media.id, permalink };
}

async function publishCarousel(
  auth: MetaAuth,
  igUserId: string,
  carousel: NonNullable<Manifest["carousel"]>,
  log: Log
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
  log(`carousel: published ${permalink}`);
  return { kind: "carousel" as const, mediaId: media.id, permalink };
}

/**
 * Check everything that can be checked without publishing: campaign fields,
 * the account and its token, media reachability, existing posts. With
 * `publish: false` nothing is written anywhere.
 */
export async function runManifest(
  manifest: Manifest,
  {
    publish,
    log = console.log,
    skipExistingLookup = false,
  }: { publish: boolean; log?: Log; skipExistingLookup?: boolean }
): Promise<PublishResult> {
  const needsInstagram = Boolean(
    manifest.reel || manifest.carousel || manifest.existing?.reel || manifest.existing?.carousel
  );
  const account = needsInstagram
    ? await prisma.instagramAccount.findFirst({
        where: { username: manifest.account },
        orderBy: { connectedAt: "desc" },
      })
    : null;
  if (needsInstagram && !account) throw new Error(`No connected Instagram account named ${manifest.account}`);

  let auth: MetaAuth | undefined;
  if (account) {
    const ctx = await createInstagramContext(account);
    if (ctx.provider !== "META") throw new Error("Publishing is only wired for direct Meta connections");
    auth = { accessToken: ctx.accessToken, unifiedLogin: ctx.unifiedLogin };
    const user = await getUserInfo(auth, account.instagramId);
    log(`account: @${user.username} (${account.instagramId}), token OK`);
  }

  // Validate the campaign fields before anything is published, so a typo
  // cannot leave a live post without its auto reply.
  if (manifest.campaign) {
    campaignInput(manifest, { kind: manifest.campaign.attachTo[0], mediaId: "check", permalink: "https://instagram.com/p/check" });
  }

  const urls = [
    manifest.reel?.videoUrl,
    manifest.reel?.coverUrl,
    ...(manifest.carousel?.imageUrls ?? []),
    manifest.threads?.imageUrl,
  ].filter((u): u is string => Boolean(u));
  for (const url of urls) await assertReachable(url);
  log(`media: ${urls.length} URL(s) reachable`);
  if (manifest.threads) log(`threads: @${(await getThreadsToken(log)).username}, token OK`);

  // Read-only, so it runs in a dry run too and shows which post would get the campaign.
  // Skipped when scheduling a future attach to a manually scheduled IG post that isn't live yet.
  const published: Published[] = [];
  if (!skipExistingLookup) {
    for (const kind of ["reel", "carousel"] as const) {
      const ref = manifest.existing?.[kind];
      if (ref) {
        published.push(
          await findExisting(auth!, account!.instagramId, kind, ref, log, manifest.existing?.matchCaption)
        );
      }
    }
  } else if (manifest.existing?.reel || manifest.existing?.carousel) {
    const hint = manifest.existing.matchCaption ? ` (matchCaption: "${manifest.existing.matchCaption}")` : "";
    log(`existing: lookup deferred until scheduled time${hint}`);
  }

  if (!publish) return { published, campaigns: [] };

  if (manifest.reel) published.push(await publishReel(auth!, account!.instagramId, manifest.reel, log));
  if (manifest.carousel) published.push(await publishCarousel(auth!, account!.instagramId, manifest.carousel, log));

  const campaigns: PublishResult["campaigns"] = [];
  for (const post of published) {
    if (!manifest.campaign?.attachTo.includes(post.kind)) continue;
    const input = campaignInput(manifest, post);
    // A rerun or a campaign made in the dashboard must not double the DMs.
    const clash = await prisma.automation.findFirst({
      where: { postId: post.mediaId, isActive: true, keywords: { hasSome: input.keywords } },
      select: { name: true },
    });
    if (clash) {
      log(`campaign: skipped, "${clash.name}" already answers these keywords on the ${post.kind}`);
      continue;
    }
    const created = await createAutomationRecord({
      workspaceId: account!.workspaceId,
      instagramAccountId: account!.id,
      data: input,
    });
    campaigns.push({ kind: post.kind, id: created.id, name: created.name });
    log(`campaign: "${created.name}" active on the ${post.kind}`);
  }

  const result: PublishResult = { published, campaigns };
  if (manifest.threads) result.threads = await publishThreadsPost(manifest.threads, log);
  return result;
}
