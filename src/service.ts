/// Nib's hosted service: a thin, log-free proxy in front of OpenAI with Nib's own key.
///
///   GET  /v1/config      what the service offers (models, limits, whether it's paused)
///   POST /v1/install     a new anonymous install token (rate-limited per network)
///   POST /v1/chat        chat completion (OpenAI shape), Bearer <install token>
///   POST /v1/transcribe  audio transcription (multipart: file, language, prompt, duration_seconds)
///
/// Privacy, by construction: request and response bodies pass through and are never stored or
/// logged. The store holds only hashed install tokens, daily counters and the day's estimated spend.
/// The files in api/ are Vercel's entry points; each one calls `serve` with its route.
import {
  Env, ServiceError, errorBody, estimateCost, limitMessages, policy, publicConfig, sanitizeChatBody,
  transcriptionCost,
} from "./policy";
import { Store, newToken, sha256Hex, storeFromEnv } from "./store";

const OPENAI = "https://api.openai.com/v1";
const CLIENT_HEADER = "X-Nib-Client";

export type Route = "config" | "install" | "chat" | "transcribe";

/** Handles one request for a route, turning service errors into JSON replies. */
export async function serve(route: Route, request: Request, env: Env = process.env as Env,
                            store: Store = storeFromEnv(env)): Promise<Response> {
  try {
    return await handle(route, request, env, store);
  } catch (e) {
    if (e instanceof ServiceError) return json(errorBody(e), e.status);
    // Deliberately no logging of the error: it could contain request content.
    return json({ error: { code: "internal", message: "Nib’s service hit a problem. Try again in a moment." } }, 500);
  }
}

async function handle(route: Route, request: Request, env: Env, store: Store): Promise<Response> {
  const p = policy(env);
  if (route === "config") {
    if (request.method !== "GET") throw new ServiceError(405, "method_not_allowed", "Use GET.");
    return json(publicConfig(p, store.kind), 200, { "Cache-Control": "no-store" });
  }
  if (request.method !== "POST") throw new ServiceError(405, "method_not_allowed", "Use POST.");
  if (!request.headers.get(CLIENT_HEADER)) {
    throw new ServiceError(400, "bad_client", "This service is for the Nib app.");
  }
  if (p.message) throw new ServiceError(503, "service_paused", p.message);
  if (!env.OPENAI_API_KEY) {
    throw new ServiceError(503, "not_configured", "Nib’s service isn’t set up yet (no OpenAI key). Add your own API key in Nib Settings.");
  }

  switch (route) {
    case "install": return install(request, store, p);
    case "chat": return chat(request, env, store, p);
    case "transcribe": return transcribe(request, env, store, p);
  }
}

async function install(request: Request, store: Store, p: ReturnType<typeof policy>): Promise<Response> {
  // The address is hashed before it's used as a counter key and is never stored as is.
  const ip = request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  const ipHash = await sha256Hex("ip:" + ip);
  if ((await store.installsToday(ipHash)) >= p.limits.installsPerIpPerDay) {
    throw new ServiceError(429, "install_limit", limitMessages.installs);
  }
  const token = newToken();
  await store.createToken(token);
  await store.addInstall(ipHash);
  return json({ token }, 201);
}

