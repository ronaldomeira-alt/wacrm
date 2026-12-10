/**
 * Strict parser for legacy Supabase Storage URLs that point at the
 * `chat-media` bucket (DEM-018).
 *
 * Historical `messages.media_url` / `document_thumbnail_url` values are
 * public URLs of the form:
 *   {SUPABASE_URL}/storage/v1/object/public/chat-media/account-<uuid>/<file>
 * Most were minted against the old hosted project
 * (`advgpexabtbvkvpqxqjl.supabase.co` — 437/445 media URLs and 13/13
 * thumbnails); the rest against the current self-hosted instance
 * (`NEXT_PUBLIC_SUPABASE_URL`). The bucket is being made private, so
 * these URLs must be turned into short-lived signed URLs against the
 * local Supabase — server-side, with service_role, and only after a
 * tenant check. This module is the single place that decides whether a
 * string really is one of those legacy URLs: an exact-origin allowlist
 * (no wildcards), exact path prefix, and a strict
 * `account-<uuid>/<file>` shape, with traversal/encoding tricks
 * rejected. Pure and client-safe: usable from the browser hook that
 * detects legacy URLs and from the server paths that sign them.
 */

export interface ParsedLegacyChatMediaUrl {
  /** Decoded object path inside the `chat-media` bucket. */
  storagePath: string;
  /** Account UUID extracted from the `account-<uuid>` first segment. */
  accountId: string;
}

/** Hosted Supabase project that minted most historical chat-media URLs. */
const LEGACY_HOSTED_ORIGIN = "https://advgpexabtbvkvpqxqjl.supabase.co";

const CHAT_MEDIA_PUBLIC_PREFIX = "/storage/v1/object/public/chat-media/";

const ACCOUNT_SEGMENT_RE =
  /^account-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The closed allowlist of origins a legacy chat-media URL may come
 * from: the configured Supabase URL (when it is HTTPS — the current
 * self-hosted instance) plus the legacy hosted project. `expected` is
 * resolved per call so tests can pass an explicit origin and the
 * client bundle reads the inlined NEXT_PUBLIC_ value.
 */
export function legacyChatMediaAllowedOrigins(expectedSupabaseUrl?: string): string[] {
  const origins: string[] = [LEGACY_HOSTED_ORIGIN];
  const expected = expectedSupabaseUrl ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (expected) {
    try {
      const url = new URL(expected);
      if (url.protocol === "https:" && url.origin !== LEGACY_HOSTED_ORIGIN) {
        origins.push(url.origin);
      }
    } catch {
      // Misconfigured expected URL: fall back to the legacy origin only.
    }
  }
  return origins;
}

/**
 * True when `input` is an absolute URL on an allowlisted origin with
 * the exact chat-media public prefix — regardless of whether the rest
 * of the path is well-formed. Server signing paths use this to fail
 * closed (throw) on a malformed legacy URL instead of passing it
 * through to Meta/an outbound fetch as if it were a generic external
 * link (which would break silently once the bucket is private).
 */
export function hasLegacyChatMediaPrefix(input: unknown, expectedSupabaseUrl?: string): boolean {
  if (typeof input !== "string" || !input || input.trim() !== input) return false;
  if (input.includes("\\")) return false;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (!legacyChatMediaAllowedOrigins(expectedSupabaseUrl).includes(url.origin)) return false;
  return url.pathname.startsWith(CHAT_MEDIA_PUBLIC_PREFIX);
}

/**
 * Parses `input` as a legacy chat-media public URL, returning the
 * bucket-relative storage path and owning account, or null when the
 * value is anything else (external URL, R2 key, other bucket,
 * malformed/traversal attempt, ...). Never throws.
 */
export function parseLegacyChatMediaUrl(
  input: unknown,
  expectedSupabaseUrl?: string,
): ParsedLegacyChatMediaUrl | null {
  if (typeof input !== "string" || !input || input.trim() !== input) return null;
  // Raw backslashes are path separators to the URL parser for special
  // schemes but literal characters to storage — reject outright.
  // Raw whitespace/control chars can never appear in a minted URL.
  if (/[\s\\]/.test(input)) return null;

  // Reject literal `..` segments on the RAW string, before `new URL()`
  // normalizes them away (DEM-018 Ciclo 1 hardening). Without this a
  // path like `account-<A>/../account-<B>/file` collapses during URL
  // parsing and only the surviving segment is ever inspected — still
  // tenant-checked downstream, but a minted legacy reference never
  // contains a raw `..` segment, so refuse it outright instead of
  // trusting the post-normalization residue. (A filename merely
  // containing `..` inside a longer segment is unaffected.)
  if (input.split("/").some((segment) => segment === "..")) return null;

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }

  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  // Signed/expiring URLs and cache-busters have no place in a stored
  // legacy reference — any query or fragment makes it not one.
  if (url.search || url.hash) return null;
  if (!legacyChatMediaAllowedOrigins(expectedSupabaseUrl).includes(url.origin)) return null;
  if (!url.pathname.startsWith(CHAT_MEDIA_PUBLIC_PREFIX)) return null;

  const remainder = url.pathname.slice(CHAT_MEDIA_PUBLIC_PREFIX.length);
  if (!remainder) return null;

  // Encoded traversal separators must never decode into structure.
  const lowered = remainder.toLowerCase();
  if (
    lowered.includes("%2e") ||
    lowered.includes("%2f") ||
    lowered.includes("%5c") ||
    lowered.includes("%00")
  ) {
    return null;
  }

  const rawSegments = remainder.split("/");
  if (rawSegments.length < 2) return null;

  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (!raw) return null; // empty segment (leading/trailing/double slash)
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null; // malformed percent-encoding
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return null;
    }
    segments.push(decoded);
  }

  const accountMatch = ACCOUNT_SEGMENT_RE.exec(segments[0]);
  if (!accountMatch) return null;

  const accountId = accountMatch[1].toLowerCase();
  return {
    // Rebuild the first segment from the normalized (lowercased) UUID
    // instead of echoing the raw decoded segment (DEM-018 Ciclo 1,
    // CR R5): account folders are minted lowercase, and signing the
    // exact storage path must not depend on the case a historical URL
    // happened to carry. Remaining segments keep their decoded case —
    // filenames are case-sensitive in storage.
    storagePath: [`account-${accountId}`, ...segments.slice(1)].join("/"),
    accountId,
  };
}

/** Pure predicate — client and server share the exact same allowlist. */
export function isLegacyChatMediaUrl(input: unknown, expectedSupabaseUrl?: string): boolean {
  return parseLegacyChatMediaUrl(input, expectedSupabaseUrl) !== null;
}
