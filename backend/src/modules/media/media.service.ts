import { randomBytes } from 'node:crypto';

import type { Media, Prisma } from '@prisma/client';

import { RENDITION_PRESETS } from '@shared/constants';
import type {
  DeviceTarget,
  ImageFormat,
  MediaKind,
  MediaSource,
  MediaStatus,
  RenditionLabel,
} from '@shared/enums';
import type { MediaListQuery, MediaUpdateInput } from '@shared/schemas/media';
import type {
  MediaAssetDto,
  MediaConfigDto,
  MediaDetailDto,
  MediaGarbageReportDto,
  MediaUploadResultDto,
  MediaVariantDto,
} from '@shared/types/media';

import { avifEnabled, env } from '../../config/env';
import { logger } from '../../config/logger';
import { storage } from '../../container';
import { buildStorageKey, sha256, type PutResult } from '../../drivers/storage';
import { runInTransaction } from '../../events/outbox';
import type { PageResult } from '../../repositories/helpers';
import {
  mediaRepository,
  type MediaWithDetail,
  type MediaWithVariants,
} from '../../repositories/media.repository';
import { productMediaRepository } from '../../repositories/productMedia.repository';
import { rowLockRepository } from '../../repositories/rowLock.repository';
import { AppError } from '../../utils/AppError';
import { clock } from '../../utils/clock';
import { jsonColumn } from '../../utils/jsonColumn';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';
import { catalogCacheService } from '../catalog-admin/catalogCache.service';

import { imageProcessor, supportsRenditions, type ProcessedOriginal } from './image.processor';
import { mediaFolderService } from './mediaFolder.service';
import { mediaUsageService } from './media-usage.service';
import { validateUpload } from './upload.validator';

const tagsColumn = jsonColumn<string[]>(undefined, 'Media.tagsJson');

/** Drops the cached payloads that render these media (product pages, cards, CMS pages). */
export async function invalidateUsersOf(mediaIds: string[]): Promise<void> {
  const [productSlugs, references] = await Promise.all([
    productMediaRepository.productSlugsForMedia(mediaIds),
    mediaRepository.findReferences(mediaIds),
  ]);
  await catalogCacheService.invalidateMedia(productSlugs, references);
}

/**
 * New bytes get new storage keys: with the same file name the keys would repeat, the clean-up
 * would delete the files just written, and caches keep the old `immutable` URLs for a year.
 */
export function revisedFileName(fileName: string): string {
  return `r${randomBytes(4).toString('hex')}-${fileName}`;
}

/**
 * Deletes the keys an asset no longer points at, never one it still uses. It runs after a switch
 * has landed, so it never fails the caller: a file it could not remove is an orphan, which the
 * media garbage report lists (S5 - the change was made, so it is not answered as a failure).
 */
async function deleteStaleKeys(id: string, oldKeys: string[]): Promise<void> {
  try {
    const current = await mediaRepository.findById(id, true);
    const inUse = new Set(
      current ? [current.path, ...current.variants.map((variant) => variant.path)] : [],
    );
    await storage.deleteMany(
      oldKeys.filter((key) => !key.startsWith('pending/') && !inUse.has(key)),
    );
  } catch (error) {
    logger.warn(
      { err: error, mediaId: id, keys: oldKeys },
      'could not remove the old files of a switched asset: the garbage report lists them',
    );
  }
}

const IMMUTABLE = 'public, max-age=31536000, immutable';

/** The bytes of one attempt and where they go. */
export interface AttemptInput {
  buffer: Buffer;
  mimeType: string;
  /** The name storage keys are built from (a revised one for new bytes on an existing asset). */
  fileName: string;
  folderPath: string;
}

/** Thrown inside an attempt whose row another writer moved on: it removed its own files. */
class AttemptSuperseded extends Error {}

/**
 * S5 - an image its decoder cannot read is the file's fault, never the server's: refused with 422
 * before anything is stored. The decoder's own words go to the log, never to the client.
 */
