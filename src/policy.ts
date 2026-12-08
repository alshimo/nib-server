/// Pure policy: what the service allows, parsed from the Worker's vars. Nothing here does I/O.

/// The service's settings, read from environment variables (Vercel project settings or .env.local).
export type Env = Partial<Record<
  | "OPENAI_API_KEY" | "ALLOWED_MODELS" | "DEFAULT_MODEL" | "TRANSCRIPTION_MODEL" | "MAX_AUDIO_SECONDS"
  | "MAX_AUDIO_BYTES" | "DAILY_REQUESTS" | "DAILY_TOKENS" | "MAX_INPUT_CHARS" | "MAX_OUTPUT_TOKENS"
  | "INSTALLS_PER_IP_PER_DAY" | "GLOBAL_DAILY_BUDGET_USD" | "PRICING" | "TRANSCRIPTION_PRICING" | "SERVICE_MESSAGE"
  | "REDIS_URL" | "KV_REST_API_URL" | "KV_REST_API_TOKEN" | "UPSTASH_REDIS_REST_URL" | "UPSTASH_REDIS_REST_TOKEN",
  string>>;

export interface Policy {
  models: string[];
  defaultModel: string;
  transcription: { enabled: boolean; model: string; maxSeconds: number; maxBytes: number };
  limits: {
    requestsPerDay: number;
    tokensPerDay: number;
    maxInputChars: number;
    maxOutputTokens: number;
    installsPerIpPerDay: number;
    globalDailyBudgetUSD: number;
  };
  /** USD per 1M tokens. */
  pricing: Record<string, { input: number; output: number }>;
  /** USD per minute of audio. */
  transcriptionPricing: Record<string, number>;
  /** Non-empty while the service is paused. */
  message: string;
}

/** An error the app shows to the user. `code` is stable; the app keys on it. */
export class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
}

function json<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function policy(env: Env): Policy {
  const models = (env.ALLOWED_MODELS ?? "gpt-5.6-luna,gpt-5.4-nano,gpt-4o-mini")
    .split(",").map((m) => m.trim()).filter(Boolean);
  const requestedDefault = (env.DEFAULT_MODEL ?? "").trim();
  const defaultModel = models.includes(requestedDefault) ? requestedDefault : models[0];
  // Voice is off unless a transcription model is named: it is the costliest feature to give away.
  const transcriptionModel = (env.TRANSCRIPTION_MODEL ?? "").trim();
  const rawPricing = json<Record<string, [number, number]>>(env.PRICING, {
    "gpt-5.6-luna": [0.2, 1.2], "gpt-5.4-nano": [0.2, 1.25], "gpt-4o-mini": [0.15, 0.6],
  });
  const pricing: Policy["pricing"] = {};
  for (const [model, [input, output]] of Object.entries(rawPricing)) pricing[model] = { input, output };
  return {
    models,
    defaultModel,
    transcription: {
      enabled: transcriptionModel !== "",
      model: transcriptionModel,
      maxSeconds: num(env.MAX_AUDIO_SECONDS, 120),
      maxBytes: num(env.MAX_AUDIO_BYTES, 2_000_000),
    },
    limits: {
      requestsPerDay: num(env.DAILY_REQUESTS, 150),
      tokensPerDay: num(env.DAILY_TOKENS, 150_000),
      maxInputChars: num(env.MAX_INPUT_CHARS, 12_000),
      maxOutputTokens: num(env.MAX_OUTPUT_TOKENS, 4_000),
      installsPerIpPerDay: num(env.INSTALLS_PER_IP_PER_DAY, 10),
      globalDailyBudgetUSD: num(env.GLOBAL_DAILY_BUDGET_USD, 5),
    },
    pricing,
    transcriptionPricing: json<Record<string, number>>(env.TRANSCRIPTION_PRICING, { "gpt-4o-mini-transcribe": 0.003 }),
    message: (env.SERVICE_MESSAGE ?? "").trim(),
  };
}

