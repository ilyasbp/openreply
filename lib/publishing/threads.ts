/**
 * Threads publishing for scheduled posts. The long-lived token lives in the
 * ThreadsAccount table (encrypted like Instagram tokens) so the worker can
 * refresh it after every post: a token is valid 60 days from its last refresh.
 * THREADS_ACCESS_TOKEN in the environment only seeds the table.
 */
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";

const BASE = "https://graph.threads.net/v1.0";

// One topic per post, 1–50 characters, no periods or "&" (Threads rule).
export const threadsTopicSchema = z
  .string()
  .trim()
  .min(1)
  .max(50)
  .refine((t) => !/[.&]/.test(t), "Threads topics cannot contain . or &");

type Log = (line: string) => void;

async function call(token: string, path: string, params: Record<string, string>, method: "GET" | "POST" = "POST") {
  const body = new URLSearchParams({ ...params, access_token: token });
  const res =
    method === "POST" ? await fetch(`${BASE}${path}`, { method, body }) : await fetch(`${BASE}${path}?${body}`);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(`Threads ${path}: ${data.error?.message ?? res.status}`);
  return data;
}

const whoAmI = (token: string) =>
  call(token, "/me", { fields: "id,username" }, "GET") as Promise<{ id: string; username: string }>;

/**
 * Return a working token: the stored one, else THREADS_ACCESS_TOKEN (which is
 * then stored). Throws when neither works, so a schedule can be refused early.
 */
export async function getThreadsToken(log: Log = console.log) {
  const stored = await prisma.threadsAccount.findFirst({ orderBy: { updatedAt: "desc" } });
  if (stored) {
    const token = decryptToken(stored.accessToken);
    try {
      const me = await whoAmI(token);
      return { token, username: me.username };
    } catch (error) {
      log(`threads: stored token failed (${error instanceof Error ? error.message : error})`);
    }
  }
  const envToken = process.env.THREADS_ACCESS_TOKEN;
  if (!envToken) throw new Error("No working Threads token: none stored and THREADS_ACCESS_TOKEN is not set");
  const me = await whoAmI(envToken);
  await saveThreadsToken(me.username, envToken, null);
  log(`threads: stored the token from THREADS_ACCESS_TOKEN for @${me.username}`);
  return { token: envToken, username: me.username };
}

async function saveThreadsToken(username: string, token: string, expiresAt: Date | null) {
  await prisma.threadsAccount.upsert({
    where: { username },
    create: { username, accessToken: encryptToken(token), tokenExpiresAt: expiresAt },
    update: { accessToken: encryptToken(token), tokenExpiresAt: expiresAt },
  });
}

// Allowed once the token is at least 24 hours old; failing is harmless.
async function refreshThreadsToken(username: string, token: string, log: Log) {
  try {
    const res = await fetch(
      `https://graph.threads.net/refresh_access_token?${new URLSearchParams({ grant_type: "th_refresh_token", access_token: token })}`
    );
    const data = await res.json();
    if (!res.ok || !data.access_token) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
    const expiresAt = new Date(Date.now() + data.expires_in * 1000);
    await saveThreadsToken(username, data.access_token, expiresAt);
    log(`threads: token refreshed until ${expiresAt.toISOString().slice(0, 10)}`);
  } catch (error) {
    log(`threads: token not refreshed (${error instanceof Error ? error.message : error})`);
  }
}

export async function publishThreadsPost(
  post: { text: string; imageUrl?: string; topic?: string },
  log: Log = console.log
) {
  const { token, username } = await getThreadsToken(log);
  const container = await call(token, "/me/threads", {
    ...(post.imageUrl ? { media_type: "IMAGE", image_url: post.imageUrl } : { media_type: "TEXT" }),
    text: post.text,
    ...(post.topic ? { topic_tag: post.topic } : {}),
  });
  for (let i = 0; ; i++) {
    const { status, error_message } = await call(token, `/${container.id}`, { fields: "status,error_message" }, "GET");
    if (status === "FINISHED") break;
    if (status === "ERROR" || status === "EXPIRED" || i >= 60) {
      throw new Error(`Threads container ${status}: ${error_message ?? ""}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  const published = await call(token, "/me/threads_publish", { creation_id: container.id });
  const { permalink } = await call(token, `/${published.id}`, { fields: "permalink" }, "GET");
  log(`threads: published ${permalink}`);
  await refreshThreadsToken(username, token, log);
  return { threadsId: published.id as string, permalink: permalink as string };
}