async function decodeOriginal(
  buffer: Buffer,
  mimeType: string,
  refusal: () => AppError,
): Promise<ProcessedOriginal> {
  try {
    return await imageProcessor.prepareOriginal(buffer, mimeType);
  } catch (error) {
    logger.warn({ err: error, mimeType }, 'an image could not be decoded, so it was refused');
    throw refusal();
  }
}

/** 422 for a file sent in the request (the multipart part `files`) that no decoder can read. */
function unreadableFile(fileName: string): AppError {
  return new AppError(
    422,
    'MEDIA_UNPROCESSABLE',
    `"${fileName}" could not be read as an image. Open it in an image editor, save it again as ` +
      'JPEG or PNG, and upload it again.',
    { field: 'files', fileName },
  );
}

/** 422 for an asset whose stored file no decoder can read: a reprocess has nothing to build from. */
function unreadableStoredFile(media: MediaWithVariants): AppError {
  return new AppError(
    422,
    'MEDIA_UNPROCESSABLE',
    `The stored file of "${media.originalName}" could not be read as an image, so nothing was ` +
      'changed. Replace its file.',
    { id: media.id, fileName: media.originalName },
  );
}

/** Files an attempt wrote and no row records: removed, never failing the caller (gc lists any left). */
export async function removeFiles(keys: string[]): Promise<void> {
  const removable = keys.filter((key) => !key.startsWith('pending/'));
  if (removable.length === 0) return;
  try {
    await storage.deleteMany(removable);
  } catch (error) {
    logger.warn({ err: error, keys: removable }, 'could not remove the files of a failed attempt');
  }
}

async function putOriginal(mediaId: string, input: AttemptInput, original: ProcessedOriginal) {
  const key = buildStorageKey({
    id: mediaId,
    folderPath: input.folderPath,
    originalName: input.fileName,
    mimeType: input.mimeType,
  });
  return storage.put(key, original.buffer, {
    contentType: input.mimeType,
    cacheControl: IMMUTABLE,
  });
}

function originalColumns(put: PutResult, original: ProcessedOriginal) {
  return {
    path: put.key,
    url: put.url,
    sizeBytes: put.size,
    width: original.width || null,
    height: original.height || null,
    dominantColorHex: original.dominantColorHex,
    blurhash: original.blurhash,
    lqipDataUri: original.lqipDataUri,
  };
}

/** Builds and stores renditions (only `labels`, when given), pushing each key to `written`. */
export async function putRenditions(
  mediaId: string,
  input: AttemptInput,
  original: ProcessedOriginal,
  written: string[],
  labels?: readonly string[],
) {
  const variants = [];
  for (const rendition of await imageProcessor.buildRenditions(
    original,
    input.mimeType,
    labels ? { labels } : {},
  )) {
    const put = await storage.put(
      buildStorageKey({
        id: mediaId,
        folderPath: input.folderPath,
        originalName: input.fileName,
        mimeType: input.mimeType,
        label: rendition.label,
        extension: rendition.extension,
      }),
      rendition.buffer,
      {
        contentType: `image/${rendition.extension === 'jpg' ? 'jpeg' : rendition.extension}`,
        cacheControl: IMMUTABLE,
      },
    );
    written.push(put.key);
    variants.push({
      label: rendition.label,
      path: put.key,
      width: rendition.width,
      height: rendition.height,
      sizeBytes: put.size,
      format: rendition.format,
      isDefault: rendition.isDefault,
      deviceTarget: rendition.deviceTarget,
    });
  }
  return variants;
}

/** 409 for bytes another upload is processing: the asset in the way, and what to do. */
function uploadInProgress(id: string, name: string): AppError {
  return new AppError(
    409,
    'MEDIA_UPLOAD_IN_PROGRESS',
    `This file is already being uploaded as "${name}". Wait a few minutes and look for it in the ` +
      'library; if it is not there, upload it again.',
    { id, name },
  );
}