/** The body of GET /v1/config: what the app shows and adapts to. */
export function publicConfig(p: Policy, storage: "redis" | "memory" = "redis") {
  return {
    service: "nib",
    storage,
    models: p.models,
    defaultModel: p.defaultModel,
    transcription: { enabled: p.transcription.enabled, model: p.transcription.model, maxSeconds: p.transcription.maxSeconds },
    limits: {
      requestsPerDay: p.limits.requestsPerDay,
      tokensPerDay: p.limits.tokensPerDay,
      maxInputChars: p.limits.maxInputChars,
      maxOutputTokens: p.limits.maxOutputTokens,
    },
    paused: p.message !== "",
    message: p.message === "" ? null : p.message,
  };
}

/** The model to run: the requested one if it's allowed, the default when none is given. */
export function chooseModel(requested: unknown, p: Policy): string {
  if (requested === undefined || requested === null || requested === "") return p.defaultModel;
  if (typeof requested !== "string" || !p.models.includes(requested)) {
    throw new ServiceError(400, "model_not_allowed",
      `Nib’s free service offers ${p.models.join(", ")}. Add your own API key in Nib Settings to use other models.`);
  }
  return requested;
}

interface Message { role: string; content: string }

/** A chat request as the app sends it (OpenAI chat-completions shape), reduced to what the service forwards. */
export function sanitizeChatBody(body: unknown, p: Policy): { body: Record<string, unknown>; inputChars: number } {
  if (typeof body !== "object" || body === null) throw new ServiceError(400, "bad_request", "The request body must be JSON.");
  const input = body as Record<string, unknown>;
  const rawMessages = input.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > 8) {
    throw new ServiceError(400, "bad_request", "The request needs 1 to 8 messages.");
  }
  const messages: Message[] = [];
  let inputChars = 0;
  for (const m of rawMessages) {
    const role = (m as Message)?.role;
    const content = (m as Message)?.content;
    if (!["system", "user", "assistant"].includes(role) || typeof content !== "string") {
      throw new ServiceError(400, "bad_request", "Each message needs a role and text content.");
    }
    inputChars += content.length;
    messages.push({ role, content });
  }
  if (inputChars > p.limits.maxInputChars) {
    throw new ServiceError(413, "input_too_long",
      `Nib’s free service handles up to ${p.limits.maxInputChars.toLocaleString("en-US")} characters at a time. Select less text, or add your own API key.`);
  }
  const model = chooseModel(input.model, p);
  const out: Record<string, unknown> = { model, messages };
  const cap = p.limits.maxOutputTokens;
  const clamp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), cap) : cap);
  if ("max_completion_tokens" in input) out.max_completion_tokens = clamp(input.max_completion_tokens);
  else out.max_tokens = clamp(input.max_tokens);
  if (typeof input.temperature === "number" && Number.isFinite(input.temperature)) {
    out.temperature = Math.min(Math.max(input.temperature, 0), 2);
  }
  if (input.reasoning_effort === "none" || input.reasoning_effort === "low") out.reasoning_effort = input.reasoning_effort;
  return { body: out, inputChars };
}

/** Estimated USD for a completion, or undefined when the model has no price. */
export function estimateCost(model: string, promptTokens: number, completionTokens: number, p: Policy): number | undefined {
  const price = p.pricing[model];
  if (!price) return undefined;
  return (promptTokens * price.input + completionTokens * price.output) / 1_000_000;
}

export function transcriptionCost(seconds: number, p: Policy): number | undefined {
  const perMinute = p.transcriptionPricing[p.transcription.model];
  return perMinute === undefined ? undefined : (perMinute * seconds) / 60;
}

/** "2026-12-08": counters are per UTC day. */
export function utcDay(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Seconds until the next UTC day plus a day, so a counter outlives its day but not much longer. */
export function counterTTL(date: Date = new Date()): number {
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.ceil((next - date.getTime()) / 1000) + 86_400;
}

export function errorBody(e: ServiceError) {
  return { error: { code: e.code, message: e.message } };
}

export const limitMessages = {
  requests: "You’ve used today’s free requests. They reset at midnight UTC; add your own API key in Nib Settings for no limits.",
  tokens: "You’ve used today’s free allowance. It resets at midnight UTC; add your own API key in Nib Settings for no limits.",
  budget: "Nib’s free service has reached its daily budget. Try again tomorrow, or add your own API key in Nib Settings.",
  installs: "Too many new installs from this network today. Try again tomorrow, or add your own API key in Nib Settings.",
};
