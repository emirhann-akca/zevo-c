/**
 * Smart screen-recording ingester.
 *
 * Takes a LONG, messy screen recording of the Zevo app (the kind you film walking through every
 * screen — full of junk: the phone home screen, loading spinners, mis-taps, fast scrolls,
 * transitions) and uses Gemini Vision to AUTOMATICALLY keep only the clean, steady, usable
 * feature screens. For each good run it cuts a clip, conforms it to a vivid 9:16 1080x1920, and
 * names it by the feature it shows — so you never hand-scrub a recording again.
 *
 * Usage:
 *   npm run ingest -- "C:\\path\\to\\recording.mp4" [--every 3] [--min 2.5] [--out videos/auto]
 *
 * Output: trimmed, colour-graded clips in <out> + a printed manifest-entry suggestion block.
 */
import { config } from "dotenv";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateWithLocalImages } from "../src/llm.ts";

config();
const execp = promisify(exec);

// Vivid grade so the dark-navy UI reads alive & colourful (lifts shadows, pops emerald) — matches
// what we want on screen-record footage that otherwise looks flat/black.
const VIVID = "eq=contrast=1.10:brightness=0.05:saturation=1.42:gamma=1.12,vibrance=intensity=0.28";
// Conform any phone aspect to a full-bleed 9:16 1080x1920 (crops the OS status bar + nav).
const CONFORM = `scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,unsharp=5:5:0.6:5:5:0.0`;

interface FrameVerdict {
  idx: number;
  good: boolean;
  feature: string; // kebab-case feature slug, or "junk"
  reason: string;
}

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

async function probeDuration(path: string): Promise<number> {
  const { stdout } = await execp(`ffprobe -v error -show_entries format=duration -of csv=p=0 "${path}"`);
  return parseFloat(stdout.trim()) || 0;
}

/** Ask Gemini Vision to classify a batch of frames. Robust to truncated JSON. */
async function classify(framePaths: string[], times: number[]): Promise<FrameVerdict[]> {
  const system = `You are curating frames from a screen recording of the Zevo app (an AI fitness/sports app, dark-navy UI with emerald-green #10DC78 accents, Turkish labels). For EACH frame decide if it is a CLEAN, STEADY, USABLE shot of a real app FEATURE worth putting in an ad.

GOOD (good:true): a crisp, fully-loaded app feature screen — e.g. home dashboard / step counter, nutrition & meals, weight graph, AI coach chat, onboarding question (age/height/weight/sport/health), workout plan, program-ready, live AI form-check skeleton. Give it a short kebab-case "feature" slug (e.g. "home-dashboard", "nutrition", "ai-coach", "onboarding-age", "onboarding-health", "form-check", "weight-graph", "program-ready").

JUNK (good:false, feature:"junk"): the phone OS home screen / app icons, a loading spinner or splash, a half-loaded screen, a blurry/motion-smeared frame mid-scroll, a transition/animation between screens, a keyboard-open fumble, a settings/permission popup, anything not clearly a finished feature screen.

Reply ONLY a JSON array, one object per frame IN ORDER:
[{"idx":0,"good":true,"feature":"home-dashboard","reason":"<=8 words"}, ...]`;
  const user = `Classify these ${framePaths.length} frames (sampled at t≈ ${times.map((t) => t.toFixed(0) + "s").join(", ")}).`;
  const out = await generateWithLocalImages({ system, user, imagePaths: framePaths, model: "fast", maxOutputTokens: 8192 });
  const cleaned = out.trim().replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const objs = cleaned.match(/\{[^{}]*\}/g) ?? [];
  return objs
    .map((o) => { try { return JSON.parse(o) as FrameVerdict; } catch { return null; } })
    .filter((x): x is FrameVerdict => x != null);
}

