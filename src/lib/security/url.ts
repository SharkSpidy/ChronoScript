// Meeting-URL sanitizer. Only plain https:// URLs are allowed — this blocks javascript:, intent:,
// file:, custom app deep links (zoommtg://, etc.), and credential-smuggling URLs.
// Written without the URL class because React Native's URL polyfill is incomplete.

const MAX_LEN = 2048;
// host: labels of letters/digits/hyphen, at least one dot (or "localhost" is rejected on purpose).
const HTTPS_RE = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)(?::(\d{1,5}))?(?:[/?#][^\s]*)?$/;

export function sanitizeHttpsUrl(raw: string): string | null {
  const url = raw.trim();
  if (url.length === 0 || url.length > MAX_LEN) return null;
  // Control chars, whitespace, backslashes and angle brackets have no business in a meeting link.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s\\<>"'`]/.test(url)) return null;
  const m = HTTPS_RE.exec(url);
  if (!m) return null;
  const authority = url.slice('https://'.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority.includes('@')) return null; // userinfo (https://good.com@evil.com)
  const port = m[2] ? Number(m[2]) : 443;
  if (port < 1 || port > 65535) return null;
  return url;
}

export function isSafeHttpsUrl(raw: string): boolean {
  return sanitizeHttpsUrl(raw) !== null;
}
