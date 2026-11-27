import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCarouselContainer,
  createReelContainer,
  waitForContainer,
} from "../lib/meta/client";

const unified = { accessToken: "tok", unifiedLogin: true };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => vi.unstubAllGlobals());

describe("Instagram content publishing", () => {
  it("creates a Reel container on the account node with the token in the body", async () => {
    const fetchMock = vi.fn(async () => json({ id: "c1" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createReelContainer(unified, "1784", { videoUrl: "https://x/v.mp4", caption: "hi", coverUrl: "https://x/c.jpg" })
    ).resolves.toEqual({ id: "c1" });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/graph\.facebook\.com\/v[\d.]+\/1784\/media$/);
    expect(url).not.toContain("tok");
    const body = new URLSearchParams(String(init.body));
    expect(body.get("media_type")).toBe("REELS");
    expect(body.get("video_url")).toBe("https://x/v.mp4");
    expect(body.get("cover_url")).toBe("https://x/c.jpg");
    expect(body.get("share_to_feed")).toBe("true");
    expect(body.get("access_token")).toBe("tok");
  });

  it("polls a container until it is FINISHED", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ id: "c1", status_code: "IN_PROGRESS" }))
      .mockResolvedValueOnce(json({ id: "c1", status_code: "FINISHED" }));
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async () => {});

    await waitForContainer(unified, "c1", { sleep });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("throws when Meta reports the container failed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ id: "c1", status_code: "ERROR", status: "bad codec" })));
    await expect(waitForContainer(unified, "c1", { sleep: async () => {} })).rejects.toThrow(/ERROR: bad codec/);
  });

  it("refuses a carousel outside 2 to 10 items", async () => {
    await expect(createCarouselContainer(unified, "1784", { children: ["a"] })).rejects.toThrow(/2 to 10/);
  });
});
