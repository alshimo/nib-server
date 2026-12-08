/// Install tokens and daily counters in KV. Values are numbers and dates only; never request content.
import { counterTTL, utcDay } from "./policy";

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

export class Store {
  constructor(private kv: KVNamespace, private now: () => Date = () => new Date()) {}

  private day(): string { return utcDay(this.now()); }

  async createToken(token: string): Promise<void> {
    await this.kv.put(`token:${await sha256Hex(token)}`, JSON.stringify({ created: this.day() }));
  }

  /** The token's hash when it's a token we issued, else null. */
  async lookupToken(token: string): Promise<string | null> {
    if (!looksLikeToken(token)) return null;
    const hash = await sha256Hex(token);
    return (await this.kv.get(`token:${hash}`)) === null ? null : hash;
  }

  async usage(tokenHash: string): Promise<DayUsage> {
    const raw = await this.kv.get(`usage:${tokenHash}:${this.day()}`);
    return raw ? (JSON.parse(raw) as DayUsage) : { requests: 0, tokens: 0 };
  }

  /** Adds to today's counters for a token. KV is read-modify-write, so concurrent requests can under-count slightly. */
  async addUsage(tokenHash: string, requests: number, tokens: number): Promise<void> {
    const current = await this.usage(tokenHash);
    await this.kv.put(`usage:${tokenHash}:${this.day()}`,
      JSON.stringify({ requests: current.requests + requests, tokens: current.tokens + tokens }),
      { expirationTtl: counterTTL(this.now()) });
  }

  async installsToday(ipHash: string): Promise<number> {
    return Number((await this.kv.get(`installs:${ipHash}:${this.day()}`)) ?? 0);
  }

  async addInstall(ipHash: string): Promise<void> {
    const n = await this.installsToday(ipHash);
    await this.kv.put(`installs:${ipHash}:${this.day()}`, String(n + 1), { expirationTtl: counterTTL(this.now()) });
  }

  async globalSpend(): Promise<number> {
    return Number((await this.kv.get(`global:${this.day()}`)) ?? 0);
  }

  async addGlobalSpend(usd: number): Promise<void> {
    const current = await this.globalSpend();
    await this.kv.put(`global:${this.day()}`, String(current + usd), { expirationTtl: counterTTL(this.now()) });
  }
}
