/**
 * Cross-app constants. Values that an admin may ever want to change do NOT belong here (R8) —
 * they live in the `AppSetting` table.
 */

export const APP_NAME = 'ClearWood Furnitures';
export const APP_TAGLINE = '100% in-house manufacturing. Zero outsourcing.';

/** Reserved ports — never change (see docs/PROJECT_CONTEXT.md §4). */
export const PORTS = {
  API: 7180,
  WEB: 7181,
  ADMIN: 7182,
  /** reserved for later */
  ADMINER: 7183,
  /** reserved for later */
  MYSQL: 3380,
  /** reserved for later */
  REDIS: 6380,
} as const;

export const API_PREFIX = '/api/v1';

export const CURRENCY = 'INR';
export const CURRENCY_SYMBOL = '\u20B9';
export const CURRENCY_LOCALE = 'en-IN';

/** R5 — list endpoint contract. */
export const PAGINATION = {
  DEFAULT_PAGE: 1,
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
  DEFAULT_ORDER: 'desc',
} as const;

/** Header used to correlate a request across the frontends, the API and the logs. */
export const REQUEST_ID_HEADER = 'x-request-id';

/**
 * The one rendition ladder. The image processor derives every variant from this list and the admin
 * UI renders the same table, so a new size is a one-line change here. Clients choose renditions by
 * label, so a label's size never changes: a new size is a new label (D9).
 *
 * `formats` is the *extra* formats to emit; the source format is always emitted as well, and AVIF is
 * appended when `ENABLE_AVIF=true` - unless `formatsOnly` is set. `fit: 'inside'` never upscales;
 * `cover` crops to an exact box.
 */
export interface RenditionPreset {
  label: string;
  width: number;
  height?: number;
  fit: 'inside' | 'cover';
  quality: number;
  formats: string[];
  /** Which surface the rendition is aimed at — mirrors DeviceTarget. */
  deviceTarget: 'ALL' | 'MOBILE' | 'DESKTOP';
  /**
   * `inside` only: the narrowest this rendition is made at. A source at least this wide but
   * narrower than `width` gives it at the source's own width (never upscaled); a narrower source
   * gives none. Absent: `width`, so any source narrower than `width` gives none.
   */
  minWidth?: number;
  /**
   * `formats` is the whole list: no copy in the source format and no AVIF, so the rendition is
   * stored once (D9; A-177 must not grow). Absent on the older labels, which emit both.
   */
  formatsOnly?: boolean;
}

