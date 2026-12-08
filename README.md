# nib-server

The hosted service behind **Nib's free service** in the [Nib](https://github.com/alshimo/Nib) macOS app. It lets Nib work out of the box, without the user bringing an API key: the app sends requests here, and this Worker forwards them to OpenAI with Nib's own key, within daily limits. Users who add their own OpenAI or OpenRouter key in Nib never touch this service.

It is a single Cloudflare Worker with no dependencies at runtime. One KV namespace holds hashed install tokens and daily counters.

## What it promises

**Nothing is logged, under any circumstances.** Request and response bodies pass straight through to OpenAI and are never stored, logged or inspected beyond counting characters. There is no account, no analytics, and `wrangler.toml` keeps Workers Logs off (`observability.enabled = false`). KV holds only:

- `token:<sha256>` → the day a token was issued (the token itself is never stored).
- `usage:<sha256>:<day>` → that token's request and token counts for the day.
- `installs:<sha256 of IP>:<day>` → how many tokens a network registered that day.
- `global:<day>` → the day's estimated spend in USD.

Counters expire a day after their day ends. What OpenAI does with forwarded requests is governed by [its API data policy](https://platform.openai.com/docs/guides/your-data); Cloudflare sees connection metadata as any host would.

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
| Voice: model and length | gpt-4o-mini-transcribe, 2 minutes, 2 MB | `TRANSCRIPTION_MODEL` (empty = off), `MAX_AUDIO_SECONDS`, `MAX_AUDIO_BYTES` |
| Kill switch | off | `SERVICE_MESSAGE` (any text pauses the service and shows it in the app) |

The global budget is the real ceiling on cost: once the day's estimated spend reaches it, every request gets a friendly "try tomorrow or add your own key" until midnight UTC. Estimates come from `PRICING` (USD per 1M tokens, `[input, output]`) and `TRANSCRIPTION_PRICING` (USD per minute); keep them in step with OpenAI's price list. On top of this, set a hard monthly limit on the OpenAI key itself in the OpenAI dashboard.

KV counters are read-modify-write, so a burst of parallel requests can slip slightly past a limit; that's fine for a free allowance. If exactness ever matters, move the counters to a Durable Object.

## API

All responses are JSON. Errors look like `{"error":{"code":"…","message":"…"}}`; the message is written for the end user and the app shows it as is. Every POST needs an `X-Nib-Client: <app version>` header.

| Endpoint | Auth | What it does |
| --- | --- | --- |
| `GET /v1/config` | none | Models, limits, voice settings, `paused` and `message`. The app caches this. |
| `POST /v1/install` | none | Issues `{"token":"nib_…"}`. The app stores it in the Keychain. |
| `POST /v1/chat` | `Bearer <token>` | OpenAI chat-completions body (`model`, `messages`, `max_tokens`/`max_completion_tokens`, `temperature`, `reasoning_effort`). Other fields are dropped. Returns OpenAI's reply with `usage.cost` added (estimated USD). |
| `POST /v1/transcribe` | `Bearer <token>` | Multipart `file` (m4a), optional `language`, `prompt`, `duration_seconds`. The model is always `TRANSCRIPTION_MODEL`. Returns `{"text":"…","model":"…"}`. |

Error codes the app reacts to: `invalid_token` (401; the app registers again), `model_not_allowed` (400), `input_too_long` / `audio_too_long` (413), `daily_requests` / `daily_tokens` / `install_limit` (429), `service_paused` / `budget_exhausted` / `upstream_busy` / `upstream_auth` (503), `voice_not_included` (403), `upstream` (502, OpenAI's own error).

## Deploy

Requires Node 20+ and a Cloudflare account (the free Workers plan is enough).

```sh
npm install
npx wrangler login
npx wrangler kv namespace create USAGE        # paste the id into wrangler.toml
npx wrangler secret put OPENAI_API_KEY        # a key made just for this, with a monthly limit
npm run deploy
```

The deploy prints the URL, `https://nib-api.<your-subdomain>.workers.dev`. Put that URL in the app: `NibService.defaultURL` in `Sources/Nib/NibService.swift`. Change limits by editing `[vars]` in `wrangler.toml` and deploying again; no code changes needed. To pause the service, set `SERVICE_MESSAGE` and deploy.

## Develop

```sh
npm test                 # policy unit tests (vitest)
npm run typecheck
cp .dev.vars.example .dev.vars && $EDITOR .dev.vars
npm run dev              # http://localhost:8787
scripts/smoke.sh         # config → install → chat against the dev server
```

To point an installed Nib at a dev server: `defaults write com.alshimo.nib serviceURL http://localhost:8787` (and `defaults delete com.alshimo.nib serviceURL` to go back).
