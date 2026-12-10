import { afterEach, describe, expect, it } from "vitest";
import {
  hasLegacyChatMediaPrefix,
  isLegacyChatMediaUrl,
  parseLegacyChatMediaUrl,
} from "./legacy-chat-media";

// ---------------------------------------------------------------------------
// DEM-018: strict parser for legacy chat-media public URLs. The whole
// security model of the migration rests on this allowlist being exact:
// every non-conforming string must come back null, never a best-effort
// parse that a later signing step trusts.
// ---------------------------------------------------------------------------

const ACCT = "11111111-2222-3333-4444-555555555555";
const SELF_HOSTED = "https://supabase.ronaldomeira.com.br";
const LEGACY_HOST = "https://advgpexabtbvkvpqxqjl.supabase.co";

function legacyUrl(origin: string, path = `account-${ACCT}/2026/01/photo.jpg`) {
  return `${origin}/storage/v1/object/public/chat-media/${path}`;
}

describe("parseLegacyChatMediaUrl", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  });

  it("accepts the legacy hosted origin (where most historical URLs point)", () => {
    const parsed = parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST));
    expect(parsed).toEqual({
      storagePath: `account-${ACCT}/2026/01/photo.jpg`,
      accountId: ACCT,
    });
    expect(isLegacyChatMediaUrl(legacyUrl(LEGACY_HOST))).toBe(true);
  });

  it("accepts the configured self-hosted origin via explicit expected URL", () => {
    const parsed = parseLegacyChatMediaUrl(legacyUrl(SELF_HOSTED), SELF_HOSTED);
    expect(parsed?.accountId).toBe(ACCT);
    expect(parsed?.storagePath).toBe(`account-${ACCT}/2026/01/photo.jpg`);
  });

  it("accepts the self-hosted origin from NEXT_PUBLIC_SUPABASE_URL env", () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = SELF_HOSTED;
    const parsed = parseLegacyChatMediaUrl(legacyUrl(SELF_HOSTED));
    expect(parsed?.accountId).toBe(ACCT);
  });

  it("tolerates a trailing slash on the expected URL", () => {
    const parsed = parseLegacyChatMediaUrl(legacyUrl(SELF_HOSTED), `${SELF_HOSTED}/`);
    expect(parsed?.accountId).toBe(ACCT);
  });

  it("rejects a foreign Supabase-looking host (SSRF / lookalike)", () => {
    expect(parseLegacyChatMediaUrl(legacyUrl("https://example.supabase.co"))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl("https://evil.com"))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl("https://advgpexabtbvkvpqxqjl.supabase.co.evil.com"))).toBeNull();
  });

  it("rejects the self-hosted origin when it is not configured", () => {
    expect(parseLegacyChatMediaUrl(legacyUrl(SELF_HOSTED))).toBeNull();
  });

  it("rejects http (non-HTTPS) even on an allowlisted host", () => {
    expect(
      parseLegacyChatMediaUrl(legacyUrl("http://advgpexabtbvkvpqxqjl.supabase.co")),
    ).toBeNull();
  });

  it("rejects other buckets and non-public object paths", () => {
    expect(
      parseLegacyChatMediaUrl(
        `${LEGACY_HOST}/storage/v1/object/public/property-media/account-${ACCT}/x.jpg`,
      ),
    ).toBeNull();
    expect(
      parseLegacyChatMediaUrl(
        `${LEGACY_HOST}/storage/v1/object/sign/chat-media/account-${ACCT}/x.jpg`,
      ),
    ).toBeNull();
  });

  it("rejects traversal: .., %2e%2e, %2f, backslash, double slashes", () => {
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}/../secret.jpg`))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}/%2e%2e/secret.jpg`))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}/%2E%2E%2fsecret.jpg`))).toBeNull();
    expect(
      parseLegacyChatMediaUrl(
        `${LEGACY_HOST}/storage/v1/object/public/chat-media/account-${ACCT}\\..\\secret.jpg`,
      ),
    ).toBeNull();
    expect(
      parseLegacyChatMediaUrl(
        `${LEGACY_HOST}/storage/v1/object/public/chat-media//account-${ACCT}/x.jpg`,
      ),
    ).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}//x.jpg`))).toBeNull();
  });

  it("rejects query strings and fragments (signed/token URLs are not stored legacy refs)", () => {
    expect(parseLegacyChatMediaUrl(`${legacyUrl(LEGACY_HOST)}?token=abc`)).toBeNull();
    expect(parseLegacyChatMediaUrl(`${legacyUrl(LEGACY_HOST)}#frag`)).toBeNull();
  });

  it("rejects paths that are not account-<uuid>/<file>", () => {
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, "photo.jpg"))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, "acct-A/photo.jpg"))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}`))).toBeNull();
    expect(parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, `account-${ACCT}/`))).toBeNull();
    expect(
      parseLegacyChatMediaUrl(legacyUrl(LEGACY_HOST, "account-not-a-uuid/photo.jpg")),
    ).toBeNull();
  });

  it("rejects credentials in the URL authority", () => {
    expect(
      parseLegacyChatMediaUrl(
        `https://user:pass@advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-${ACCT}/x.jpg`,
      ),
    ).toBeNull();
  });

  it("rejects non-string, empty, whitespace-padded and non-URL input", () => {
    expect(parseLegacyChatMediaUrl(null)).toBeNull();
    expect(parseLegacyChatMediaUrl(undefined)).toBeNull();
    expect(parseLegacyChatMediaUrl(42)).toBeNull();
    expect(parseLegacyChatMediaUrl("")).toBeNull();
    expect(parseLegacyChatMediaUrl(` ${legacyUrl(LEGACY_HOST)}`)).toBeNull();
    expect(parseLegacyChatMediaUrl(`account-${ACCT}/photo.jpg`)).toBeNull();
    expect(isLegacyChatMediaUrl("https://example.com/photo.jpg")).toBe(false);
  });

  it("normalizes an uppercase account UUID to lowercase", () => {
    const parsed = parseLegacyChatMediaUrl(
      legacyUrl(LEGACY_HOST, `account-${ACCT.toUpperCase()}/photo.jpg`),
    );
    expect(parsed?.accountId).toBe(ACCT);
    // Ciclo 1 (CR R5): the storagePath's first segment is rebuilt from
    // the normalized UUID, not echoed raw — signing must not depend on
    // the case the historical URL carried.
    expect(parsed?.storagePath).toBe(`account-${ACCT}/photo.jpg`);
  });

  it("rejects a literal .. segment before URL normalization can collapse it into another account", () => {
    const OTHER = "99999999-8888-7777-6666-555555555555";
    // Without the raw-segment pre-check, `new URL()` would collapse
    // this to chat-media/account-<OTHER>/photo.jpg and parse as OTHER.
    const sneaky = legacyUrl(LEGACY_HOST, `account-${ACCT}/../account-${OTHER}/photo.jpg`);
    expect(parseLegacyChatMediaUrl(sneaky)).toBeNull();
    expect(isLegacyChatMediaUrl(sneaky)).toBe(false);
  });

  it("decodes percent-encoded filename characters into the storage path", () => {
    const parsed = parseLegacyChatMediaUrl(
      legacyUrl(LEGACY_HOST, `account-${ACCT}/my%20photo.jpg`),
    );
    expect(parsed?.storagePath).toBe(`account-${ACCT}/my photo.jpg`);
  });

  it("hasLegacyChatMediaPrefix detects allowlisted-origin attempts even when malformed", () => {
    expect(hasLegacyChatMediaPrefix(legacyUrl(LEGACY_HOST))).toBe(true);
    expect(
      hasLegacyChatMediaPrefix(legacyUrl(LEGACY_HOST, `account-${ACCT}/../x.jpg`)),
    ).toBe(true);
    expect(hasLegacyChatMediaPrefix(legacyUrl("https://example.supabase.co"))).toBe(false);
    expect(hasLegacyChatMediaPrefix("https://example.com/photo.jpg")).toBe(false);
  });
});