export const RENDITION_PRESETS: readonly RenditionPreset[] = [
  {
    label: 'THUMB',
    width: 160,
    fit: 'inside',
    quality: 75,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  {
    label: 'SMALL',
    width: 320,
    fit: 'inside',
    quality: 78,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  {
    label: 'MEDIUM',
    width: 640,
    fit: 'inside',
    quality: 82,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  {
    label: 'LARGE',
    width: 1024,
    fit: 'inside',
    quality: 82,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  {
    label: 'XLARGE',
    width: 1600,
    fit: 'inside',
    quality: 82,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  {
    label: 'MOBILE',
    width: 750,
    fit: 'inside',
    quality: 80,
    formats: ['WEBP'],
    deviceTarget: 'MOBILE',
  },
  {
    label: 'DESKTOP',
    width: 1920,
    fit: 'inside',
    quality: 82,
    formats: ['WEBP'],
    deviceTarget: 'DESKTOP',
  },
  {
    label: 'SQUARE',
    width: 800,
    height: 800,
    fit: 'cover',
    quality: 82,
    formats: ['WEBP'],
    deviceTarget: 'ALL',
  },
  /**
   * D9 (BC-46): full-bleed slots (hero slides, banners) on large screens - 2560 wide, or the
   * source's own width from 1920, never upscaled. WebP only.
   */
  {
    label: 'FULL_BLEED',
    width: 2560,
    minWidth: 1920,
    fit: 'inside',
    quality: 82,
    formats: ['WEBP'],
    formatsOnly: true,
    deviceTarget: 'DESKTOP',
  },
  /** D9 (BC-46): a full-width image on a phone at 2-3x, larger than MOBILE. WebP only. */
  {
    label: 'MOBILE_LARGE',
    width: 1080,
    fit: 'inside',
    quality: 80,
    formats: ['WEBP'],
    formatsOnly: true,
    deviceTarget: 'MOBILE',
  },
] as const;

/**
 * The renditions a product CARD carries (listing, related, recently viewed, wishlist, CMS grids),
 * from the ladder's documented uses: SMALL for list rows and small cards, MEDIUM for product cards
 * (PROJECT_CONTEXT §13), and SQUARE - the only `cover` preset - so a 1:1 card frame gets a true
 * 800 x 800 crop whatever the source ratio (§51). Each comes in every format the ladder emitted,
 * and the card keeps the original's `url` as its last fallback. Galleries and the PDP still
 * receive the whole ladder.
 */
export const CARD_RENDITION_LABELS = ['SMALL', 'MEDIUM', 'SQUARE'] as const;

/**
 * The renditions each public image slot carries when a payload resolves a media id into a
 * `PublicImageDto` (PROJECT_CONTEXT §51). One place, so a slot's ladder is a one-line change.
 */
export const PUBLIC_IMAGE_RENDITIONS = {
  /**
   * Category and collection banners, banner placements: full-bleed slots, so they also carry the
   * D9 renditions (FULL_BLEED for large screens, MOBILE_LARGE for phones; BC-46).
   */
  banner: ['DESKTOP', 'MOBILE', 'LARGE', 'XLARGE', 'FULL_BLEED', 'MOBILE_LARGE'],
  collectionBanner: ['DESKTOP', 'MOBILE', 'LARGE', 'FULL_BLEED', 'MOBILE_LARGE'],
  collectionImage: ['MEDIUM', 'LARGE'],
  /** Category tiles on a landing page (BC-11: LARGE for a ~330 CSS px tile at 2x). */
  categoryTile: ['SMALL', 'MEDIUM', 'LARGE'],
  /**
   * Category tree nodes (`CategoryNode`: the tree, a category detail and its children), which the
   * storefront shows as 4:5 tiles (BC-11). Navigation icons keep `icon`.
   */
  treeTile: ['SMALL', 'MEDIUM', 'LARGE'],
  /** Navigation icons. */
  icon: ['THUMB', 'SMALL'],
  swatch: ['THUMB'],
  storePhoto: ['MEDIUM', 'LARGE'],
  avatar: ['THUMB', 'SMALL'],
} as const satisfies Record<string, readonly string[]>;

/** System media folders created by the seed; `isSystem` rows cannot be renamed or deleted. */
export const SYSTEM_MEDIA_FOLDERS = [
  'products',
  'categories',
  'collections',
  'brands',
  'swatches',
  'cms',
  'banners',
  'avatars',
  'seed',
  'uploads',
] as const;

/** Longest edge of a stored original; anything larger is downscaled on upload. */
export const MAX_MEDIA_DEPTH = 4;

/**
 * The longest folder path an upload may name ("products/sofas/fabric"). Every storage key starts
 * with it and adds at most 108 characters (`/yyyy/mm/`, the asset's id, its file name, a rendition
 * label and an extension) to fit `Media.path`'s 255.
 */
export const MEDIA_FOLDER_PATH_MAX_LENGTH = 147;

/** The widest mega-menu the storefront lays out; navigation items may use columns 0..this. */
export const NAVIGATION_MENU_COLUMN_MAX = 10;

/**
 * The 36 Indian states and union territories with their GST state codes.
 *
 * This is a statutory list, not editable business data, so it belongs here rather than in
 * `AppSetting` (R8). Address validation, the address form and the Prompt 6 place-of-supply logic
 * all read the same `code`, which is why CGST/SGST vs IGST can never disagree with the address.
 */
export interface IndianState {
  /** Two-letter ISO 3166-2:IN subdivision code, used everywhere as `stateCode`. */
  code: string;
  name: string;
  /** Numeric GST state code as printed on a GSTIN. */
  gstCode: string;
  isUnionTerritory: boolean;
}

export const INDIAN_STATES: readonly IndianState[] = [
  { code: 'AN', name: 'Andaman and Nicobar Islands', gstCode: '35', isUnionTerritory: true },
  { code: 'AP', name: 'Andhra Pradesh', gstCode: '37', isUnionTerritory: false },
  { code: 'AR', name: 'Arunachal Pradesh', gstCode: '12', isUnionTerritory: false },
  { code: 'AS', name: 'Assam', gstCode: '18', isUnionTerritory: false },
  { code: 'BR', name: 'Bihar', gstCode: '10', isUnionTerritory: false },
  { code: 'CH', name: 'Chandigarh', gstCode: '04', isUnionTerritory: true },
  { code: 'CT', name: 'Chhattisgarh', gstCode: '22', isUnionTerritory: false },
  {
    code: 'DH',
    name: 'Dadra and Nagar Haveli and Daman and Diu',
    gstCode: '26',
    isUnionTerritory: true,
  },
  { code: 'DL', name: 'Delhi', gstCode: '07', isUnionTerritory: true },
  { code: 'GA', name: 'Goa', gstCode: '30', isUnionTerritory: false },
  { code: 'GJ', name: 'Gujarat', gstCode: '24', isUnionTerritory: false },
  { code: 'HP', name: 'Himachal Pradesh', gstCode: '02', isUnionTerritory: false },
  { code: 'HR', name: 'Haryana', gstCode: '06', isUnionTerritory: false },
  { code: 'JH', name: 'Jharkhand', gstCode: '20', isUnionTerritory: false },
  { code: 'JK', name: 'Jammu and Kashmir', gstCode: '01', isUnionTerritory: true },
  { code: 'KA', name: 'Karnataka', gstCode: '29', isUnionTerritory: false },
  { code: 'KL', name: 'Kerala', gstCode: '32', isUnionTerritory: false },
  { code: 'LA', name: 'Ladakh', gstCode: '38', isUnionTerritory: true },
  { code: 'LD', name: 'Lakshadweep', gstCode: '31', isUnionTerritory: true },
  { code: 'MH', name: 'Maharashtra', gstCode: '27', isUnionTerritory: false },
  { code: 'ML', name: 'Meghalaya', gstCode: '17', isUnionTerritory: false },
  { code: 'MN', name: 'Manipur', gstCode: '14', isUnionTerritory: false },
  { code: 'MP', name: 'Madhya Pradesh', gstCode: '23', isUnionTerritory: false },
  { code: 'MZ', name: 'Mizoram', gstCode: '15', isUnionTerritory: false },
  { code: 'NL', name: 'Nagaland', gstCode: '13', isUnionTerritory: false },
  { code: 'OR', name: 'Odisha', gstCode: '21', isUnionTerritory: false },
  { code: 'PB', name: 'Punjab', gstCode: '03', isUnionTerritory: false },
  { code: 'PY', name: 'Puducherry', gstCode: '34', isUnionTerritory: true },
  { code: 'RJ', name: 'Rajasthan', gstCode: '08', isUnionTerritory: false },
  { code: 'SK', name: 'Sikkim', gstCode: '11', isUnionTerritory: false },
  { code: 'TG', name: 'Telangana', gstCode: '36', isUnionTerritory: false },
  { code: 'TN', name: 'Tamil Nadu', gstCode: '33', isUnionTerritory: false },
  { code: 'TR', name: 'Tripura', gstCode: '16', isUnionTerritory: false },
  { code: 'UP', name: 'Uttar Pradesh', gstCode: '09', isUnionTerritory: false },
  { code: 'UT', name: 'Uttarakhand', gstCode: '05', isUnionTerritory: false },
  { code: 'WB', name: 'West Bengal', gstCode: '19', isUnionTerritory: false },
] as const;

export const INDIAN_STATE_CODES: readonly string[] = INDIAN_STATES.map((state) => state.code);

export function findIndianState(codeOrName: string): IndianState | undefined {
  const needle = codeOrName.trim().toLowerCase();
  return INDIAN_STATES.find(
    (state) => state.code.toLowerCase() === needle || state.name.toLowerCase() === needle,
  );
}

/** Ten digits starting 6-9, optionally +91 / 0 prefixed. */
export const INDIAN_PHONE_PATTERN = /^(?:\+?91[-\s]?|0)?[6-9]\d{9}$/;
export const INDIAN_PINCODE_PATTERN = /^[1-9][0-9]{5}$/;

/**
 * A-201: the id `GET /wishlists` answers for a shopper's default list before anything is saved to
 * it (a read stores no list). Every `/wishlists/{id}` path takes it for the shopper's default list;
 * the first write that stores something creates the list and answers it under its own id.
 */
export const DEFAULT_WISHLIST_ID = 'default';

/** Strips the country prefix so one customer never has two spellings of the same number. */
export function normalisePhone(input: string): string {
  const digits = input.replace(/[^\d]/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}
