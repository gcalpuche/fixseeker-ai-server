# Fixseeker AI server

A small server that powers the live AI features in the Fixseeker app:

- **Step-by-step guides** — a real step-by-step for the exact vehicle and
  job, with exact tools and socket sizes, from OpenAI (`gpt-4o`, upgraded
  from `gpt-4o-mini` on 2026-12-04, roughly 2 cents per guide). Guides are
  **grounded**: the server first looks up real web results for the exact
  vehicle + question (Bing, DuckDuckGo fallback; iFixit/Car Talk/Reddit
  excluded) and the model writes from the top sources. If the lookup fails,
  the guide is written ungrounded rather than failing.
- **Photo identification** — identify a car part from a photo, from OpenAI
  vision (`gpt-4o`).

It also counts each user's AI use per calendar month and enforces the plan
caps, so the free tier cannot run up an OpenAI bill.

## Run it locally

```bash
cd server
npm install
OPENAI_API_KEY=sk-... node server.js
```

The server listens on port 3000 (or `$PORT` if set). Open
`http://localhost:3000/` — you should see
`{"service":"fixseeker-ai-server","status":"ok"}`.

The key comes from the `OPENAI_API_KEY` environment variable only. Never
paste a real key into code, a config file, or a test. If the key is missing,
the server still starts, but the AI endpoints answer 503 until it is set.

## Monthly caps (Gian's tier plan, docs/pricing-options.md)

| Plan | Step-by-step / month | Photo IDs / month |
| --- | --- | --- |
| Free | 2 | 2 |
| $2.99 | 10 | 10 |
| $6.99 | 20 | 25 |
| $9.99 | 30 | 50 |

- Counts are per user, per calendar month.
- Only a **successful** AI call counts. A failed call (bad input, OpenAI
  error) does not use up a turn.
- When a user is over their cap the server answers **HTTP 429** with
  `{"error":"limit_reached","remaining":0}` and **does not call OpenAI**.
- Counts live in `usage.json` next to `server.js`. It is gitignored, so it
  survives restarts on the same machine but does not go into the repo.
  **This moves to a real database later** — `usage.json` is fine while there
  are few users, but it will not survive a fresh deploy or scale to more
  than one server.

## What the app must send

The app sends `userId` and `plan` with each request. `plan` is one of
`free`, `2.99`, `6.99`, `9.99` — the plan shown on the app's Settings page.

**Trust limitation (first version):** the app tells the server which plan
the user is on, and the server believes it. There is no sign-in yet, so a
user could claim a higher plan. Real sign-in and server-side plan checks
come later, before launch.

### POST /api/step-by-step

```json
{
  "userId": "user-123",
  "plan": "free",
  "year": 2020,
  "make": "Ford",
  "model": "F-150",
  "engine": "5.0L V8",
  "job": "replace front brake pads"
}
```

`engine` is optional. `year` must be 1950–2027.

Response:

```json
{
  "steps": ["1. ...", "2. ..."],
  "tools": ["10mm socket", "..."],
  "notes": "Torque for the caliper bracket bolts: not on file."
}
```

The prompt tells the AI to give torque values only when it is confident
they are right for that exact vehicle, and to write **"not on file"**
instead of guessing. It must never invent a torque, bolt size, or spec.

### POST /api/photo-id

```json
{
  "userId": "user-123",
  "plan": "free",
  "image": "data:image/jpeg;base64,/9j/4AAQ..."
}
```

`image` is a base64 data URL, up to about 5 MB. Response:

```json
{
  "part": "alternator",
  "confidence": "high",
  "whatItDoes": "...",
  "commonSymptoms": ["...", "..."]
}
```

If the AI is unsure, `part` is `"could not identify"` and `confidence`
is `"low"` — it says so instead of guessing.

### GET /api/usage?userId=user-123&plan=free

Response:

```json
{
  "userId": "user-123",
  "plan": "free",
  "month": "2026-12",
  "stepsUsed": 2,
  "stepsLimit": 5,
  "stepsRemaining": 3,
  "photosUsed": 1,
  "photosLimit": 2,
  "photosRemaining": 1
}
```

Unlimited limits come back as `null` (for example `stepsLimit: null` on a
paid plan).

### Errors

- `400` — missing or bad input (`{"error":"bad_request","message":"..."}`).
- `429` — over the monthly cap (`{"error":"limit_reached","remaining":0}`).
- `502` — OpenAI could not be reached or its reply could not be read.
- `503` — no API key is set on the server.
- `404` — unknown endpoint.

## Deploy it (Render, free tier)

1. Put this `server/` folder in a Git repo (GitHub, for example).
2. In Render, create a **Web Service** from that repo. Render picks up
   `render.yaml` in this folder: build `npm install`, start `node server.js`.
3. In the Render dashboard, open the service, go to **Environment**, and add
   the variable `OPENAI_API_KEY` with Gian's OpenAI key as the value.
   **That dashboard field is where the key is entered — nowhere else.**
   The key is never written into the repo.
4. Render gives the service a URL like
   `https://fixseeker-ai-server.onrender.com`. That is the URL the app calls.
   Note: on the free tier Render spins the service down after inactivity,
   so the first request after a while can take ~30 seconds to wake it up.
5. Check it is live: open `https://<your-service>.onrender.com/` in a
   browser — it should show `{"service":"fixseeker-ai-server","status":"ok"}`.

Later the app's step-by-step and photo-ID calls switch from their built-in
procedures to this server's `/api/step-by-step` and `/api/photo-id`
endpoints.
