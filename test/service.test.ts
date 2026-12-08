import { describe, expect, it, vi } from "vitest";
import { serve } from "../src/service";
import { MemoryStore, newToken } from "../src/store";

const env = { OPENAI_API_KEY: "sk-test", DAILY_REQUESTS: "2", DAILY_TOKENS: "9000000", INSTALLS_PER_IP_PER_DAY: "2" };
const headers = { "X-Nib-Client": "test", "Content-Type": "application/json" };
const post = (route: "install" | "chat" | "transcribe", store: MemoryStore, body?: BodyInit, extra: Record<string, string> = {}) =>
  serve(route, new Request(`https://nib.example/v1/${route}`, { method: "POST", headers: { ...headers, ...extra }, body }), env, store);

describe("service", () => {
  it("serves the config without auth", async () => {
    const res = await serve("config", new Request("https://nib.example/v1/config"), env, new MemoryStore());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ service: "nib", storage: "memory", paused: false });
  });

  it("needs the client header and a key", async () => {
    const store = new MemoryStore();
    const noHeader = await serve("install", new Request("https://nib.example/v1/install", { method: "POST" }), env, store);
    expect(noHeader.status).toBe(400);
    const noKey = await serve("install", new Request("https://nib.example/v1/install", { method: "POST", headers }), {}, store);
    expect((await noKey.json()).error.code).toBe("not_configured");
  });

  it("issues tokens, limits installs per address, and rejects unknown tokens", async () => {
    const store = new MemoryStore();
    const first = await post("install", store, undefined, { "x-forwarded-for": "1.2.3.4, 10.0.0.1" });
    expect(first.status).toBe(201);
    expect((await first.json()).token).toMatch(/^nib_/);
    await post("install", store, undefined, { "x-forwarded-for": "1.2.3.4" });
    const third = await post("install", store, undefined, { "x-forwarded-for": "1.2.3.4" });
    expect(third.status).toBe(429);
    expect((await post("install", store, undefined, { "x-real-ip": "5.6.7.8" })).status).toBe(201);
    const bad = await post("chat", store, "{}", { Authorization: `Bearer ${newToken()}` });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error.code).toBe("invalid_token");
  });

  it("forwards chat to OpenAI, adds cost, and enforces the daily request limit", async () => {
    const store = new MemoryStore();
    const token = (await (await post("install", store)).json()).token as string;
    const upstream: { url: string; body: unknown; auth: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      upstream.push({ url, body: JSON.parse(init.body as string), auth: (init.headers as Record<string, string>).Authorization });
      return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }));
    }));
    const body = JSON.stringify({ model: "gpt-5.6-luna", messages: [{ role: "user", content: "hello" }], max_completion_tokens: 99_999, stream: true });
    const ok = await post("chat", store, body, { Authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    expect((await ok.json()).usage.cost).toBeCloseTo(1.4, 6);
    expect(upstream[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(upstream[0].auth).toBe("Bearer sk-test");
    expect(upstream[0].body).toEqual({ model: "gpt-5.6-luna", messages: [{ role: "user", content: "hello" }], max_completion_tokens: 4000 });
    await post("chat", store, body, { Authorization: `Bearer ${token}` });
    const limited = await post("chat", store, body, { Authorization: `Bearer ${token}` });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("daily_requests");
    expect(upstream).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  it("stops everyone once the day's budget is spent, and hides upstream key rejections", async () => {
    const store = new MemoryStore();
    const token = (await (await post("install", store)).json()).token as string;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "Incorrect API key provided: sk-abc***xyz" } }), { status: 401 })));
    const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }] });
    const rejected = await post("chat", store, body, { Authorization: `Bearer ${token}` });
    expect(rejected.status).toBe(503);
    expect(JSON.stringify(await rejected.json())).not.toContain("sk-abc");
    await store.addGlobalSpend(5);
    const broke = await post("chat", store, body, { Authorization: `Bearer ${token}` });
    expect((await broke.json()).error.code).toBe("budget_exhausted");
    vi.unstubAllGlobals();
  });
});
