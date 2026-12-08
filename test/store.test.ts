import { describe, expect, it, vi } from "vitest";
import { MemoryStore, RedisStore, newToken, storeFromEnv } from "../src/store";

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
  it("sends Upstash REST commands and pipelines", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const replies: unknown[] = [{ result: "OK" }, { result: 1 }, { result: ["3", "400"] }, [{ result: 4 }, { result: 500 }, { result: 1 }]];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(replies.shift()), { status: 200 });
    }));
    const store = new RedisStore("https://r.example", "t", () => new Date("2026-12-08T12:00:00Z"));
    const token = newToken();
    await store.createToken(token);
    const hash = await store.lookupToken(token);
    expect(hash).not.toBeNull();
    expect(await store.usage(hash!)).toEqual({ requests: 3, tokens: 400 });
    await store.addUsage(hash!, 1, 100);
    expect(calls[0].body).toEqual(["SET", `token:${hash}`, "2026-12-08", "EX", 400 * 86_400]);
    expect(calls[1].body).toEqual(["EXISTS", `token:${hash}`]);
    expect(calls[2].body).toEqual(["HMGET", `usage:${hash}:2026-12-08`, "requests", "tokens"]);
    expect(calls[3].url).toBe("https://r.example/pipeline");
    expect(calls[3].body).toEqual([["HINCRBY", `usage:${hash}:2026-12-08`, "requests", 1],
      ["HINCRBY", `usage:${hash}:2026-12-08`, "tokens", 100], ["EXPIRE", `usage:${hash}:2026-12-08`, 43_200 + 86_400]]);
    vi.unstubAllGlobals();
  });

  it("reports storage trouble as a service error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const store = new RedisStore("https://r.example", "t");
    await expect(store.globalSpend()).rejects.toMatchObject({ status: 503, code: "storage" });
    vi.unstubAllGlobals();
  });
});

describe("storeFromEnv", () => {
  it("picks Redis only when both vars are set", () => {
    expect(storeFromEnv({}).kind).toBe("memory");
    expect(storeFromEnv({ KV_REST_API_URL: "https://r.example/", KV_REST_API_TOKEN: "t" }).kind).toBe("redis");
    expect(storeFromEnv({ UPSTASH_REDIS_REST_URL: "https://r.example" }).kind).toBe("memory");
  });
});
