/**
 * UX-77 - a session's device in words ("Chrome on Windows"), from its User-Agent, for the "where am
 * I signed in" lists. No parser dependency: the lists need a browser family and an OS, not versions.
 * Order matters - Edge, Opera and Samsung Internet also say "Chrome", and Chrome also says "Safari".
 */

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\b(?:OPR|Opera)\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|CriOS|Chromium)\//, 'Chrome'],
  [/\bVersion\/[\d.]+.*\bSafari\//, 'Safari'],
];

const SYSTEMS: [RegExp, string][] = [
  [/\biPad\b/, 'iPad'],
  [/\b(?:iPhone|iPod)\b/, 'iPhone'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\b(?:Macintosh|Mac OS X)\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
];

function first(table: [RegExp, string][], userAgent: string): string | null {
  return table.find(([pattern]) => pattern.test(userAgent))?.[1] ?? null;
}

/** "Chrome on Windows", "Safari on iPhone", "Firefox", "Android device"; null when unrecognised. */
export function deviceLabelFrom(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null;

  const browser = first(BROWSERS, userAgent);
  const system = first(SYSTEMS, userAgent);

  if (browser && system) return `${browser} on ${system}`;
  if (browser) return browser;
  if (system) return `${system} device`;
  return null;
}
