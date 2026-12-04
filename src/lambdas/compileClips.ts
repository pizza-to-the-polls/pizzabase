/**
 * Lambda: compileClips
 *
 * Scheduled Clip Factory compilation (every 3 hours via serverless.yml
 * `schedule: rate(3 hours)`). Joins all rendered-but-not-yet-compiled
 * video clips into one reel and posts it to the kit Zapier hook.
 *
 * Flow:
 *   0. Backstop seeding: order media that hasn't become a clip yet is
 *      seeded now (see lib/clip-auto — any sent order is clip worthy).
 *      Newly seeded clips fire their renders and are compiled by the
 *      NEXT run; this run compiles what's already rendered.
 *   1. Gather new content: per-upload clips (compilations excluded via
 *      upload IS NOT NULL) with status in ready/approved/published and
 *      compiled_at NULL, oldest first. None found → log and exit (the
 *      "if there's new content" gate — empty runs never render or post).
 *      At most MAX_MEMBERS_PER_COMPILATION members are compiled per run
 *      (BUG-041); anything beyond the cap stays compiled_at NULL for the
 *      next scheduled run.
 *   2. Download each member's rendered clip.mp4 from the processed bucket.
 *      A member missing its render output is skipped (logged), never
 *      fails the run; if nothing survives, exit like an empty run.
 *   3. Normalize each member to identical stream parameters (30fps,
 *      1080x1920, H.264, silent) so the concat demuxer can join them
 *      with -c copy — the per-clip template renders uniform geometry but
 *      preserves source fps, which is not guaranteed across uploads.
 *   4. Concat → clips/{compilationId}/clip.mp4 + poster.jpg, mark the
 *      members compiled_at, save the compilation Clip (upload NULL,
 *      kit.memberClipIds + kit.photoLinks = source-photo links).
 *   5. Fire-and-forget notifyClipKit — the ZAP_NEW_CLIP Zapier message
 *      with the reel and links to every photo used.
 */

import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { IsNull, Not } from "typeorm";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { initializeDataSource } from "../data-source";
import { Clip } from "../entity/Clip";
import { TARGET_WIDTH, TARGET_HEIGHT } from "../lib/clipTemplate";
import { runFfmpeg } from "../lib/ffmpeg-exec";
import { notifyClipKit } from "../lib/clipKit";
import { seedUnclippedOrderMedia } from "../lib/clip-auto";
import { uploadPermalink } from "../lib/upload-permalink";
import { photoEntryForUpload, ClipPhotoEntry } from "../lib/photo-entry";
import { notifyBugsnag } from "../lib/notifyBugsnag";

const s3 = new S3Client({ region: process.env.AWS_REGION || "us-west-2" });

const PROCESSED_BUCKET = process.env.UPLOAD_S3_BUCKET || "reports.polls.pizza";
const FFMPEG_BIN = process.env.FFMPEG_PATH || "/opt/bin/ffmpeg";

/** Clip statuses eligible for folding into a compilation. */
export const COMPILABLE_STATUSES = ["ready", "approved", "published"];

/**
 * Cap on members folded into one compilation run. Each member's render is
 * downloaded into /tmp before the concat (BUG-041: an election-day backlog
 * of 250+ renders blew the Lambda's ephemeral disk — ffmpeg exited 228
 * ENOSPC, the run failed, members stayed compiled_at NULL, and every
 * 3-hourly retry re-downloaded the same ever-growing backlog). Compiling
 * the oldest slice per run drains the backlog gradually; the next run
 * picks up the remainder.
 */
export const MAX_MEMBERS_PER_COMPILATION = 12;

/**
 * ffmpeg args re-encoding one member render into a uniform, silent
 * segment (same geometry/coder settings the per-clip template uses, plus
 * fps=30). Pure and exported for tests.
 */
export function normalizeArgs(inputPath: string, outputPath: string): string[] {
  return [
    "-y",
    "-i",
    inputPath,
    "-vf",
    `fps=30,scale=${TARGET_WIDTH}:${TARGET_HEIGHT}:force_original_aspect_ratio=increase,` +
      `crop=${TARGET_WIDTH}:${TARGET_HEIGHT},setsar=1,format=yuv420p`,
    "-an",
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "22",
    outputPath,
  ];
}

/** concat-demuxer list file contents. Pure and exported for tests. */
export function concatList(memberFiles: string[]): string {
  return memberFiles.map((f) => `file '${f}'`).join("\n") + "\n";
}

async function getObject(key: string): Promise<Buffer> {
  const obj = await s3.send(
    new GetObjectCommand({ Bucket: PROCESSED_BUCKET, Key: key }),
  );
  if (!obj.Body) throw new Error(`Empty object for ${key}`);
  return Buffer.from(await obj.Body.transformToByteArray());
}

async function putObject(
  key: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: PROCESSED_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
  console.log(`[compile-clips] Uploaded s3://${PROCESSED_BUCKET}/${key}`);
}

/**
 * One scheduled compilation run. Split out of the handler so tests can
 * drive it directly with mocked S3/ffmpeg.
 */
