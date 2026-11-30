import { manifestSchema, type Manifest } from "@/lib/publishing/instagram";

export const PARTS = ["reel", "carousel", "threads"] as const;
export type Part = (typeof PARTS)[number];

export function parseWib(value: string): Date {
  const iso = value.trim().replace(" ", "T");
  const withZone = /([+-]\d\d:?\d\d|Z)$/.test(iso) ? iso : `${iso}+07:00`;
  const date = new Date(withZone);
  if (Number.isNaN(date.getTime())) throw new Error(`Not a time: "${value}" (use "YYYY-MM-DD HH:mm")`);
  return date;
}

/** One manifest per distinct publish time. */
export function splitByTime(manifest: Manifest, times: Partial<Record<Part, Date>>) {
  const groups = new Map<number, Part[]>();
  for (const part of PARTS) {
    const hasNew = Boolean(manifest[part]);
    const hasExisting = part !== "threads" && Boolean(manifest.existing?.[part]);
    if (!hasNew && !hasExisting) continue;
    const at = times[part];
    if (!at) throw new Error(`No time for the ${part}: pass --at or --${part}-at`);
    groups.set(at.getTime(), [...(groups.get(at.getTime()) ?? []), part]);
  }
  const attachTo = manifest.campaign?.attachTo ?? [];
  return [...groups.entries()].map(([time, parts]) => {
    const row: Manifest = { account: manifest.account };
    for (const part of parts) {
      if (manifest[part]) {
        (row as Record<string, unknown>)[part] = manifest[part];
      } else if (part !== "threads" && manifest.existing?.[part]) {
        row.existing = {
          ...(row.existing ?? {}),
          [part]: manifest.existing[part],
          ...(manifest.existing.matchCaption ? { matchCaption: manifest.existing.matchCaption } : {}),
        };
      }
    }
    const mine = attachTo.filter((kind) => parts.includes(kind));
    if (manifest.campaign && mine.length > 0) {
      // Split rows each carry one post, so keep the "(reel)"/"(carousel)" suffix
      // the combined run would have added.
      const name = String(manifest.campaign.name ?? "Campaign");
      row.campaign = {
        ...manifest.campaign,
        attachTo: mine,
        name: attachTo.length > 1 && mine.length === 1 ? `${name} (${mine[0]})` : name,
      };
    }
    return { publishAt: new Date(time), parts, manifest: manifestSchema.parse(row) };
  });
}

