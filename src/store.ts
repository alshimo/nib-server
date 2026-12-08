/// Install tokens and daily counters. Values are numbers and dates only; never request content.
///
/// Production uses Redis (a Vercel marketplace database sets REDIS_URL, or an Upstash REST pair),
/// whose atomic increments keep the limits exact. Without it, a per-process memory store is used:
/// fine for `vercel dev`, not for the public service, since each function instance counts alone.
import { ServiceError, counterTTL, utcDay } from "./policy";

const encoder = new TextEncoder();

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh install token: "nib_" + 32 random bytes, base64url. */
export function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return "nib_" + btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function looksLikeToken(value: string): boolean {
  return /^nib_[A-Za-z0-9_-]{40,48}$/.test(value);
}

export interface DayUsage { requests: number; tokens: number }

export interface Store {
  readonly kind: "redis" | "memory";
  createToken(token: string): Promise<void>;
  /** The token's hash when it's a token we issued, else null. */
  lookupToken(token: string): Promise<string | null>;
  usage(tokenHash: string): Promise<DayUsage>;
  addUsage(tokenHash: string, requests: number, tokens: number): Promise<void>;
  installsToday(ipHash: string): Promise<number>;
  addInstall(ipHash: string): Promise<void>;
  globalSpend(): Promise<number>;
  addGlobalSpend(usd: number): Promise<void>;
}

/** Tokens are kept for a year of inactivity, then the install registers again. */
const TOKEN_TTL = 400 * 86_400;

/** Runs one Redis command and returns its reply (RESP types: number, string, null, arrays). */
export type Exec = (args: (string | number)[]) => Promise<unknown>;

export class RedisStore implements Store {
  readonly kind = "redis";
  constructor(private exec: Exec, private now: () => Date = () => new Date()) {}

  private day(): string { return utcDay(this.now()); }

  async createToken(token: string): Promise<void> {
    await this.exec(["SET", `token:${await sha256Hex(token)}`, this.day(), "EX", TOKEN_TTL]);
  }

  async lookupToken(token: string): Promise<string | null> {
    if (!looksLikeToken(token)) return null;
    const hash = await sha256Hex(token);
    return Number(await this.exec(["EXISTS", `token:${hash}`])) === 1 ? hash : null;
  }

  async usage(tokenHash: string): Promise<DayUsage> {
    const [requests, tokens] = (await this.exec(["HMGET", `usage:${tokenHash}:${this.day()}`, "requests", "tokens"])) as (string | null)[];
    return { requests: Number(requests ?? 0), tokens: Number(tokens ?? 0) };
  }

  async addUsage(tokenHash: string, requests: number, tokens: number): Promise<void> {
    const key = `usage:${tokenHash}:${this.day()}`;
    await this.exec(["HINCRBY", key, "requests", requests]);
    await this.exec(["HINCRBY", key, "tokens", tokens]);
    await this.exec(["EXPIRE", key, counterTTL(this.now())]);
  }

  async installsToday(ipHash: string): Promise<number> {
    return Number((await this.exec(["GET", `installs:${ipHash}:${this.day()}`])) ?? 0);
  }

  async addInstall(ipHash: string): Promise<void> {
    const key = `installs:${ipHash}:${this.day()}`;
    await this.exec(["INCR", key]);
    await this.exec(["EXPIRE", key, counterTTL(this.now())]);
  }

  async globalSpend(): Promise<number> {
    return Number((await this.exec(["GET", `global:${this.day()}`])) ?? 0);
  }

  async addGlobalSpend(usd: number): Promise<void> {
    const key = `global:${this.day()}`;
    await this.exec(["INCRBYFLOAT", key, usd.toFixed(8)]);
    await this.exec(["EXPIRE", key, counterTTL(this.now())]);
  }
}

function storageDown(): ServiceError {
  return new ServiceError(503, "storage", "Nib’s service storage is unavailable. Try again in a moment.");
}

/** Upstash-style REST: one POST per command, `{"result": …}` back. */
export function restExec(url: string, token: string): Exec {
  const base = url.replace(/\/+$/, "");
  return async (args) => {
    let response: Response;
    try {
      response = await fetch(base, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
    } catch {
      throw storageDown();
    }
    if (!response.ok) throw storageDown();
    const reply = (await response.json()) as { result?: unknown; error?: string };
    if (reply.error) throw storageDown();
    return reply.result;
  };
}

/** A `redis://` or `rediss://` URL (what Vercel's Redis integrations set as REDIS_URL), via node-redis.
 *  The connection is opened on first use and kept for the life of the process. */
let client: Promise<import("redis").RedisClientType> | undefined;
export function urlExec(url: string): Exec {
  return async (args) => {
    try {
      client ??= import("redis").then(({ createClient }) => {
        const c = createClient({ url, socket: { connectTimeout: 5_000 } }) as import("redis").RedisClientType;
        c.on("error", () => { /* surfaced per command below; never logged */ });
        return c.connect();
      });
      return await (await client).sendCommand(args.map(String));
    } catch {
      client = undefined;
      throw storageDown();
    }
  };
}

export class MemoryStore implements Store {
  readonly kind = "memory";
  private values = new Map<string, { value: string; expires: number }>();
  constructor(private now: () => Date = () => new Date()) {}

  private day(): string { return utcDay(this.now()); }

  private get(key: string): string | null {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expires <= this.now().getTime()) { this.values.delete(key); return null; }
    return entry.value;
  }

  private set(key: string, value: string, ttlSeconds: number): void {
    this.values.set(key, { value, expires: this.now().getTime() + ttlSeconds * 1000 });
  }

  async createToken(token: string): Promise<void> {
    this.set(`token:${await sha256Hex(token)}`, this.day(), TOKEN_TTL);
  }

  async lookupToken(token: string): Promise<string | null> {
    if (!looksLikeToken(token)) return null;
    const hash = await sha256Hex(token);
    return this.get(`token:${hash}`) === null ? null : hash;
  }

  async usage(tokenHash: string): Promise<DayUsage> {
    const raw = this.get(`usage:${tokenHash}:${this.day()}`);
    return raw ? (JSON.parse(raw) as DayUsage) : { requests: 0, tokens: 0 };
  }

  async addUsage(tokenHash: string, requests: number, tokens: number): Promise<void> {
    const current = await this.usage(tokenHash);
    this.set(`usage:${tokenHash}:${this.day()}`,
      JSON.stringify({ requests: current.requests + requests, tokens: current.tokens + tokens }), counterTTL(this.now()));
  }

  async installsToday(ipHash: string): Promise<number> {
    return Number(this.get(`installs:${ipHash}:${this.day()}`) ?? 0);
  }

  async addInstall(ipHash: string): Promise<void> {
    this.set(`installs:${ipHash}:${this.day()}`, String((await this.installsToday(ipHash)) + 1), counterTTL(this.now()));
  }

  async globalSpend(): Promise<number> {
    return Number(this.get(`global:${this.day()}`) ?? 0);
  }

  async addGlobalSpend(usd: number): Promise<void> {
    this.set(`global:${this.day()}`, String((await this.globalSpend()) + usd), counterTTL(this.now()));
  }
}

/** Redis when a connection URL or REST pair is configured, else the memory store (shared per process). */
let memory: MemoryStore | undefined;
export function storeFromEnv(env: Record<string, string | undefined>): Store {
  if (env.REDIS_URL) return new RedisStore(urlExec(env.REDIS_URL));
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return new RedisStore(restExec(url, token));
  return (memory ??= new MemoryStore());
}
