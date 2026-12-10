import { NextResponse } from "next/server";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from "@/lib/rate-limit";
import { getR2Bucket, getR2Client, isR2MediaKey } from "@/lib/storage/r2-client";
import { supabaseAdmin } from "@/lib/storage/admin-client";
import { parseLegacyChatMediaUrl, type ParsedLegacyChatMediaUrl } from "@/lib/storage/legacy-chat-media";

/** 24h TTL — allows browser caching, keeps URLs stable across conversation
 *  navigation and long-duration CRM sessions without breaking previews. */
const RESOLVE_TTL_SECONDS = 24 * 60 * 60;

/** Legacy chat-media signed URLs are deliberately short-lived (DEM-018):
 *  these are historical public links being re-issued privately, so they
 *  get minutes, not a day — and are never persisted client-side. */
const LEGACY_CHAT_MEDIA_TTL_SECONDS = 10 * 60;

const MAX_KEYS_PER_REQUEST = 50;

/** Signed URLs in a response must never be stored by a shared cache or
 *  leak through a Referer header (DEM-018, security gate requirement:
 *  every response from this endpoint, success or error). */
function withResolveHeaders<T extends NextResponse>(res: T): T {
  res.headers.set("Cache-Control", "private, no-store");
  res.headers.set("Referrer-Policy", "no-referrer");
  return res;
}

function json(body: unknown, init?: ResponseInit): NextResponse {
  return withResolveHeaders(NextResponse.json(body, init));
}

/**
 * Read path for private-bucket media: turns a bare R2 key — or a legacy
 * `chat-media` public URL (DEM-018) — into a short-TTL signed GET URL,
 * after verifying the caller's own account actually owns it.
 *
 * R2 keys are checked two ways, not one:
 *  1. the key's leading path segment (the account id, by construction
 *     of buildR2MediaKey) must equal the caller's own accountId;
 *  2. a completed `media_objects` row for that exact
 *     (account_id, object_key, visibility='private') must exist.
 *
 * Legacy chat-media URLs are checked by the strict parser in
 * legacy-chat-media.ts (closed origin allowlist, exact prefix,
 * `account-<uuid>/<file>` shape) and the parsed account must equal
 * the caller's accountId — a foreign or malformed URL is `invalid`,
 * never signed. A per-object signing failure (e.g. one of the
 * historical objects that no longer exists in storage) also lands
 * only that key in `invalid`; the rest of the batch still resolves.
 *
 * Public R2 media never goes through this endpoint — its permanent
 * URL is stored directly in the DB and used as-is.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await getCurrentAccount();

    const limit = checkRateLimit(`media-resolve:${userId}`, RATE_LIMITS.mediaResolve);
    if (!limit.success) return withResolveHeaders(rateLimitResponse(limit));

    const body = await request.json();
    const { keys } = body as { keys?: unknown };

    if (!Array.isArray(keys) || keys.length === 0) {
      return json({ error: "keys must be a non-empty array" }, { status: 400 });
    }
    if (keys.length > MAX_KEYS_PER_REQUEST) {
      return json({ error: `At most ${MAX_KEYS_PER_REQUEST} keys per request` }, { status: 400 });
    }
    if (!keys.every((k) => typeof k === "string")) {
      return json({ error: "keys must be strings" }, { status: 400 });
    }
    const requested = keys as string[];

    // Cheap, no-DB-round-trip rejection first: not a real R2 key at
    // all, or its account segment doesn't match the caller. Legacy
    // chat-media URLs get the same treatment via the strict parser —
    // parsed account must be exactly the caller's.
    const invalid: string[] = [];
    const candidates: string[] = [];
    const legacyCandidates = new Map<string, ParsedLegacyChatMediaUrl>();
    for (const key of requested) {
      const segment = key.split("/")[0];
      if (isR2MediaKey(key) && (segment === accountId || segment === `account-${accountId}`)) {
        candidates.push(key);
        continue;
      }
      const parsedLegacy = parseLegacyChatMediaUrl(key);
      if (parsedLegacy && parsedLegacy.accountId === accountId) {
        legacyCandidates.set(key, parsedLegacy);
      } else {
        invalid.push(key);
      }
    }

    const ownedKeys = new Set<string>();
    const keyToTarget = new Map<string, string>();
    if (candidates.length > 0) {
      const { data: rows, error } = await supabase
        .from("media_objects")
        .select("object_key, normalized_key")
        .eq("account_id", accountId)
        .eq("visibility", "private")
        .eq("status", "completed")
        .in("object_key", candidates);

      if (error) {
        return json({ error: "Failed to verify media ownership" }, { status: 500 });
      }
      for (const r of rows ?? []) {
        ownedKeys.add(r.object_key as string);
        keyToTarget.set(r.object_key as string, (r.normalized_key as string) || (r.object_key as string));
      }
    }

    for (const key of candidates) {
      if (!ownedKeys.has(key)) invalid.push(key);
    }

    const bucket = getR2Bucket();
    const client = getR2Client();
    const expiresAt = Date.now() + RESOLVE_TTL_SECONDS * 1000;
    const legacyExpiresAt = Date.now() + LEGACY_CHAT_MEDIA_TTL_SECONDS * 1000;

    type ResolvedEntry = { key: string; url: string; expiresAt: number };
    const resolved: ResolvedEntry[] = [];

    // Legacy chat-media: sign against the local Supabase with
    // service_role, per item — one missing/foreign object must not
    // fail the whole batch with a 500.
    for (const [key, parsed] of legacyCandidates) {
      try {
        const { data, error } = await supabaseAdmin()
          .storage.from("chat-media")
          .createSignedUrl(parsed.storagePath, LEGACY_CHAT_MEDIA_TTL_SECONDS);
        if (error || !data?.signedUrl) {
          invalid.push(key);
          continue;
        }
        resolved.push({ key, url: data.signedUrl, expiresAt: legacyExpiresAt });
      } catch {
        invalid.push(key);
      }
    }

    const r2Results = await Promise.allSettled(
      candidates
        .filter((key) => ownedKeys.has(key))
        .map(async (key) => {
          const targetKey = keyToTarget.get(key) || key;
          return {
            key,
            url: await getSignedUrl(
              client,
              new GetObjectCommand({
                Bucket: bucket,
                Key: targetKey,
                ResponseCacheControl: "private, max-age=86400, immutable",
              }),
              {
                expiresIn: RESOLVE_TTL_SECONDS,
              },
            ),
            expiresAt,
          };
        }),
    );
    candidates
      .filter((key) => ownedKeys.has(key))
      .forEach((key, i) => {
        const result = r2Results[i];
        if (result.status === "fulfilled") {
          resolved.push(result.value);
        } else {
          invalid.push(key);
        }
      });

    return json({ resolved, invalid });
  } catch (error) {
    console.error("[media/resolve] error:", error);
    return withResolveHeaders(toErrorResponse(error));
  }
}
