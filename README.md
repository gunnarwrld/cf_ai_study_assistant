# AI Study Assistant

A Cloudflare Worker chat demo that answers study questions with Workers AI (Llama 3.3) and keeps each session's history in a Durable Object. It is a learning project, not a hosted tutoring product with accounts or moderation.

Live demo: https://cf-ai-study-assistant.gunnarwrld.workers.dev

[PROMPTS.md](PROMPTS.md) records how AI prompts were used while building this project. [ARCHITECTURE.md](ARCHITECTURE.md) holds architecture diagrams. [TESTING.md](TESTING.md) is the manual testing guide. [CONTRIBUTING.md](CONTRIBUTING.md) is the contribution guide.

## Highlights

- **One Worker serves the UI and the API.** `wrangler.toml` binds `./frontend` as Worker assets. `/health`, `/api/*` and WebSocket upgrades run in `worker/index.js`.
- **Session history in SQLite Durable Objects.** Each `sessionId` maps to one `StudyAgent`. History is stored under `chatHistory` and trimmed to the last 50 messages.
- **Workers AI with a fixed prompt.** `worker/study-agent.js` calls `@cf/meta/llama-3.3-70b-instruct-fp8-fast` with `max_tokens` 1024 and `temperature` 0.7. The last 10 stored messages are sent as context.
- **REST and WebSocket chat.** `POST /api/chat`, `GET`/`DELETE /api/history`, and `GET /api/search` work over HTTP. The browser UI prefers a WebSocket on `/api/chat` and falls back to REST.
- **Search is a substring match.** `searchHistory` lowercases the stored message text and keeps messages whose `content` includes the query.

## Architecture

```text
Browser (frontend/)
    |  HTTP and WebSocket, sessionId in the query
Worker (worker/index.js)
    |  /health stays here; other paths go to the Durable Object
StudyAgent (worker/study-agent.js)
    |  chatHistory in Durable Object storage
Workers AI  (@cf/meta/llama-3.3-70b-instruct-fp8-fast)
```

The Worker reads `sessionId` from the query string, then `X-Session-ID`, then a new UUID. It strips `/api` from the path and forwards the request to the Durable Object. CORS is `Access-Control-Allow-Origin: *`.

| Setting | Value in `wrangler.toml` |
| --- | --- |
| Worker name | `cf-ai-study-assistant` |
| Entry | `worker/index.js` |
| Compatibility date | `2024-01-01` |
| Compatibility flags | `nodejs_compat` |
| Assets | `./frontend` |
| Durable Object binding | `STUDY_AGENT` (`StudyAgent`) |
| Workers AI binding | `AI` |

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | `{ "status": "ok", "timestamp": ... }` |
| `POST` | `/api/chat?sessionId=` | Body `{ "message": "..." }`. Returns `{ response, timestamp }` |
| `GET` | `/api/history?sessionId=&limit=` | Last messages. `limit` must be an integer from 1 to 50 and defaults to 20 when omitted; invalid values return `400 {"error":"invalid_limit"}` |
| `DELETE` | `/api/history?sessionId=` | Clears that session's history |
| `GET` | `/api/search?sessionId=&q=` | Messages whose text contains `q` |

WebSocket messages: `{ "type": "chat", "message": "..." }`, `{ "type": "getHistory", "limit": 20 }`, `{ "type": "search", "query": "..." }`. Both REST and WebSocket accept the same history limit: an integer from 1 to 50, defaulting to 20 only when omitted. Invalid limits return `400 {"error":"invalid_limit"}` or `{ "type": "error", "code": "invalid_limit" }`.

## Quick start

You need Node.js 16 or newer (`package.json` `engines`) and a Cloudflare account that can run Workers AI. Wrangler is a local devDependency.

```bash
git clone https://github.com/gunnarwrld/cf_ai_study_assistant.git
cd cf_ai_study_assistant
npm install
npx wrangler login
npm run dev
```

`npx wrangler login` is needed before `npm run dev` with Workers AI and before a deploy.

Wrangler serves the app at `http://localhost:8787`. The frontend talks to the origin that served the page, including `127.0.0.1` and other local ports.

```bash
curl http://localhost:8787/health

curl -X POST "http://localhost:8787/api/chat?sessionId=test123" \
  -H "Content-Type: application/json" \
  -d "{\"message\": \"Explain photosynthesis\"}"

curl "http://localhost:8787/api/history?sessionId=test123"
curl "http://localhost:8787/api/search?sessionId=test123&q=photosynthesis"
curl -X DELETE "http://localhost:8787/api/history?sessionId=test123"
```

Deploy the Worker (assets included) with `npm run deploy`. `npm run pages:deploy` still exists in `package.json`, but the current Wrangler config serves `frontend/` from the Worker.

## Tests and CI

`npm test` runs the Node suite in `test/`. It needs no Cloudflare account. GitHub Actions runs `npm ci`, `npm test`, and `node --check` on pull requests and on `main`. Manual checks are listed in [TESTING.md](TESTING.md).

## Limits

- Coursework-style demo. No login. Anyone who knows a `sessionId` can read, search or clear that history.
- `.dev.vars.example` lists `MAX_HISTORY_MESSAGES`, `AI_TEMPERATURE`, `AI_MAX_TOKENS`, `OPENAI_API_KEY` and `MAX_CONTEXT_CHARS`. The Worker reads `MAX_CONTEXT_CHARS`. History length, token cap and temperature stay hardcoded.
- `GET /api/search` with a missing, empty, or blank `q` returns `400 invalid_query`.
- Empty, blank, or non-string chat messages are rejected with `invalid_message`.
- [ARCHITECTURE.md](ARCHITECTURE.md) still describes Cloudflare Pages, React and an Agent SDK. The code is vanilla JS served by the Worker.
- `dev-helper.bat` tries to open `QUICKSTART.md`, which is not in the repository.

## License

MIT. See [LICENSE](LICENSE).
