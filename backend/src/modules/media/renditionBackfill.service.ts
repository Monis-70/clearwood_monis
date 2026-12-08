import { RENDITION_PRESETS } from '@shared/constants';
import type { ImageFormat } from '@shared/enums';
import type { JobErrorDto } from '@shared/types/jobs';
import type { MediaRenditionBackfillResultDto } from '@shared/types/media';

import { logger } from '../../config/logger';
import { storage } from '../../container';
import { mediaRepository } from '../../repositories/media.repository';
import { AppError } from '../../utils/AppError';

import {
  RENDITION_MIME_TYPES,
  imageFormatFor,
  presetFits,
  renditionFormats,
  type ProcessedOriginal,
} from './image.processor';
import { invalidateUsersOf, putRenditions, removeFiles, revisedFileName } from './media.service';

/**
 * D9 (BC-46) - the `media.renditions.backfill` job: images uploaded before a rendition label
 * existed get the renditions of it they lack, built from their stored original, so the storefront
 * can use the new labels for every image, not only new uploads. Only D9's labels are filled in
 * (each WebP only), never an existing one rebuilt, so every URL already handed out keeps working.
 *
 * Bounded (S7): a page of images at a time in id order, the job's lease renewed between images, and
 * the run stops itself before its time is up (`complete: false`); the next run carries on, since an
 * image already done is skipped without reading its file. A dry run reads no file and writes
 * nothing: it counts what a real run would write and estimates the bytes. One image's failure is
 * reported and never stops the others.
 */

export const BACKFILL_LABELS = ['FULL_BLEED', 'MOBILE_LARGE'] as const;

const PAGE_SIZE = 50;
/** The failures a result lists; `failedCount` has them all. */
const FAILED_LISTED = 100;

type Candidate = Awaited<ReturnType<typeof mediaRepository.renditionCandidates>>[number];

interface Missing {
  label: string;
  format: ImageFormat;
  width: number;
  height: number;
}

export interface BackfillContext {
  /** Between images: renews the job's lease, throws when it is lost or past its time. */
  keepAlive(): Promise<void>;
  progress(processed: number, total: number | null): Promise<void>;
}

/**
 * The renditions of BACKFILL_LABELS this image lacks and is wide enough for, at the size they will
 * be made (`inside`, bound by width, never upscaled).
 */
function missingFor(media: Candidate): Missing[] {
  const sourceFormat = imageFormatFor(media.mimeType);
  if (!sourceFormat || !media.width || !media.height) return [];

  const have = new Set(media.variants.map((variant) => `${variant.label}:${variant.format}`));
  const missing: Missing[] = [];

  for (const preset of RENDITION_PRESETS) {
    if (!(BACKFILL_LABELS as readonly string[]).includes(preset.label)) continue;
    if (!presetFits(preset, media.width)) continue;

    const width = Math.min(preset.width, media.width);
    const height = Math.max(1, Math.round((media.height * width) / media.width));
    for (const format of renditionFormats(preset, sourceFormat)) {
      if (!have.has(`${preset.label}:${format}`)) {
        missing.push({ label: preset.label, format, width, height });
      }
    }
  }
  return missing;
}

/**
 * Roughly the bytes a rendition will take: the bytes per pixel of the image's largest rendition in
 * the same format (or of its original), at the new size.
 */
function estimateBytes(media: Candidate, missing: Missing): number {
  const sample = media.variants
    .filter((variant) => variant.format === missing.format)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const perPixel = sample
    ? sample.sizeBytes / Math.max(1, sample.width * sample.height)
    : media.sizeBytes / Math.max(1, (media.width ?? 1) * (media.height ?? 1));
  return Math.round(perPixel * missing.width * missing.height);
}

/** What a failed image says in the result: no internals, and what to do about it. */
function itemError(error: unknown): JobErrorDto {
  if (error instanceof AppError) return { code: error.code, message: error.message };
  return {
    code: 'MEDIA_RENDITION_FAILED',
    message:
      'Its new sizes could not be built from its stored file. Reprocess the image, or replace ' +
      'its file.',
  };
}

/**
 * Builds and records the missing renditions of one image. 'changed': the image was replaced,
 * reprocessed or deleted meanwhile, so nothing was recorded and the files written were removed.
 */
