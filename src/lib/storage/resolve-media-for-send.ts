import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getR2Bucket, getR2Client, isR2MediaKey } from "./r2-client";
import { publicMediaUrlPrefix } from "./media-purpose";
import { supabaseAdmin } from "./admin-client";
import { normalizeMediaObjectInR2 } from "@/lib/media/server-media-normalization";
import { hasLegacyChatMediaPrefix, parseLegacyChatMediaUrl } from "./legacy-chat-media";

/**
 * How long a signed URL minted for an outbound fetch stays valid.
 * Meta fetches media immediately at send time, and
 * generateDocumentPreviewFromUrl fetches immediately server-side too —
 * this only needs to outlast one request, with generous headroom for
 * a retry.
 */
const SEND_TIME_URL_TTL_SECONDS = 10 * 60;

async function resolvePublicKeyToSignedUrl(key: string): Promise<string> {
  const admin = supabaseAdmin();
  const { data: row } = await admin
    .from("media_objects")
    .select("object_key")
    .eq("object_key", key)
    .eq("visibility", "public")
    .eq("status", "completed")
    .maybeSingle();

  if (!row) {
    throw new Error(`Public media object not found or not public for key: ${key}`);
  }

  const client = getR2Client();
  const bucket = getR2Bucket();
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: row.object_key }), {
    expiresIn: SEND_TIME_URL_TTL_SECONDS,
  });
}

/**
 * Resolves a stored `media_url` / `header_media_url` value into
 * something an outside party (Meta's servers, or our own SSRF-guarded
 * fetch in generateDocumentPreviewFromUrl/ensureImageHeaderHandle) can
 * actually GET right now. Never persists the result anywhere — minted
 * fresh on every call, used once, discarded.
 *
 *  - our own `{NEXT_PUBLIC_SITE_URL}/api/media/public/{key}` (built by
 *    media-purpose.ts's buildPublicMediaUrl) — resolved *in process*
 *    to a signed GET URL, never by making an HTTP request to that
 *    route. This matters: `ensureImageHeaderHandle`'s fetch uses
 *    `redirect: 'manual'` as an SSRF guard against a pasted external
 *    URL 3xx-bouncing to an internal address — if this function
 *    instead just returned our own public-media URL unchanged, that
 *    fetch would see the route's 302 and fail the send.
 *  - a legacy `chat-media` public URL (DEM-018 — strict allowlist in
 *    legacy-chat-media.ts) — the bucket is private, so the URL is
 *    re-signed against the local Supabase with service_role. This is
 *    fail-closed: the caller MUST pass its `accountId`, it must match
 *    the account embedded in the path, and a malformed legacy URL on
 *    an allowlisted origin throws instead of passing through raw.
 *  - any other `https://...` — another Supabase bucket's URL, or a
 *    pasted external link — already fetchable, returned as-is.
 *  - `/api/whatsapp/media/...` — the Meta inbound proxy path, needs our
 *    own session auth and is never actually fetchable by an outside
 *    party. Callers should never pass this in for an outbound send —
 *    forward/route.ts re-hosts inbound media before it ever reaches
 *    the send core — so this is a defensive passthrough, not a real
 *    code path.
 *  - anything else — a bare R2 key — is private media, signed into a
 *    short-TTL GET URL.
 */
export async function resolveMediaUrlForSend(
  mediaUrl: string,
  options?: { accountId?: string },
): Promise<string> {
  let publicPrefix: string | null = null;
  try {
    publicPrefix = publicMediaUrlPrefix();
  } catch {
    // NEXT_PUBLIC_SITE_URL unset — this branch can't apply; fall through.
  }
  if (publicPrefix && mediaUrl.startsWith(publicPrefix)) {
    return resolvePublicKeyToSignedUrl(mediaUrl.slice(publicPrefix.length));
  }

  // Legacy chat-media (DEM-018): the bucket is private, so a stored
  // public URL is only fetchable again after re-signing — and signing
  // with service_role is exactly where a cross-tenant IDOR would
  // happen without the account check. Fail closed: no accountId, or
  // an accountId that doesn't match the path, throws. A value that
  // claims the legacy prefix on an allowlisted origin but doesn't
  // parse strictly also throws, rather than leaking through as a
  // generic external URL that breaks (or worse, is fetched raw).
  const parsedLegacy = parseLegacyChatMediaUrl(mediaUrl);
  if (parsedLegacy) {
    if (!options?.accountId) {
      throw new Error(
        "accountId is required to sign a legacy chat-media URL for send (fail-closed, DEM-018).",
      );
    }
    if (parsedLegacy.accountId !== options.accountId) {
      throw new Error(
        "Legacy chat-media URL belongs to a different account; refusing to sign it for send (DEM-018).",
      );
    }
    const { data, error } = await supabaseAdmin()
      .storage.from("chat-media")
      .createSignedUrl(parsedLegacy.storagePath, SEND_TIME_URL_TTL_SECONDS);
    if (error || !data?.signedUrl) {
      throw new Error(
        `Failed to sign legacy chat-media URL for send: ${error?.message ?? "unknown storage error"}`,
      );
    }
    return data.signedUrl;
  }
  if (hasLegacyChatMediaPrefix(mediaUrl)) {
    throw new Error(
      "Malformed legacy chat-media URL; refusing to pass it through unresolved (DEM-018).",
    );
  }

  if (!isR2MediaKey(mediaUrl)) {
    return mediaUrl;
  }

  // Check if this R2 key is an original HEIC that has a normalized JPEG key
  let targetKey = mediaUrl;
  try {
    const admin = supabaseAdmin();
    const { data: row } = await admin
      .from("media_objects")
      .select("account_id, normalized_key, processing_status, content_type")
      .eq("object_key", mediaUrl)
      .maybeSingle();

    if (row?.normalized_key) {
      targetKey = row.normalized_key;
    } else if (
      row?.content_type === "image/heic" ||
      row?.content_type === "image/heif" ||
      mediaUrl.toLowerCase().endsWith(".heic") ||
      mediaUrl.toLowerCase().endsWith(".heif")
    ) {
      if (row?.processing_status === "failed") {
        throw new Error("A imagem não pôde ser convertida para envio ao WhatsApp.");
      }
      // On-demand synchronous normalization fallback so send never fails
      const accountId = row?.account_id || mediaUrl.split("/")[0].replace(/^account-/, "");
      console.log(`[resolveMediaUrlForSend] Normalizing HEIC on-demand for key: ${mediaUrl}`);
      const normResult = await normalizeMediaObjectInR2({
        objectKey: mediaUrl,
        accountId,
      });
      targetKey = normResult.normalizedKey;
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("WhatsApp")) {
      throw err;
    }
    // Fallback to mediaUrl on non-blocking DB lookup error
  }

  const client = getR2Client();
  const bucket = getR2Bucket();
  return getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: targetKey }),
    { expiresIn: SEND_TIME_URL_TTL_SECONDS },
  );
}