/**
 * What staff read on the row of a failed upload: what to do next. The cause (a driver's message,
 * which can name a server path) goes to the log, never into the row a client reads.
 */
function uploadFailure(originalStored: boolean): string {
  return originalStored
    ? "Building this file's sizes failed. Upload the file again, or reprocess it."
    : 'Storing this file failed. Upload the file again.';
}

/**
 * A-055 - one upload attempt on a row it holds through its `pending/` key (`ownKey`), from an
 * original already decoded: the original, then the renditions and READY in one transaction, each
 * step landing only while the attempt still holds the row. On a failure every file it wrote is
 * removed - except an original the row records, so a reprocess can rebuild from it - and the row is
 * FAILED with the reason, never left PROCESSING for de-duplication to hand out; the error goes on to
 * the caller. An attempt a later upload took the row from stops with 409, leaving the row to that
 * upload.
 */
async function runUpload(
  mediaId: string,
  ownKey: string,
  name: string,
  input: AttemptInput,
  original: ProcessedOriginal,
): Promise<void> {
  const written: string[] = [];
  let stored: string | null = null;

  try {
    const put = await putOriginal(mediaId, input, original);
    written.push(put.key);
    if (!(await mediaRepository.recordOriginal(mediaId, ownKey, originalColumns(put, original)))) {
      throw new AttemptSuperseded();
    }
    stored = put.key;

    const variants = await putRenditions(mediaId, input, original, written);
    const replaced = await mediaRepository.completeProcessing(
      mediaId,
      { path: put.key, status: 'PROCESSING' },
      { status: 'READY', isOptimized: supportsRenditions(input.mimeType), processingError: null },
      variants,
    );
    if (replaced === null) throw new AttemptSuperseded();
  } catch (error) {
    if (error instanceof AttemptSuperseded) {
      await removeFiles(written);
      throw uploadInProgress(mediaId, name);
    }

    await removeFiles(written.filter((key) => key !== stored));
    logger.error(
      { err: error, mediaId },
      'upload failed: its row is FAILED until the file is sent again',
    );
    await mediaRepository
      .failProcessing(mediaId, stored ?? ownKey, uploadFailure(stored !== null))
      .catch((failError: unknown) =>
        // Left PROCESSING: the next upload of the file takes it over once it is stale.
        logger.error({ err: failError, mediaId }, 'could not mark a failed upload FAILED'),
      );
    throw error;
  }
}

export interface UploadInput {
  buffer: Buffer;
  originalName: string;
  declaredMimeType?: string;
  folderId?: string;
  folderPath?: string;
  altText?: string;
  title?: string;
  tags?: string[];
  source?: MediaSource;
  uploadedByType?: string | null;
  uploadedById?: string | null;
  /**
   * A-128: the staff member a staff upload is audited as - the asset's row (or the row a failed
   * upload left, taken over) commits with its audit row. A seed's or a test's upload has none.
   */
  audit?: StatusActor;
}

/** UX-76 - an asset is named by its title, else the name of the file it came from. */
function mediaLabel(media: { title: string | null; originalName: string }): string {
  return media.title ?? media.originalName;
}

function toVariantDto(variant: MediaWithVariants['variants'][number]): MediaVariantDto {
  return {
    id: variant.id,
    label: variant.label as RenditionLabel,
    format: variant.format as ImageFormat,
    url: storage.url(variant.path),
    width: variant.width,
    height: variant.height,
    sizeBytes: variant.sizeBytes,
    isDefault: variant.isDefault,
    deviceTarget: variant.deviceTarget as DeviceTarget,
  };
}