async function fillIn(
  media: Candidate,
  missing: Missing[],
): Promise<{ label: string; sizeBytes: number }[] | 'changed'> {
  const buffer = await storage.get(media.path);
  const original: ProcessedOriginal = {
    buffer,
    width: media.width!,
    height: media.height!,
    format: imageFormatFor(media.mimeType),
    dominantColorHex: null,
    blurhash: null,
    lqipDataUri: null,
  };

  const written: string[] = [];
  try {
    const variants = await putRenditions(
      media.id,
      {
        buffer,
        mimeType: media.mimeType,
        // New keys: a key is never written twice with different bytes (immutable caching).
        fileName: revisedFileName(media.originalName),
        folderPath: media.folder,
      },
      original,
      written,
      [...new Set(missing.map((entry) => entry.label))],
    );
    if (variants.length === 0) return [];

    const recorded = await mediaRepository.addVariants(media.id, media.path, variants);
    if (recorded === null) {
      await removeFiles(written);
      return 'changed';
    }

    // A rendition another write recorded first keeps its own file; ours goes.
    await removeFiles(written.filter((key) => !recorded.has(key)));
    return variants
      .filter((variant) => recorded.has(variant.path))
      .map((variant) => ({ label: variant.label, sizeBytes: variant.sizeBytes }));
  } catch (error) {
    await removeFiles(written);
    throw error;
  }
}

export const renditionBackfillService = {
  /** One run: every candidate image in id order, until done or `budgetMs` has passed. */
  async run(
    context: BackfillContext,
    options: { dryRun: boolean; budgetMs: number },
  ): Promise<MediaRenditionBackfillResultDto> {
    const startedAt = Date.now();
    const result: MediaRenditionBackfillResultDto = {
      dryRun: options.dryRun,
      complete: false,
      labels: [...BACKFILL_LABELS],
      scanned: 0,
      images: 0,
      renditions: 0,
      bytes: 0,
      byLabel: Object.fromEntries(
        BACKFILL_LABELS.map((label) => [label, { renditions: 0, bytes: 0 }]),
      ),
      skipped: 0,
      failedCount: 0,
      failed: [],
    };
    const count = (label: string, bytes: number): void => {
      result.renditions += 1;
      result.bytes += bytes;
      const entry = result.byLabel[label];
      if (entry) {
        entry.renditions += 1;
        entry.bytes += bytes;
      }
    };

    const total = await mediaRepository.countRenditionCandidates(RENDITION_MIME_TYPES);
    let afterId: string | null = null;
    let outOfTime = false;

    while (!outOfTime) {
      await context.keepAlive();
      const page = await mediaRepository.renditionCandidates(
        afterId,
        PAGE_SIZE,
        RENDITION_MIME_TYPES,
      );
      if (page.length === 0) {
        result.complete = true;
        break;
      }

      const touched: string[] = [];
      for (const media of page) {
        // At least one image per run, so a run always gets somewhere.
        if (result.scanned > 0 && Date.now() - startedAt >= options.budgetMs) {
          outOfTime = true;
          break;
        }
        await context.keepAlive();
        afterId = media.id;
        result.scanned += 1;

        const missing = missingFor(media);
        if (missing.length > 0 && options.dryRun) {
          result.images += 1;
          for (const entry of missing) count(entry.label, estimateBytes(media, entry));
        } else if (missing.length > 0) {
          try {
            const added = await fillIn(media, missing);
            if (added === 'changed') {
              result.skipped += 1;
            } else if (added.length > 0) {
              result.images += 1;
              for (const entry of added) count(entry.label, entry.sizeBytes);
              touched.push(media.id);
            }
          } catch (error) {
            result.failedCount += 1;
            if (result.failed.length < FAILED_LISTED) {
              result.failed.push({
                mediaId: media.id,
                name: media.originalName,
                ...itemError(error),
              });
            }
            logger.warn(
              { err: error, mediaId: media.id },
              'rendition backfill: an image could not be done; the others go on',
            );
          }
        }
        await context.progress(result.scanned, total);
      }

      // Cached payloads list an image's renditions: the new ones show on the next read.
      if (touched.length > 0) await invalidateUsersOf(touched);
    }

    return result;
  },
};
