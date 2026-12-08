#!/usr/bin/env bash
# Exercises a running service end to end (needs a real OPENAI_API_KEY on the server).
#   scripts/smoke.sh                      against http://localhost:8787 (vercel dev --listen 8787)
#   scripts/smoke.sh https://nib-server.vercel.app
set -euo pipefail
BASE="${1:-http://localhost:8787}"
H=(-H "X-Nib-Client: smoke" -H "Content-Type: application/json")

echo "== config"; curl -fsS "$BASE/v1/config"; echo
TOKEN=$(curl -fsS -X POST "${H[@]}" "$BASE/v1/install" | sed -E 's/.*"token":"([^"]+)".*/\1/')
echo "== install: ${TOKEN:0:12}…"
echo "== chat"
curl -fsS -X POST "${H[@]}" -H "Authorization: Bearer $TOKEN" "$BASE/v1/chat" \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Say hi in three words."}],"max_tokens":20}'; echo
echo "== model not allowed (expect 400)"
curl -sS -o /dev/null -w "%{http_code}\n" -X POST "${H[@]}" -H "Authorization: Bearer $TOKEN" "$BASE/v1/chat" \
  -d '{"model":"gpt-5.6-sol","messages":[{"role":"user","content":"hi"}]}'
echo "== bad token (expect 401)"
curl -sS -o /dev/null -w "%{http_code}\n" -X POST "${H[@]}" -H "Authorization: Bearer nib_nope" "$BASE/v1/chat" -d '{}'