export function toMediaDto(
  media: MediaWithVariants,
  folderPath: string | null = null,
): MediaAssetDto {
  return {
    id: media.id,
    kind: media.kind as MediaKind,
    status: media.status as MediaStatus,
    source: media.source as MediaSource,
    disk: media.disk,
    path: media.path,
    url: storage.url(media.path),
    mimeType: media.mimeType,
    originalName: media.originalName,
    sizeBytes: media.sizeBytes,
    width: media.width,
    height: media.height,
    durationSec: media.durationSec,
    altText: media.altText,
    title: media.title,
    tags: tagsColumn.parse(media.tagsJson, []),
    folderId: media.folderId,
    folderPath,
    checksumSha256: media.checksumSha256,
    dominantColorHex: media.dominantColorHex,
    blurhash: media.blurhash,
    lqipDataUri: media.lqipDataUri,
    focalPoint:
      media.focalPointX === null || media.focalPointY === null
        ? null
        : { x: media.focalPointX, y: media.focalPointY },
    isOptimized: media.isOptimized,
    processingError: media.processingError,
    usageCount: media.usageCount,
    createdAt: media.createdAt.toISOString(),
    updatedAt: media.updatedAt.toISOString(),
    deletedAt: media.deletedAt?.toISOString() ?? null,
    variants: media.variants.map(toVariantDto),
  };
}

function toDetailDto(media: MediaWithDetail): MediaDetailDto {
  return {
    ...toMediaDto(media as unknown as MediaWithVariants, media.folderRef?.path ?? null),
    usage: media.usages.map((usage) => ({
      id: usage.id,
      usageType: usage.usageType as MediaDetailDto['usage'][number]['usageType'],
      entityId: usage.entityId,
      field: usage.field,
      createdAt: usage.createdAt.toISOString(),
    })),
  };
}

/** 409 for a replace or reprocess whose asset another write moved on while it ran. */
function mediaChanged(media: MediaWithVariants): AppError {
  return new AppError(
    409,
    'MEDIA_CHANGED',
    `"${media.originalName}" was changed while its file was being processed, so nothing was ` +
      'saved. Reload it and try again.',
    { id: media.id, name: media.originalName },
  );
}

/**
 * A-055 (class) - new bytes, or the stored original again, for an existing asset, all or nothing.
 * Every file goes under a new key while the asset keeps serving its old ones; then one transaction
 * switches the row and its renditions, only if the row is still at the key and status this run
 * started from; then the old files go. A failure removes what the run wrote and leaves the asset
 * exactly as it was (the error goes on); a run the row moved on under stops with 409 MEDIA_CHANGED.
 */
async function switchFiles(
  existing: MediaWithVariants,
  input: AttemptInput,
  original: ProcessedOriginal,
  identity: Prisma.MediaUncheckedUpdateManyInput = {},
  withSwitch?: (tx: Prisma.TransactionClient) => Promise<void>,
): Promise<void> {
  const written: string[] = [];
  let replaced: string[];

  try {
    const put = await putOriginal(existing.id, input, original);
    written.push(put.key);
    const variants = await putRenditions(existing.id, input, original, written);

    const switched = await mediaRepository.completeProcessing(
      existing.id,
      { path: existing.path, status: existing.status },
      {
        ...identity,
        ...originalColumns(put, original),
        status: 'READY',
        isOptimized: supportsRenditions(input.mimeType),
        processingError: null,
      },
      variants,
      withSwitch,
    );
    if (switched === null) throw new AttemptSuperseded();
    replaced = switched;
  } catch (error) {
    await removeFiles(written);
    if (error instanceof AttemptSuperseded) throw mediaChanged(existing);
    throw error;
  }

  // The renditions the switch replaced, read in its transaction: a backfilled one goes too.
  await deleteStaleKeys(existing.id, [existing.path, ...replaced]);
}

/** A replace or reprocess never runs over an upload that is still processing the asset. */
function assertNotUploading(media: MediaWithVariants): void {
  const staleBefore = clock.now().getTime() - env.MEDIA_UPLOAD_STALE_SECONDS * 1_000;
  if (media.status === 'PROCESSING' && media.updatedAt.getTime() >= staleBefore) {
    throw uploadInProgress(media.id, media.originalName);
  }
}

