import type {
  DeviceTarget,
  ImageFormat,
  MediaKind,
  MediaRole,
  MediaSource,
  MediaStatus,
  MediaUsageType,
  RenditionLabel,
} from '../enums';

/** Media DTOs — the shapes the API returns and both frontends consume. */

export interface MediaVariantDto {
  id: string;
  label: RenditionLabel;
  format: ImageFormat;
  url: string;
  width: number;
  height: number;
  sizeBytes: number;
  isDefault: boolean;
  deviceTarget: DeviceTarget;
}

export interface MediaUsageDto {
  id: string;
  usageType: MediaUsageType;
  entityId: string;
  field: string | null;
  createdAt: string;
}

export interface MediaFolderDto {
  id: string;
  name: string;
  slug: string;
  path: string;
  depth: number;
  position: number;
  parentId: string | null;
  isSystem: boolean;
  mediaCount?: number;
  children?: MediaFolderDto[];
}

/** Focal point in basis points of width/height (0–10000) so smart crops survive a resize. */
export interface FocalPoint {
  x: number;
  y: number;
}

export interface MediaAssetDto {
  id: string;
  kind: MediaKind;
  status: MediaStatus;
  source: MediaSource;
  disk: string;
  path: string;
  url: string;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  altText: string | null;
  title: string | null;
  tags: string[];
  folderId: string | null;
  folderPath: string | null;
  checksumSha256: string | null;
  dominantColorHex: string | null;
  blurhash: string | null;
  lqipDataUri: string | null;
  focalPoint: FocalPoint | null;
  isOptimized: boolean;
  processingError: string | null;
  usageCount: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  variants: MediaVariantDto[];
}

export interface MediaDetailDto extends MediaAssetDto {
  usage: MediaUsageDto[];
}

export interface MediaUploadResultDto {
  media: MediaAssetDto;
  /**
   * True when the exact bytes already existed as a READY asset - nothing new was stored. Never true
   * for an asset whose upload failed: the same bytes uploaded again are processed into it (A-055).
   */
  deduplicated: boolean;
}

export interface MediaConfigDto {
  maxUploadSizeMb: number;
  maxUploadFiles: number;
  maxImageDimension: number;
  /** Shortest side a raster image needs to join a product gallery; 0 when not enforced. */
  minProductImageDimension: number;
  allowedImageMime: string[];
  allowedVideoMime: string[];
  allowedDocMime: string[];
  renditions: {
    label: string;
    width: number;
    height?: number;
    fit: string;
    quality: number;
    formats: string[];
    deviceTarget: string;
    /** D9: made at the source's own width from this width up to `width`; none below it. */
    minWidth?: number;
    /** D9: `formats` is the whole list (no source-format copy, no AVIF). */
    formatsOnly?: boolean;
  }[];
  avifEnabled: boolean;
  driver: string;
  presignSupported: boolean;
}

export interface MediaGarbageReportDto {
  dryRun: boolean;
  orphanedFiles: string[];
  missingFiles: { mediaId: string; path: string }[];
  scannedFiles: number;
  scannedRows: number;
}

/**
 * D9 (BC-46) - the `result` of a `media.renditions.backfill` job: the renditions images uploaded
 * before a label existed were given, built from each stored original. A dry run writes nothing and
 * says what a real run would write, its bytes estimated.
 */
export interface MediaRenditionBackfillResultDto {
  dryRun: boolean;
  /** Every image was looked at. False: the run stopped at its time limit; run it again. */
  complete: boolean;
  /** The labels it fills in. */
  labels: string[];
  /** Images looked at. */
  scanned: number;
  /** Images that lacked one of the labels and are wide enough for it. */
  images: number;
  /** Renditions written; in a dry run, how many a real run would write. */
  renditions: number;
  /** Bytes written; in a dry run, roughly how many a real run would write. */
  bytes: number;
  /** The same two counts for each label. */
  byLabel: Record<string, { renditions: number; bytes: number }>;
  /** Images replaced, reprocessed or deleted while they were being done: left as they are. */
  skipped: number;
  /** Images that could not be done. */
  failedCount: number;
  /** The first 100 of them, each with the reason. */
  failed: { mediaId: string; name: string; code: string; message: string }[];
}

/* ------------------------------------------------------------ product media */

export interface ProductMediaItemDto {
  id: string;
  mediaId: string;
  role: MediaRole;
  position: number;
  altText: string | null;
  deviceTarget: DeviceTarget;
  attributeValueId: string | null;
  variantId: string | null;
  media: MediaAssetDto;
}

/* --------------------------------------------------------------- gallery */

export interface GallerySourceDto {
  label: RenditionLabel;
  format: ImageFormat;
  url: string;
  width: number;
  height: number;
}

export interface GalleryItemDto {
  mediaId: string;
  productMediaId: string;
  role: MediaRole;
  /** BC-74 - the file's kind, on every item: what the slot shows (an image, a video, a document). */
  kind?: MediaKind;
  position: number;
  alt: string | null;
  width: number | null;
  height: number | null;
  focalPoint: FocalPoint | null;
  blurhash: string | null;
  lqip: string | null;
  url: string;
  deviceTarget: DeviceTarget;
  /** Set when the asset is tied to a specific colour/finish or variant. */
  attributeValueId: string | null;
  variantId: string | null;
  sources: GallerySourceDto[];
}

export interface ProductGalleryDto {
  productId: string;
  slug: string;
  items: GalleryItemDto[];
}