async function authenticate(request: Request, store: Store): Promise<string> {
  const header = request.headers.get("Authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const hash = token ? await store.lookupToken(token) : null;
  if (!hash) throw new ServiceError(401, "invalid_token", "This install isn’t registered with Nib’s service.");
  return hash;
}

async function checkBudgets(store: Store, tokenHash: string, p: ReturnType<typeof policy>): Promise<void> {
  const usage = await store.usage(tokenHash);
  if (usage.requests >= p.limits.requestsPerDay) throw new ServiceError(429, "daily_requests", limitMessages.requests);
  if (usage.tokens >= p.limits.tokensPerDay) throw new ServiceError(429, "daily_tokens", limitMessages.tokens);
  if ((await store.globalSpend()) >= p.limits.globalDailyBudgetUSD) {
    throw new ServiceError(503, "budget_exhausted", limitMessages.budget);
  }
}

async function chat(request: Request, env: Env, store: Store, p: ReturnType<typeof policy>): Promise<Response> {
  const tokenHash = await authenticate(request, store);
  await checkBudgets(store, tokenHash, p);
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new ServiceError(400, "bad_request", "The request body must be JSON.");
  }
  const { body } = sanitizeChatBody(parsed, p);
  const model = body.model as string;

  const upstream = await fetch(`${OPENAI}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (!upstream.ok) throw upstreamError(upstream.status, reply);

  const usage = (reply?.usage ?? {}) as Record<string, unknown>;
  const promptTokens = Number(usage.prompt_tokens ?? 0);
  const completionTokens = Number(usage.completion_tokens ?? 0);
  const cost = estimateCost(model, promptTokens, completionTokens, p);
  if (reply) reply.usage = { ...usage, cost: cost ?? null };
  await record(store, tokenHash, promptTokens + completionTokens, cost);
  return json(reply ?? {}, 200);
}

async function transcribe(request: Request, env: Env, store: Store, p: ReturnType<typeof policy>): Promise<Response> {
  if (!p.transcription.enabled) {
    throw new ServiceError(403, "voice_not_included",
      "Voice isn’t part of Nib’s free service right now. Add your own OpenAI key in Nib Settings to use it.");
  }
  const tokenHash = await authenticate(request, store);
  await checkBudgets(store, tokenHash, p);
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > p.transcription.maxBytes + 4096) throw tooLong(p);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new ServiceError(400, "bad_request", "Expected a multipart upload.");
  }
  const file = form.get("file");
  if (typeof file !== "object" || file === null || file.size === 0) {
    throw new ServiceError(400, "bad_request", "The upload has no audio.");
  }
  if (file.size > p.transcription.maxBytes) throw tooLong(p);
  const seconds = Number(form.get("duration_seconds") ?? p.transcription.maxSeconds);
  if (!Number.isFinite(seconds) || seconds > p.transcription.maxSeconds) throw tooLong(p);
  const language = String(form.get("language") ?? "");
  const prompt = String(form.get("prompt") ?? "").slice(0, 1000);

  const out = new FormData();
  out.append("file", file, "recording.m4a");
  out.append("model", p.transcription.model);
  out.append("response_format", "json");
  if (/^[a-z]{2,3}$/.test(language)) out.append("language", language);
  if (prompt) out.append("prompt", prompt);

  const upstream = await fetch(`${OPENAI}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: out,
  });
  const reply = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (!upstream.ok) throw upstreamError(upstream.status, reply);

  const billedSeconds = Math.max(seconds, 0);
  await record(store, tokenHash, 0, transcriptionCost(billedSeconds, p));
  return json({ text: String(reply?.text ?? ""), model: p.transcription.model }, 200);
}

function tooLong(p: ReturnType<typeof policy>): ServiceError {
  return new ServiceError(413, "audio_too_long",
    `Nib’s free service transcribes up to ${Math.round(p.transcription.maxSeconds / 60)} minutes at a time. Record less, or add your own OpenAI key in Nib Settings.`);
}

/** OpenAI's own errors are passed on as 502 so the app never mistakes them for its install token. */
function upstreamError(status: number, reply: Record<string, unknown> | null): ServiceError {
  if (status === 429) {
    return new ServiceError(503, "upstream_busy", "OpenAI is rate-limiting Nib’s service right now. Try again in a minute.");
  }
  if (status === 401 || status === 403) {
    return new ServiceError(503, "upstream_auth",
      "Nib’s service can’t reach OpenAI right now (its key was rejected). Try again later, or add your own API key in Nib Settings.");
  }
  // OpenAI's message can quote the (masked) key; never pass that on.
  const raw = ((reply?.error as Record<string, unknown> | undefined)?.message as string | undefined) ?? "";
  const detail = raw.replace(/sk-[A-Za-z0-9*_-]+/g, "[key]").slice(0, 300);
  return new ServiceError(502, "upstream", `OpenAI error ${status}${detail ? ": " + detail : ""}`);
}

async function record(store: Store, tokenHash: string, tokens: number, cost: number | undefined): Promise<void> {
  await store.addUsage(tokenHash, 1, tokens);
  if (cost) await store.addGlobalSpend(cost);
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