export async function runCompilation(): Promise<Clip | null> {
  // Backstop: seed any order media that hasn't become a clip yet (MMS
  // replies arriving after the order, late media processing, orders placed
  // before placement-time seeding shipped). Never throws.
  await seedUnclippedOrderMedia();

  // Aurora Data API strictness: clip_status is a Postgres enum and can't
  // be compared to text parameters (operator does not exist). Fetch
  // without the status predicate and filter in JS instead.
  const uncompiled = await Clip.find({
    where: { compiledAt: IsNull(), upload: Not(IsNull()) },
    relations: { upload: true },
    order: { createdAt: "ASC" },
  });
  const candidates = uncompiled.filter((clip) =>
    COMPILABLE_STATUSES.includes(clip.status),
  );

  if (candidates.length === 0) {
    console.log("[compile-clips] No new clips to compile — exiting");
    return null;
  }

  // Cap the run: download/normalize only the oldest slice. Everything
  // beyond the cap stays compiled_at NULL for the next scheduled run.
  const selected = candidates.slice(0, MAX_MEMBERS_PER_COMPILATION);
  if (candidates.length > selected.length) {
    console.log(
      `[compile-clips] compiling ${selected.length} of ${candidates.length} pending ` +
        "(capped per run to bound /tmp disk and run duration)",
    );
  }

  const workDir = path.join(os.tmpdir(), `clip-compile-${Date.now()}`);
  let compilation: Clip | null = null;
  try {
    await fs.mkdir(workDir, { recursive: true });

    // Download member renders; skip any clip without render output.
    const memberFiles: string[] = [];
    const members: Clip[] = [];
    for (const clip of selected) {
      const videoKey = (clip.outputPaths || {}).video;
      if (!videoKey) {
        console.warn(
          `[compile-clips] Clip ${clip.id} has no video output — skipping`,
        );
        continue;
      }
      try {
        const bytes = await getObject(videoKey);
        const memberPath = path.join(workDir, `member-${clip.id}.mp4`);
        await fs.writeFile(memberPath, bytes);
        memberFiles.push(memberPath);
        members.push(clip);
      } catch (err) {
        console.warn(
          `[compile-clips] Failed to download clip ${clip.id} (${videoKey}) — skipping:`,
          err,
        );
      }
    }

    if (members.length === 0) {
      console.log("[compile-clips] No downloadable member renders — exiting");
      return null;
    }

    // Normalize every member to identical stream parameters.
    const normalizedFiles: string[] = [];
    for (const memberPath of memberFiles) {
      const normalizedPath = memberPath.replace(/\.mp4$/, ".norm.mp4");
      await runFfmpeg(FFMPEG_BIN, normalizeArgs(memberPath, normalizedPath));
      normalizedFiles.push(normalizedPath);
    }

    // Concat with -c copy (safe post-normalization) and pull a poster
    // frame from the joined reel.
    const listPath = path.join(workDir, "members.txt");
    await fs.writeFile(listPath, concatList(normalizedFiles), "utf8");
    const reelPath = path.join(workDir, "clip.mp4");
    await runFfmpeg(FFMPEG_BIN, [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-c",
      "copy",
      reelPath,
    ]);
    const posterPath = path.join(workDir, "poster.jpg");
    await runFfmpeg(FFMPEG_BIN, [
      "-y",
      "-i",
      reelPath,
      "-frames:v",
      "1",
      "-q:v",
      "2",
      posterPath,
    ]);

    // Persist the compilation clip first so its id names the S3 prefix.
    compilation = new Clip();
    compilation.upload = null;
    compilation.status = "ready";
    // Rich per-photo entries (address, pizzas ordered, restaurant) for
    // every member's source upload.
    const photoEntries: ClipPhotoEntry[] = await Promise.all(
      members.map((clip) => photoEntryForUpload(clip.upload!)),
    );

    compilation.kit = {
      isCompilation: true,
      memberClipIds: members.map((clip) => clip.id),
      photoLinks: members.map((clip) => uploadPermalink(clip.upload!)),
      photos: photoEntries,
    };
    await compilation.save();

    const prefix = `clips/${compilation.id}`;
    compilation.outputPaths = {
      video: `${prefix}/clip.mp4`,
      poster: `${prefix}/poster.jpg`,
    };
    // Compilations skip the volunteer approval gate (they only fold in
    // already-rendered clips of order media) — mark approved so the
    // publish-confirmation loop can close on it.
    compilation.status = "approved";
    compilation.approvedBy = "compile-clips";
    compilation.approvedAt = new Date();
    await compilation.save();

    await putObject(
      compilation.outputPaths.video,
      await fs.readFile(reelPath),
      "video/mp4",
    );
    await putObject(
      compilation.outputPaths.poster,
      await fs.readFile(posterPath),
      "image/jpeg",
    );

    // Mark members compiled so the next run picks up only fresh content.
    const now = new Date();
    for (const member of members) {
      member.compiledAt = now;
      await member.save();
    }

    console.log(
      `[compile-clips] Compilation ${compilation.id} ready: ` +
        `${members.length} clips, photos ${JSON.stringify(
          compilation.kit.photoLinks,
        )}`,
    );

    // Awaited: the handler returns as soon as runCompilation resolves,
    // and Lambda freezes the container — an un-awaited notifyClipKit races
    // the freeze and the #feed-clips post is silently dropped. The .catch
    // is defensive depth (notifyClipKit never throws on its own).
    await notifyClipKit(compilation).catch((err) => {
      console.error("notifyClipKit crashed:", err);
      notifyBugsnag(err instanceof Error ? err : new Error(String(err)));
    });

    return compilation;
  } catch (err) {
    console.error("[compile-clips] Compilation run failed:", err);
    notifyBugsnag(err instanceof Error ? err : new Error(String(err)));
    // A failed run leaves members uncompiled (compiled_at untouched) so
    // the next scheduled run retries them.
    return null;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {
      // Best-effort cleanup; /tmp is ephemeral anyway.
    });
  }
}

export async function handler(event: unknown): Promise<void> {
  console.log(
    `[compile-clips] Scheduled run: ${JSON.stringify(event).slice(0, 200)}`,
  );
  await initializeDataSource();
  await runCompilation();
}
