import { describe, expect, it } from "vitest";
import {
  ServiceError, chooseModel, counterTTL, estimateCost, policy, publicConfig, sanitizeChatBody,
  transcriptionCost, utcDay,
} from "../src/policy";
import { looksLikeToken, newToken, sha256Hex } from "../src/store";

describe("policy", () => {
  it("has safe defaults", () => {
    const p = policy({});
    expect(p.models).toEqual(["gpt-5.6-luna", "gpt-5.4-nano", "gpt-4o-mini"]);
    expect(p.defaultModel).toBe("gpt-5.6-luna");
    expect(p.transcription).toEqual({ enabled: false, model: "", maxSeconds: 120, maxBytes: 2_000_000 });
    expect(policy({ TRANSCRIPTION_MODEL: "gpt-4o-mini-transcribe" }).transcription.enabled).toBe(true);
    expect(p.limits.requestsPerDay).toBe(150);
    expect(p.limits.globalDailyBudgetUSD).toBe(5);
    expect(p.message).toBe("");
  });

  it("reads vars and falls back on bad values", () => {
    const p = policy({
      ALLOWED_MODELS: " gpt-4o-mini , gpt-5.4-nano ", DEFAULT_MODEL: "gpt-5.6-sol", TRANSCRIPTION_MODEL: " ",
      DAILY_REQUESTS: "abc", MAX_AUDIO_SECONDS: "60", PRICING: "{not json", SERVICE_MESSAGE: " Back soon ",
    });
    expect(p.models).toEqual(["gpt-4o-mini", "gpt-5.4-nano"]);
    expect(p.defaultModel).toBe("gpt-4o-mini"); // the requested default isn't allowed
    expect(p.transcription.enabled).toBe(false);
    expect(p.transcription.maxSeconds).toBe(60);
    expect(p.limits.requestsPerDay).toBe(150);
    expect(p.pricing["gpt-5.6-luna"]).toEqual({ input: 0.2, output: 1.2 });
    expect(p.message).toBe("Back soon");
    expect(publicConfig(p)).toMatchObject({ paused: true, message: "Back soon", defaultModel: "gpt-4o-mini" });
  });

  it("publishes no prices or secrets", () => {
    const config = publicConfig(policy({})) as Record<string, unknown>;
    expect(config).not.toHaveProperty("pricing");
    expect(config.message).toBeNull();
    expect(config.paused).toBe(false);
  });

  it("chooses models from the allowlist", () => {
    const p = policy({});
    expect(chooseModel(undefined, p)).toBe("gpt-5.6-luna");
    expect(chooseModel("", p)).toBe("gpt-5.6-luna");
    expect(chooseModel("gpt-4o-mini", p)).toBe("gpt-4o-mini");
    expect(() => chooseModel("gpt-5.6-sol", p)).toThrow(ServiceError);
    expect(() => chooseModel("anthropic/claude-sonnet-5", p)).toThrowError(/Add your own API key/);
  });
});

describe("sanitizeChatBody", () => {
  const p = policy({ MAX_INPUT_CHARS: "50", MAX_OUTPUT_TOKENS: "100" });
  const messages = [{ role: "system", content: "Be brief." }, { role: "user", content: "hello" }];

  it("keeps only what's forwarded and caps tokens", () => {
    const { body, inputChars } = sanitizeChatBody(
      { model: "gpt-4o-mini", messages, max_tokens: 5000, temperature: 7, stream: true, tools: [{}], user: "x" }, p);
    expect(body).toEqual({ model: "gpt-4o-mini", messages, max_tokens: 100, temperature: 2 });
    expect(inputChars).toBe(14);
  });

  it("handles gpt-5 style parameters", () => {
    const { body } = sanitizeChatBody({ messages, max_completion_tokens: 20, reasoning_effort: "none" }, p);
    expect(body).toEqual({ model: "gpt-5.6-luna", messages, max_completion_tokens: 20, reasoning_effort: "none" });
    expect(sanitizeChatBody({ messages, reasoning_effort: "high" }, p).body).not.toHaveProperty("reasoning_effort");
  });

  it("rejects bad shapes and long input", () => {
    expect(() => sanitizeChatBody(null, p)).toThrow(/JSON/);
    expect(() => sanitizeChatBody({ messages: [] }, p)).toThrow(/1 to 8/);
    expect(() => sanitizeChatBody({ messages: [{ role: "tool", content: "x" }] }, p)).toThrow(/role/);
    expect(() => sanitizeChatBody({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }, p)).toThrow(/text/);
    try {
      sanitizeChatBody({ messages: [{ role: "user", content: "x".repeat(51) }] }, p);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ServiceError);
      expect((e as ServiceError).status).toBe(413);
      expect((e as ServiceError).code).toBe("input_too_long");
    }
  });
});

describe("costs and days", () => {
  const p = policy({});
  it("estimates from the price table", () => {
    expect(estimateCost("gpt-5.6-luna", 1_000_000, 1_000_000, p)).toBeCloseTo(1.4, 6);
    expect(estimateCost("gpt-9", 10, 10, p)).toBeUndefined();
    expect(transcriptionCost(120, policy({ TRANSCRIPTION_MODEL: "gpt-4o-mini-transcribe" }))).toBeCloseTo(0.006, 6);
    expect(transcriptionCost(60, policy({ TRANSCRIPTION_MODEL: "unknown" }))).toBeUndefined();
  });
  it("uses UTC days with a TTL past the day's end", () => {
    const late = new Date("2026-12-08T23:30:00Z");
    expect(utcDay(late)).toBe("2026-12-08");
    expect(counterTTL(late)).toBe(1800 + 86_400);
  });
});

describe("tokens", () => {
  it("are random, recognizable and hashed", async () => {
    const a = newToken();
    const b = newToken();
    expect(a).not.toBe(b);
    expect(looksLikeToken(a)).toBe(true);
    expect(looksLikeToken("sk-abc")).toBe(false);
    expect(looksLikeToken("nib_short")).toBe(false);
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