async function main() {
  const input = process.argv[2];
  if (!input || input.startsWith("--")) {
    console.error('Usage: npm run ingest -- "<recording.mp4>" [--every 3] [--min 2.5] [--out videos/auto]');
    process.exit(1);
  }
  if (!existsSync(input)) { console.error(`Not found: ${input}`); process.exit(1); }
  const every = parseFloat(arg("every", "3"));
  const minSeg = parseFloat(arg("min", "2.5"));
  const outDir = resolve(arg("out", "brand-assets/videos/auto"));
  await mkdir(outDir, { recursive: true });
  const tmp = resolve(".ingest-frames");
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  await mkdir(tmp, { recursive: true });

  const dur = await probeDuration(input);
  const times: number[] = [];
  for (let t = 1; t < dur; t += every) times.push(t);
  console.log(`[ingest] ${input} — ${dur.toFixed(0)}s, sampling ${times.length} frames @${every}s`);

  // 1) extract frames
  const framePaths: string[] = [];
  for (let i = 0; i < times.length; i++) {
    const fp = join(tmp, `f${String(i).padStart(3, "0")}.jpg`);
    await execp(`ffmpeg -y -ss ${times[i]} -i "${input}" -frames:v 1 -vf scale=-1:360 -q:v 5 "${fp}"`).catch(() => {});
    if (existsSync(fp)) framePaths.push(fp);
  }

  // 2) classify in batches of 10
  const verdicts: FrameVerdict[] = [];
  for (let b = 0; b < framePaths.length; b += 10) {
    const batch = framePaths.slice(b, b + 10);
    const bt = times.slice(b, b + 10);
    try {
      const res = await classify(batch, bt);
      res.forEach((v) => verdicts.push({ ...v, idx: v.idx + b }));
      console.log(`[ingest] classified ${Math.min(b + 10, framePaths.length)}/${framePaths.length}`);
    } catch (e) {
      console.warn(`[ingest] batch ${b} failed:`, (e as Error).message);
    }
  }

  // 3) group consecutive GOOD frames sharing a feature into segments
  type Seg = { feature: string; start: number; end: number };
  const segs: Seg[] = [];
  for (const v of verdicts.sort((a, b) => a.idx - b.idx)) {
    if (!v.good || v.feature === "junk") continue;
    const t = times[v.idx];
    const last = segs[segs.length - 1];
    if (last && last.feature === v.feature && t - last.end <= every * 1.6) {
      last.end = t;
    } else {
      segs.push({ feature: v.feature, start: t, end: t });
    }
  }
  // pad + keep only segments long enough
  const kept = segs
    .map((s) => ({ ...s, start: Math.max(0, s.start - every / 2), end: Math.min(dur, s.end + every / 2) }))
    .filter((s) => s.end - s.start >= minSeg);

  if (kept.length === 0) {
    console.log("[ingest] no clean segments found — try a smaller --every or a better recording.");
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    return;
  }

  // 4) cut + conform + grade each segment (best feature instance = longest)
  const byFeature = new Map<string, Seg>();
  for (const s of kept) {
    const cur = byFeature.get(s.feature);
    if (!cur || s.end - s.start > cur.end - cur.start) byFeature.set(s.feature, s);
  }
  console.log(`\n[ingest] keeping ${byFeature.size} clean feature clips:`);
  const suggestions: string[] = [];
  for (const [feature, s] of byFeature) {
    const out = join(outDir, `clean-${feature}.mp4`);
    const len = (s.end - s.start).toFixed(2);
    await execp(`ffmpeg -y -ss ${s.start.toFixed(2)} -i "${input}" -t ${len} -vf "${CONFORM},${VIVID}" -c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 18 -an "${out}"`);
    console.log(`  ✓ clean-${feature}.mp4  (${s.start.toFixed(1)}–${s.end.toFixed(1)}s, ${len}s)`);
    suggestions.push(`{ "id": "${feature}", "type": "video", "path": "videos/auto/clean-${feature}.mp4", "feature": "feature-demo", "description": "Clean native Zevo ${feature} screen.", "tags": ["${feature}","ui","clean"] }`);
  }
  console.log(`\n[ingest] manifest-entry suggestions (add the ones you want to brand-assets/manifest.json):`);
  console.log("  " + suggestions.join(",\n  "));
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

main().catch((e) => { console.error(e); process.exit(1); });
