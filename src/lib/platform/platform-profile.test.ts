import { describe, expect, it, afterEach } from "vitest";
import { getPlatformProfile, isIosStandalonePwa } from "./platform-profile";

describe("getPlatformProfile", () => {
  const originalWindow = global.window;

  afterEach(() => {
    global.window = originalWindow;
  });

  it("returns desktop profile by default in node / SSR", () => {
    const profile = getPlatformProfile();
    expect(profile.platform).toBe("desktop");
    expect(profile.isDesktop).toBe(true);
    expect(profile.isIPhone).toBe(false);
    expect(profile.maxInboxLeads).toBeNull();
    expect(profile.maxInitialMessages).toBeNull();
    expect(profile.allowOlderHistoryLoad).toBe(true);
    expect(profile.aggressiveResourceCleanup).toBe(false);
    expect(profile.maxCachedConversations).toBe(10);
  });

  it("detects iPhone user agent and returns mobile profile", () => {
    global.window = {
      navigator: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
        platform: "iPhone",
      },
      matchMedia: () => ({ matches: false }),
      location: { search: "" },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
      },
    } as unknown as Window & typeof globalThis;

    const profile = getPlatformProfile();
    expect(profile.platform).toBe("iphone");
    expect(profile.isIPhone).toBe(true);
    expect(profile.maxInboxLeads).toBe(50);
    expect(profile.maxInitialMessages).toBe(30);
    expect(profile.maxCachedConversations).toBe(3);
    expect(profile.maxCachedMessagesPerConv).toBe(30);
    expect(profile.allowOlderHistoryLoad).toBe(false);
    expect(profile.aggressiveResourceCleanup).toBe(true);
  });
});

describe("isIosStandalonePwa (strict iPhone standalone PWA isolation)", () => {
  const originalWindow = global.window;

  afterEach(() => {
    global.window = originalWindow;
  });

  function mockWin(ua: string, opts: { navStandalone?: boolean; mediaStandalone?: boolean; search?: string } = {}) {
    global.window = {
      navigator: {
        userAgent: ua,
        ...(opts.navStandalone !== undefined ? { standalone: opts.navStandalone } : {}),
      },
      matchMedia: (q: string) => ({
        matches: q === "(display-mode: standalone)" ? Boolean(opts.mediaStandalone) : false,
      }),
      location: { search: opts.search ?? "" },
    } as unknown as Window & typeof globalThis;
  }

  it("returns true for installed iPhone PWA via navigator.standalone", () => {
    mockWin("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15", {
      navStandalone: true,
    });
    expect(isIosStandalonePwa()).toBe(true);
  });

  it("returns true for installed iPhone PWA via display-mode: standalone", () => {
    mockWin("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15", {
      mediaStandalone: true,
    });
    expect(isIosStandalonePwa()).toBe(true);
  });

  it("returns false for iPhone Safari outside standalone PWA", () => {
    mockWin("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 Version/18.2 Mobile/15E148 Safari/604.1", {
      navStandalone: false,
      mediaStandalone: false,
    });
    expect(isIosStandalonePwa()).toBe(false);
  });

  it("returns false for Desktop browsers (even if standalone PWA)", () => {
    mockWin("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36", {
      mediaStandalone: true,
    });
    expect(isIosStandalonePwa()).toBe(false);
  });

  it("returns false for Android browsers and Android standalone PWAs", () => {
    mockWin("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36", {
      mediaStandalone: true,
    });
    expect(isIosStandalonePwa()).toBe(false);
  });
});
