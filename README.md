# nib-server

The hosted service behind **Nib's free service** in the [Nib](https://github.com/alshimo/Nib) macOS app. It lets Nib work out of the box, without the user bringing an API key: the app sends requests here, and the service forwards them to OpenAI with Nib's own key, within daily limits. The server decides what the free service includes: which models (anything else is refused), how much per day, and whether voice is on (off by default); the app only displays what `/v1/config` says. Users who add their own OpenAI or OpenRouter key in Nib never touch this service.

It runs as Vercel Functions; the only runtime dependency is the Redis client. A Redis database from the Vercel marketplace holds hashed install tokens and daily counters.

## What it promises

**Nothing is logged, under any circumstances.** Request and response bodies pass straight through to OpenAI and are never stored, logged or inspected beyond counting characters. There is no account and no analytics; the code never writes request content to the console, so Vercel's function logs carry only the platform's own request lines (method, path, status), which you can also turn off under the project's Observability settings. Redis holds only:

- `token:<sha256>` → the day a token was issued (the token itself is never stored).
- `usage:<sha256>:<day>` → that token's request and token counts for the day.
- `installs:<sha256 of IP>:<day>` → how many tokens a network registered that day.
- `global:<day>` → the day's estimated spend in USD.

Counters expire a day after their day ends; tokens expire after 400 days without use (the app then registers again). What OpenAI does with forwarded requests is governed by [its API data policy](https://platform.openai.com/docs/guides/your-data); Vercel and Upstash see connection metadata as any host would.

## How abuse is limited

The app is open source, so there is no secret the app could hold that an attacker couldn't read. Protection comes from limits, not secrets:

| Control | Default | Var |
| --- | --- | --- |
| Models offered | gpt-5.6-luna, gpt-5.4-nano, gpt-4o-mini | `ALLOWED_MODELS`, `DEFAULT_MODEL` |
| Requests per install token per UTC day | 150 | `DAILY_REQUESTS` |
| Tokens per install token per UTC day | 150,000 | `DAILY_TOKENS` |
| Characters per request | 12,000 | `MAX_INPUT_CHARS` |
| Output tokens per request | 4,000 | `MAX_OUTPUT_TOKENS` |
| New install tokens per IP per day | 10 | `INSTALLS_PER_IP_PER_DAY` |
| Estimated spend across everyone per day | $5 | `GLOBAL_DAILY_BUDGET_USD` |
| Voice | off | `TRANSCRIPTION_MODEL` (naming a model, e.g. gpt-4o-mini-transcribe, turns voice on), `MAX_AUDIO_SECONDS` (120), `MAX_AUDIO_BYTES` (2 MB) |
| Kill switch | off | `SERVICE_MESSAGE` (any text pauses the service and shows it in the app) |

All of these are environment variables on the Vercel project (Settings → Environment Variables, or `vercel env add NAME production`); the defaults above apply when a variable is unset. `PRICING` is JSON, `{"model":[inputUSDper1M, outputUSDper1M]}`, and `TRANSCRIPTION_PRICING` is `{"model": USDperMinute}`.

The global budget is the real ceiling on cost: once the day's estimated spend reaches it, every request gets a friendly "try tomorrow or add your own key" until midnight UTC. Keep the prices in step with OpenAI's list. On top of this, set a hard monthly limit on the OpenAI key itself in the OpenAI dashboard.

Redis increments are atomic, so the limits are exact. The connection opens on a function's first request and stays open while the instance lives. Without Redis the service falls back to a memory store per function instance (the config reply says `"storage":"memory"`): good for `vercel dev`, not for the public service, because instances count separately and forget on restart.

## API

All responses are JSON. Errors look like `{"error":{"code":"…","message":"…"}}`; the message is written for the end user and the app shows it as is. Every POST needs an `X-Nib-Client: <app version>` header.

| Endpoint | Auth | What it does |
| --- | --- | --- |
| `GET /v1/config` | none | Models, limits, voice settings, `paused` and `message`. The app caches this. |
| `POST /v1/install` | none | Issues `{"token":"nib_…"}`. The app stores it in the Keychain. |
| `POST /v1/chat` | `Bearer <token>` | OpenAI chat-completions body (`model`, `messages`, `max_tokens`/`max_completion_tokens`, `temperature`, `reasoning_effort`). Other fields are dropped. Returns OpenAI's reply with `usage.cost` added (estimated USD). |
| `POST /v1/transcribe` | `Bearer <token>` | Multipart `file` (m4a), optional `language`, `prompt`, `duration_seconds`. The model is always `TRANSCRIPTION_MODEL`. Returns `{"text":"…","model":"…"}`. |

Error codes the app reacts to: `invalid_token` (401; the app registers again), `model_not_allowed` (400), `input_too_long` / `audio_too_long` (413), `daily_requests` / `daily_tokens` / `install_limit` (429), `service_paused` / `budget_exhausted` / `upstream_busy` / `upstream_auth` / `not_configured` / `storage` (503), `voice_not_included` (403), `upstream` (502, OpenAI's own error).

Files: `src/policy.ts` (limits and request sanitizing, pure), `src/store.ts` (Redis and memory stores), `src/service.ts` (the handlers), `api/v1/*.ts` (one Vercel Function per route; `vercel.json` rewrites `/v1/*` to them).

## Deploy

Requires Node 20+, the Vercel CLI (`npm i -g vercel`, then `vercel login`) and a Vercel account (Hobby is enough).

```sh
npm install
vercel link                                   # once: creates/links the Vercel project
vercel env add OPENAI_API_KEY production      # a key made just for this, with a monthly limit
npm run deploy                                # vercel --prod
```

Then add Redis: in the Vercel dashboard open the project → Storage → Create Database → **Redis** (any marketplace Redis works; the free tier is enough), connect it to the project so it adds `REDIS_URL` (an Upstash REST pair `KV_REST_API_URL` + `KV_REST_API_TOKEN` also works), and deploy again so the functions pick the variables up. Check `GET /v1/config` says `"storage":"redis"`.

The service is served at `https://nib.alireza.sh` (a custom domain on the Vercel project; `https://nib-server.vercel.app` also works). The app uses that URL: `NibService.defaultURL` in `Sources/Nib/NibService.swift`. Change limits by editing the environment variables and redeploying (`vercel --prod`); no code changes needed. To pause the service, set `SERVICE_MESSAGE` and redeploy.

## Develop

```sh
npm test                 # unit tests (vitest): policy, stores, handlers with a fake OpenAI
npm run typecheck
cp .env.example .env && $EDITOR .env
vercel dev --listen 8787
scripts/smoke.sh         # config → install → chat against the dev server
```

To point an installed Nib at a dev server: `defaults write com.alshimo.nib serviceURL http://localhost:8787` (and `defaults delete com.alshimo.nib serviceURL` to go back).
