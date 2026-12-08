import { describe, expect, it, vi } from "vitest";
import { MemoryStore, RedisStore, newToken, restExec, storeFromEnv } from "../src/store";

describe("MemoryStore", () => {
  it("counts per UTC day and expires", async () => {
    let now = new Date("2026-12-08T23:59:00Z");
    const store = new MemoryStore(() => now);
    const token = newToken();
    await store.createToken(token);
    const hash = await store.lookupToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await store.lookupToken(newToken())).toBeNull();
    await store.addUsage(hash!, 1, 120);
    await store.addUsage(hash!, 1, 30);
    expect(await store.usage(hash!)).toEqual({ requests: 2, tokens: 150 });
    await store.addInstall("ip");
    await store.addGlobalSpend(0.001);
    await store.addGlobalSpend(0.002);
    expect(await store.installsToday("ip")).toBe(1);
    expect(await store.globalSpend()).toBeCloseTo(0.003, 9);
    now = new Date("2026-12-09T00:01:00Z"); // next day: fresh counters, token still valid
    expect(await store.usage(hash!)).toEqual({ requests: 0, tokens: 0 });
    expect(await store.installsToday("ip")).toBe(0);
    expect(await store.lookupToken(token)).toBe(hash);
  });
});

describe("RedisStore", () => {
  it("issues Redis commands with UTC-day keys and TTLs", async () => {
    const calls: (string | number)[][] = [];
    const replies: unknown[] = ["OK", 1, ["3", "400"], 4, 500, 1];
    const store = new RedisStore(async (args) => { calls.push(args); return replies.shift(); },
      () => new Date("2026-12-08T12:00:00Z"));
    const token = newToken();
    await store.createToken(token);
    const hash = await store.lookupToken(token);
    expect(hash).not.toBeNull();
    expect(await store.usage(hash!)).toEqual({ requests: 3, tokens: 400 });
    await store.addUsage(hash!, 1, 100);
    expect(calls).toEqual([
      ["SET", `token:${hash}`, "2026-12-08", "EX", 400 * 86_400],
      ["EXISTS", `token:${hash}`],
      ["HMGET", `usage:${hash}:2026-12-08`, "requests", "tokens"],
      ["HINCRBY", `usage:${hash}:2026-12-08`, "requests", 1],
      ["HINCRBY", `usage:${hash}:2026-12-08`, "tokens", 100],
      ["EXPIRE", `usage:${hash}:2026-12-08`, 43_200 + 86_400],
    ]);
  });

  it("talks Upstash REST and reports storage trouble as a service error", async () => {
    const seen: { url: string; body: unknown; auth: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, body: JSON.parse(init.body as string), auth: (init.headers as Record<string, string>).Authorization });
      return new Response(JSON.stringify({ result: "0.5" }), { status: 200 });
    }));
    expect(await new RedisStore(restExec("https://r.example/", "t")).globalSpend()).toBe(0.5);
    expect(seen[0]).toMatchObject({ url: "https://r.example", auth: "Bearer t" });
    expect(seen[0].body).toEqual(["GET", `global:${new Date().toISOString().slice(0, 10)}`]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    await expect(new RedisStore(restExec("https://r.example", "t")).globalSpend()).rejects.toMatchObject({ status: 503, code: "storage" });
    vi.unstubAllGlobals();
  });
});

describe("storeFromEnv", () => {
  it("prefers REDIS_URL, then a REST pair, else memory", () => {
    expect(storeFromEnv({}).kind).toBe("memory");
    expect(storeFromEnv({ REDIS_URL: "rediss://default:pw@r.example:6379" }).kind).toBe("redis");
    expect(storeFromEnv({ KV_REST_API_URL: "https://r.example/", KV_REST_API_TOKEN: "t" }).kind).toBe("redis");
    expect(storeFromEnv({ UPSTASH_REDIS_REST_URL: "https://r.example" }).kind).toBe("memory");
  });
});