export const mediaService = {
  toMediaDto,

  config(): MediaConfigDto {
    return {
      maxUploadSizeMb: env.MAX_UPLOAD_SIZE_MB,
      maxUploadFiles: env.MAX_UPLOAD_FILES,
      maxImageDimension: env.MAX_IMAGE_DIMENSION,
      minProductImageDimension: env.MIN_PRODUCT_IMAGE_DIMENSION,
      allowedImageMime: env.ALLOWED_IMAGE_MIME,
      allowedVideoMime: env.ALLOWED_VIDEO_MIME,
      allowedDocMime: env.ALLOWED_DOC_MIME,
      renditions: RENDITION_PRESETS.map((preset) => ({ ...preset })),
      avifEnabled,
      driver: storage.name,
      presignSupported: storage.supportsPresignedUpload,
    };
  },

  /**
   * A-055 - the same bytes are stored once: a READY asset with them is answered as it is
   * (`deduplicated: true`). One whose upload failed, or stopped and fell silent, is taken over -
   * claimed by one predicated update, processed again under new keys and answered as a fresh
   * upload of the same asset, so anything already pointing at it is mended too. One another upload
   * is processing right now is 409 MEDIA_UPLOAD_IN_PROGRESS. An image no decoder can read is 422
   * MEDIA_UNPROCESSABLE, with nothing stored (S5).
   */
  async upload(input: UploadInput): Promise<MediaUploadResultDto> {
    const validated = await validateUpload({
      buffer: input.buffer,
      originalName: input.originalName,
      ...(input.declaredMimeType ? { declaredMimeType: input.declaredMimeType } : {}),
    });

    const checksum = sha256(validated.buffer);
    const existing = await mediaRepository.findByChecksum(checksum);
    if (existing?.status === 'READY') {
      return { media: toMediaDto(existing), deduplicated: true };
    }

    // Decoded before anything is written: not a row, a folder or a file for an unreadable image.
    const original = await decodeOriginal(validated.buffer, validated.mimeType, () =>
      unreadableFile(validated.fileName),
    );

    // A takeover keeps the row's folder unless this upload names one.
    const folder = input.folderId
      ? await mediaFolderService.get(input.folderId)
      : existing && !input.folderPath
        ? null
        : await mediaFolderService.resolveByPath(input.folderPath ?? 'uploads');
    const folderPath = folder?.path ?? existing!.folder;

    // The attempt's own key until its file is stored: a slower attempt can never write over it.
    const ownKey = `pending/${checksum}/${randomBytes(6).toString('hex')}`;
    const described = {
      kind: validated.kind,
      mimeType: validated.mimeType,
      originalName: validated.fileName,
      sizeBytes: validated.sizeBytes,
      source: input.source ?? 'ADMIN_UPLOAD',
      uploadedByType: input.uploadedByType ?? null,
      uploadedById: input.uploadedById ?? null,
    };

    let mediaId: string;
    let previousKeys: string[] = [];

    // A-128: a staff upload's row commits with the asset's (new, or taken over).
    const audit = input.audit;
    if (existing) {
      const staleBefore = new Date(clock.now().getTime() - env.MEDIA_UPLOAD_STALE_SECONDS * 1_000);
      const claimed = await runInTransaction(async (tx) => {
        const taken = await mediaRepository.claimForUpload(
          existing.id,
          staleBefore,
          {
            ...described,
            path: ownKey,
            processingError: null,
            isOptimized: false,
            ...(folder ? { folder: folder.path, folderId: folder.id } : {}),
            ...(input.altText === undefined ? {} : { altText: input.altText }),
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.tags === undefined ? {} : { tagsJson: tagsColumn.serialize(input.tags) }),
          },
          tx,
        );
        if (taken && audit) {
          await auditService.recordActionIn(tx, {
            action: 'UPDATE',
            entity: 'Media',
            entityId: existing.id,
            entityLabel: input.title ?? validated.fileName,
            actor: audit,
            meta: {
              originalName: validated.fileName,
              sizeBytes: validated.sizeBytes,
              uploadedAgain: true,
            },
          });
        }
        return taken;
      });
      if (!claimed) throw uploadInProgress(existing.id, existing.originalName);

      mediaId = existing.id;
      previousKeys = [existing.path, ...existing.variants.map((variant) => variant.path)];
    } else {
      const created = await runInTransaction(async (tx) => {
        const row = await mediaRepository.create(
          {
            ...described,
            disk: storage.name,
            path: ownKey,
            status: 'PROCESSING',
            checksum,
            checksumSha256: checksum,
            altText: input.altText ?? null,
            title: input.title ?? null,
            tagsJson: tagsColumn.serialize(input.tags ?? []),
            folder: folder!.path,
            folderId: folder!.id,
          },
          tx,
        );
        if (audit) {
          await auditService.recordActionIn(tx, {
            action: 'CREATE',
            entity: 'Media',
            entityId: row.id,
            entityLabel: mediaLabel(row),
            actor: audit,
            meta: {
              originalName: row.originalName,
              sizeBytes: row.sizeBytes,
              deduplicated: false,
            },
          });
        }
        return row;
      });
      mediaId = created.id;
    }

    await runUpload(
      mediaId,
      ownKey,
      validated.fileName,
      {
        buffer: validated.buffer,
        mimeType: validated.mimeType,
        // New keys for a takeover, so nothing collides with what the failed attempt left.
        fileName: existing ? revisedFileName(validated.fileName) : validated.fileName,
        folderPath,
      },
      original,
    );

    if (existing) {
      await deleteStaleKeys(mediaId, previousKeys);
      // Whatever already pointed at the failed asset shows it now.
      await invalidateUsersOf([mediaId]);
    }

    const media = await mediaRepository.findById(mediaId);
    return { media: toMediaDto(media!, folderPath), deduplicated: false };
  },

  async list(query: MediaListQuery): Promise<PageResult<MediaAssetDto>> {
    const page = await mediaRepository.list(query);
    return { ...page, items: page.items.map((media) => toMediaDto(media)) };
  },

  async get(id: string): Promise<MediaDetailDto> {
    const media = await mediaRepository.findDetail(id, true);
    if (!media) throw AppError.notFound('Media not found', { id });
    return toDetailDto(media);
  },

  async update(
    id: string,
    input: MediaUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<MediaAssetDto> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });

    const folder = input.folderId ? await mediaFolderService.get(input.folderId) : null;

    // A-128 (S3): nothing versions an asset, so its "before" is read under the row's lock and the
    // edit commits with its audit row.
    const described = (row: MediaWithVariants) => ({
      altText: row.altText,
      title: row.title,
      tags: tagsColumn.parse(row.tagsJson, []),
      folderId: row.folderId,
      focalPointX: row.focalPointX,
      focalPointY: row.focalPointY,
    });
    const updated = await runInTransaction(async (tx) => {
      await rowLockRepository.lock(tx, 'Media', id);
      const before = await mediaRepository.findById(id, true, tx);
      const after = await mediaRepository.update(
        id,
        {
          ...(input.altText === undefined ? {} : { altText: input.altText ?? null }),
          ...(input.title === undefined ? {} : { title: input.title ?? null }),
          ...(input.tags === undefined ? {} : { tagsJson: tagsColumn.serialize(input.tags) }),
          ...(input.focalPoint === undefined
            ? {}
            : {
                focalPointX: input.focalPoint?.x ?? null,
                focalPointY: input.focalPoint?.y ?? null,
              }),
          ...(folder ? { folderId: folder.id, folder: folder.path } : {}),
          ...(input.folderId === null ? { folderId: null } : {}),
        },
        tx,
      );
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'Media',
        entityId: id,
        entityLabel: mediaLabel(after),
        actor,
        changes: auditService.diff(described(before ?? existing), described(after)),
      });
      return after;
    });

    await invalidateUsersOf([id]);
    return toMediaDto(updated, folder?.path ?? null);
  },

  /**
   * Keeps the same media id (and therefore every reference) while swapping the bytes - all or
   * nothing: until the new files are all stored the asset keeps its old ones (A-055 class). A new
   * file no decoder can read is 422 MEDIA_UNPROCESSABLE, and the asset is untouched (S5).
   */
  async replace(
    id: string,
    file: { buffer: Buffer; originalName: string },
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<MediaAssetDto> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });
    assertNotUploading(existing);

    const validated = await validateUpload(file);
    const checksum = sha256(validated.buffer);
    const original = await decodeOriginal(validated.buffer, validated.mimeType, () =>
      unreadableFile(validated.fileName),
    );

    await switchFiles(
      existing,
      {
        buffer: validated.buffer,
        mimeType: validated.mimeType,
        fileName: revisedFileName(validated.fileName),
        folderPath: existing.folder,
      },
      original,
      {
        mimeType: validated.mimeType,
        kind: validated.kind,
        originalName: validated.fileName,
        checksum,
        checksumSha256: checksum,
      },
      // A-128: the new files are switched in with their audit row, in one transaction.
      (tx) =>
        auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Media',
          entityId: id,
          entityLabel: existing.title ?? validated.fileName,
          severity: 'NOTICE',
          actor,
          changes: auditService.diff(
            { originalName: existing.originalName },
            { originalName: validated.fileName },
          ),
          meta: { replacedWith: validated.fileName },
        }),
    );
    // Cached payloads still point at the storage keys just deleted.
    await invalidateUsersOf([id]);

    const media = await mediaRepository.findById(id);
    return toMediaDto(media!);
  },

  /**
   * Re-runs the pipeline from the stored original - after a preset change, or to rebuild an asset
   * whose renditions failed. All or nothing, like a replace. An upload whose file was never stored
   * has nothing to rebuild from: 409 MEDIA_NOT_STORED; a stored file no decoder can read is 422
   * MEDIA_UNPROCESSABLE (S5).
   */
  async reprocess(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<MediaAssetDto> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });
    assertNotUploading(existing);
    if (existing.path.startsWith('pending/')) {
      throw new AppError(
        409,
        'MEDIA_NOT_STORED',
        `"${existing.originalName}" was never stored, so there is nothing to reprocess. Upload the ` +
          'file again.',
        { id, name: existing.originalName },
      );
    }

    const buffer = await storage.get(existing.path);
    const original = await decodeOriginal(buffer, existing.mimeType, () =>
      unreadableStoredFile(existing),
    );
    await switchFiles(
      existing,
      {
        buffer,
        mimeType: existing.mimeType,
        fileName: revisedFileName(existing.originalName),
        folderPath: existing.folder,
      },
      original,
      {},
      // A-128: the rebuilt renditions are switched in with their audit row.
      (tx) =>
        auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity: 'Media',
          entityId: id,
          entityLabel: mediaLabel(existing),
          actor,
          meta: { reprocessed: true },
        }),
    );
    await invalidateUsersOf([id]);

    const media = await mediaRepository.findById(id);
    return toMediaDto(media!);
  },

  async softDelete(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });
    await runInTransaction(async (tx) => {
      await mediaRepository.softDelete(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Media',
        entityId: id,
        entityLabel: mediaLabel(existing),
        actor,
      });
    });
    await invalidateUsersOf([id]);
  },

  async restore(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<MediaAssetDto> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });

    const restored = await runInTransaction(async (tx) => {
      const row = await mediaRepository.restore(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'RESTORE',
        entity: 'Media',
        entityId: id,
        entityLabel: mediaLabel(existing),
        actor,
      });
      return row;
    });
    await invalidateUsersOf([id]);
    return toMediaDto((await mediaRepository.findById(restored.id))!);
  },

  /**
   * Removes the row AND the bytes. Refuses while the asset is referenced unless forced. A-128: the
   * row goes with its audit row, in one transaction, BEFORE its files: a delete that cannot be
   * recorded keeps the asset and every file it serves (the files of one that is recorded go after).
   */
  async hardDelete(
    id: string,
    force = false,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<{ detachedUsages: number; filesDeleted: number }> {
    const existing = await mediaRepository.findById(id, true);
    if (!existing) throw AppError.notFound('Media not found', { id });

    const usages = await mediaUsageService.listFor(id);
    if (usages.length > 0 && !force) {
      throw new AppError(409, 'MEDIA_IN_USE', 'This asset is still in use', {
        usageCount: usages.length,
        usages: usages.map((usage) => ({ usageType: usage.usageType, entityId: usage.entityId })),
      });
    }

    // Read first: a forced detach and the delete cascade both remove the rows naming the users.
    const [productSlugs, references] = await Promise.all([
      productMediaRepository.productSlugsForMedia([id]),
      mediaRepository.findReferences([id]),
    ]);
    const detachedUsages = usages.length > 0 ? await mediaUsageService.detachMedia(id) : 0;
    const keys = [existing.path, ...existing.variants.map((variant) => variant.path)];

    await runInTransaction(async (tx) => {
      await mediaRepository.hardDelete(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'Media',
        entityId: id,
        entityLabel: mediaLabel(existing),
        severity: 'CRITICAL',
        actor,
        meta: { permanent: true, force, detachedUsages },
      });
    });
    const filesDeleted = await storage.deleteMany(
      keys.filter((key) => !key.startsWith('pending/')),
    );

    await catalogCacheService.invalidateMedia(productSlugs, references);
    return { detachedUsages, filesDeleted };
  },

  /** A-128: the assets go with an audit row each, in one transaction: all of them or none. */
  async bulkSoftDelete(ids: string[], actor: StatusActor = SYSTEM_ACTOR): Promise<number> {
    const deletedIds = await runInTransaction(async (tx) => {
      const deleted: string[] = [];
      for (const id of ids) {
        const existing = await mediaRepository.findById(id, true, tx);
        if (!existing) continue;
        await mediaRepository.softDelete(id, tx);
        await auditService.recordActionIn(tx, {
          action: 'DELETE',
          entity: 'Media',
          entityId: id,
          entityLabel: mediaLabel(existing),
          severity: 'WARNING',
          actor,
          meta: { bulk: true, requested: ids.length },
        });
        deleted.push(id);
      }
      return deleted;
    });
    if (deletedIds.length > 0) await invalidateUsersOf(deletedIds);
    return deletedIds.length;
  },

  /**
   * Finds files on disk with no row and rows with no file. Dry run by default: this is a report,
   * not a destructive operation.
   */
  async garbageCollect(dryRun = true): Promise<MediaGarbageReportDto> {
    const [mediaPaths, variantPaths, listed] = await Promise.all([
      mediaRepository.allPaths(),
      mediaRepository.allVariantPaths(),
      storage.list(''),
    ]);

    const known = new Set([...mediaPaths, ...variantPaths].map((row) => row.path));
    const onDisk = new Set(listed.keys);

    const orphanedFiles = listed.keys.filter((key) => !known.has(key));
    const missingFiles = mediaPaths.filter((row) => !onDisk.has(row.path));

    if (!dryRun && orphanedFiles.length > 0) {
      await storage.deleteMany(orphanedFiles);
    }

    return {
      dryRun,
      orphanedFiles,
      missingFiles: missingFiles.map((row) => ({ mediaId: row.id, path: row.path })),
      scannedFiles: listed.keys.length,
      scannedRows: mediaPaths.length + variantPaths.length,
    };
  },

  rawById(id: string): Promise<Media | null> {
    return mediaRepository.findById(id, true) as unknown as Promise<Media | null>;
  },
};
