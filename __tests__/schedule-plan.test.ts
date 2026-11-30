import { describe, expect, it } from "vitest";
import { parseWib, splitByTime } from "../lib/publishing/schedule-plan";
import { manifestSchema } from "../lib/publishing/instagram";

const manifest = manifestSchema.parse({
  account: "acct",
  reel: { videoUrl: "https://x/v.mp4", caption: "r" },
  carousel: { imageUrls: ["https://x/1.jpg", "https://x/2.jpg"], caption: "c" },
  threads: { text: "t", topic: "CPNS 2026" },
  campaign: { attachTo: ["reel", "carousel"], name: "P-2", keywords: ["SKD"], dmMessage: "hi" },
});

describe("schedule plan", () => {
  it("reads times without an offset as WIB", () => {
    expect(parseWib("2026-11-29 19:00").toISOString()).toBe("2026-11-29T12:00:00.000Z");
    expect(parseWib("2026-11-29T19:00Z").toISOString()).toBe("2026-11-29T19:00:00.000Z");
    expect(() => parseWib("besok malam")).toThrow();
  });

  it("splits parts by time and keeps each campaign with its post", () => {
    const reelAt = parseWib("2026-11-29 19:00");
    const later = parseWib("2026-11-30 12:00");
    const rows = splitByTime(manifest, { reel: reelAt, carousel: later, threads: later });

    expect(rows).toHaveLength(2);
    expect(rows[0].parts).toEqual(["reel"]);
    expect(rows[0].manifest.carousel).toBeUndefined();
    expect(rows[0].manifest.campaign).toMatchObject({ attachTo: ["reel"], name: "P-2 (reel)" });
    expect(rows[1].parts).toEqual(["carousel", "threads"]);
    expect(rows[1].manifest.campaign).toMatchObject({ attachTo: ["carousel"], name: "P-2 (carousel)" });
  });

  it("keeps one row and the plain name when everything goes out together", () => {
    const at = parseWib("2026-11-29 19:00");
    const rows = splitByTime(manifest, { reel: at, carousel: at, threads: at });
    expect(rows).toHaveLength(1);
    expect(rows[0].manifest.campaign).toMatchObject({ attachTo: ["reel", "carousel"], name: "P-2" });
  });

  it("refuses a part without a time", () => {
    expect(() => splitByTime(manifest, { reel: parseWib("2026-11-29 19:00") })).toThrow(/carousel/);
  });

  it("supports scheduling a campaign attach for an existing manually scheduled reel", () => {
    const existingManifest = manifestSchema.parse({
      account: "acct",
      existing: { reel: "latest", matchCaption: "HUTAN" },
      campaign: { attachTo: ["reel"], name: "P-17 · HUTAN", keywords: ["HUTAN"], dmMessage: "hi" },
    });
    const at = parseWib("2026-12-01 08:02");
    const rows = splitByTime(existingManifest, { reel: at });
    expect(rows).toHaveLength(1);
    expect(rows[0].parts).toEqual(["reel"]);
    expect(rows[0].manifest.existing).toEqual({ reel: "latest", matchCaption: "HUTAN" });
    expect(rows[0].manifest.campaign).toMatchObject({ attachTo: ["reel"], name: "P-17 · HUTAN" });
  });
});
