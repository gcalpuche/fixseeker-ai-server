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

- **Support messages** — `POST /api/support` forwards a Help-form message
  from the app to the developer by email (via the Resend HTTPS API; SMTP
  is an optional fallback). The destination
  address and the API credentials live only in environment variables;
  the address never appears in the app or in any server response.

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
- **Step-by-step counts distinct searches, not calls** (2026-12-10): the
  app sends a `searchKey` (normalized vehicle + question) with each
  request, and the server keeps the month's set of served keys per user
  (`stepKeys` in `usage.json`). Re-serving a key already in the set is
  free and never 429s; only a new key consumes a use. A request without
  a `searchKey` (older app build) records a synthetic unique key, so
  each such call counts once. Key-based counting started fresh at this
  deploy — the old numeric call counts were not carried over. Photo IDs
  still count per successful call, exactly as before.
- **Tool sizes are enforced against the guide's own steps** (2026-12-10):
  generation is nondeterministic, and a weak draw can return generic set
  names ("Socket wrench set (specific sizes not on file)") for a guide
  whose steps name concrete sizes (T15, 7 mm, 10 mm). Before responding,
  the server mines the sizes the steps name and — when the tools list
  carries none of them — merges concrete entries for those sizes into
  the tools list and drops the generic set entries they supersede.
  Sizes are never invented: only sizes stated in the steps are used,
  and guides whose steps name no sizes pass through unchanged.
- **Guide quality gate** (2026-12-10): tool-size enforcement cannot
  help when the weak draw is generic all the way down — steps naming
  no sizes at all even though the grounding research named the real
  fasteners. After generation, the server compares the fastener sizes
  in the research with the sizes the guide's steps use; when the
  research named sizes and the steps use none of them, the guide is
  regenerated once with those sizes and the research's method called
  out. The regenerated guide is served when it arrives, otherwise the
  original is. The gate runs inside the same request, so counting is
  unchanged — still one use per distinct search. The response's
  `grounding` debug string gains a `| regen` note when the gate fired.
- **Symptom jobs get a DIY diagnosis, not a dealer procedure**
  (2026-12-10): jobs are classified from the job text — symptom markers
  (stalls, dies, won't start, rough idle, misfire, noise words,
  leaking, shaking, overheating, warning light, ...) make a symptom
  job, while an explicit component test ("how to test ...") or a
  repair verb with its object stays a procedure job. Symptom jobs add
  a writer-prompt block: most likely causes first, ordered by
  likelihood, a hands-on owner check per cause, and the concrete specs
  from the research — and never dealer-only steps (ISTA/dealer
  diagnostic software, module programming, DME/module software
  updates, integration levels, immobilizer/CAS procedures) or a
  module/part replacement before the basic checks. A symptom gate
  then regenerates the guide once when the first draw still contains
  dealer-only markers or leads with a part swap; the response's
  `grounding` debug string gains a `| diyregen` note when it fired.
  Counting is unchanged — still one use per distinct search.
- **Guide research runs through Serper first** (2026-12-10): every
  gate above compares the guide against its research, and the
  Responses-API web-search research proved to be the weak link — few
  and wildly variable sources (2–6 URLs; sometimes the right DIY
  pages, sometimes dealer TSBs, sometimes almost nothing). Guides now
  research through Serper (the same Google-results provider as
  `/api/search`, `SERPER_API_KEY`) with the bare query a person would
  type — year, make, model, job; no engine/trim — taking the top ~5
  organic results and fetching their page text. A symptom job leads
  with a diagnosis framing ("… causes diagnose"); a thin first pass
  (fewer than 3 sources) earns one top-up pass with the alternate
  query, at most 2 Serper calls per guide. The web-search research
  remains as the fallback when Serper returns nothing usable or
  errors, with its own top-up. The response's `grounding` debug string
  names the producing path: `serper ok (n urls)` vs
  `websearch ok (n urls)`. Serper failures never fail the guide.
- **Deflection gate** (2026-12-10): a guide whose first two steps
  send the reader to a dealership, a service manual, or a
  subscription service (AllData, TechConnect, "consult a
  professional") — or whose tools list has no concrete entry while
  the research holds concrete specifics — is regenerated once as the
  hands-on procedure itself; the `grounding` debug string gains a
  `| deflregen` note when it fired. The symptom gate's dealer
  markers also grew TSB artifacts: a numbered "repair instruction"
  reference, and an early directive to replace a control module tied
  to a part number. Counting is unchanged throughout — any
  regeneration still counts exactly one use per distinct search.
- **Fastener-size top-up for size-less research** (2026-12-10): one
  gap survived the research rebuild — a draw whose research names no
  fastener sizes at all (the Escalade fog-light job grounded fine and
  produced a real procedure, but none of its pages listed the
  T15 / 7 mm / 10 mm fasteners, so the tools still read "specific
  sizes not on file" and neither the size gate nor tool-size
  enforcement had anything to work with). After the research is
  assembled — whichever path produced it — if it contains no
  fastener-size tokens, the server runs one extra Serper query aimed
  at the sizes ("… bolt size socket size"), reads the top pages, and
  merges any size-bearing material into the research the writer sees.
  At most one top-up per guide (at most 3 Serper calls per guide in
  total); a failed or fruitless top-up changes nothing. The
  `grounding` debug string gains a `| sizetopup` note when it merged.
  Counting is unchanged — still one use per distinct search.
- **Video results mirror Google's page order** (2026-12-10):
  `/api/search` with `type: "video"` used to come solely from
  Serper's `/videos` endpoint, whose ranking is YouTube-style
  (accumulated views) — for the 2025 Escalade fog-light query it led
  with a 2015–2020 video, while google.com's results page puts the
  exact-year 2025 video first in its video block. Serper's `/search`
  response carries that block as a `videos` array in page order, so
  the video path now takes the block first, in that order, and fills
  the remaining slots (10 total, as before) from `/videos` in its
  order, skipping URLs already present. No block — or a failed block
  call — falls back to `/videos` alone, exactly as before; the
  merged list is what the 10-minute cache stores. Video results also
  keep the info Google shows: `channel`, `duration`, `date`, and
  `thumbnail` pass through when the provider supplies them (the app
  does not display them yet). Web results are unchanged.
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

Besides the guide's own web research, the handler also runs the same
two torque queries `/api/torque-specs` uses (`"<year> <make> <model>
<job> torque specs"` and `"... torque specifications"` — bare vehicle
only, engine/trim never included) and appends the numbered results to
the prompt as a labeled "Torque sources for this job" block. That
research reads the top results' page text as well as their snippets
(see `/api/torque-specs` below), so the block carries the values the
pages' spec charts state. The fetch is best-effort: if it fails or
returns nothing, the guide generates exactly as before.

The prompt tells the AI to include a torque value in a step when a
source in the prompt — the web research or the Torque sources block —
states one for that fastener or part, copied exactly as the source
states it — value and units as given, no unit conversion, no rounding
— including a tightening sequence or torque-plus-angle note only when
a source states it. When the Torque sources state a value for a
fastener or part a step tightens or installs, that step must include
the value. It must never state a torque value no source in the prompt
gives — no estimating, no typical values, nothing from general
knowledge — and writes **"not on file"** instead, only when no source
anywhere in the prompt states a torque for that fastener. It must
never invent a torque, bolt size, or spec.

The writer does not always weave the values into its steps, so once
the final guide is settled the server also appends the torque list
to the guide's `notes` itself. It runs the same lookup
`/api/torque-specs` uses, through the shared `getTorqueSpecs()`
helper backed by the same in-memory cache — a guide lookup and a
Torque-tab lookup for the same vehicle+job share one cached answer
and burn no extra Serper/OpenAI credits. When the lookup returns
specs, `notes` gains a written section — "Torque specs for this job
(from Google results):" followed by one "• <item> — <spec>" line per
spec, in the list's returned (Google) order — appended even if the
writer already put some values in the steps. The append is
best-effort: any failure, or an empty list, returns the guide
exactly as generated, and it adds no extra plan counting (the
guide's own use is the only one counted).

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

### POST /api/support

Forwards a Help-form message from the app to the developer by email. The
app shows only a "Sent" confirmation — the destination address is never
returned to the app or shown anywhere in it.

```json
{
  "topic": "Problem with the app",
  "name": "Sam",
  "email": "sam@example.com",
  "message": "The camera button does nothing on my phone."
}
```

- `message` is required (max 5,000 characters); `email` must be a valid
  address so the developer can reply (it goes in the email's Reply-To);
  `topic` and `name` are optional.
- Rate limit: 5 messages per IP per hour (in memory) → `429`.
- Response on success: `{"ok": true}`.
- Sending goes through the **Resend HTTPS API** (`RESEND_API_KEY` set →
  mail is sent from `onboarding@resend.dev` to `SUPPORT_TO`, with the
  sender's address as Reply-To). Render's free tier blocks outbound SMTP
  ports (465/587 hang and fail), which is why the API over HTTPS is the
  primary transport. If `RESEND_API_KEY` is absent but the `SMTP_*` vars
  are set, the server falls back to SMTP.
- If neither transport is configured on the server, the endpoint answers
  `503 {"error":"support_not_configured"}` and sends nothing.

Required environment variables (set in the Render dashboard, never in
code or in this repo):

| Variable | Value |
| --- | --- |
| `RESEND_API_KEY` | API key from the Resend dashboard — the primary sending transport |
| `SUPPORT_TO` | The developer's email address — where support mail is delivered |
| `SMTP_HOST` | `smtp.gmail.com` (optional fallback transport) |
| `SMTP_PORT` | `465` (optional fallback transport) |
| `SMTP_USER` | The Gmail address the mail is sent from (optional fallback transport) |
| `SMTP_PASS` | A Gmail **App Password** for that account (requires 2-Step Verification on the account; the normal account password will not work) (optional fallback transport) |

### POST /api/code-description

The written description the Code Lookup page shows under a code's
standard definition. No purchased code data — the text comes "the
Google way": Serper is queried with the bare words a person types
(`"<year> <make> <model> <code> code causes"` and `"<code> code what to
check"`, vehicle words omitted when empty, engine/trim never included)
and gpt-4o writes strictly from the returned titles and snippets.

```json
{
  "code": "P0171",
  "year": 2024,
  "make": "Toyota",
  "model": "Corolla"
}
```

`code` is required; `year`, `make`, and `model` may be empty. Response:

```json
{
  "ok": true,
  "meaning": "The engine is getting too much air or too little fuel on bank 1.",
  "causes": ["Vacuum leak", "..."],
  "checks": ["Listen for hissing around the intake hoses", "..."]
}
```

- `meaning` is 1–2 plain sentences; `causes` and `checks` carry at
  most 5 short entries each. Repair costs and prices never appear.
- On any failure the response is `{"ok": false}` with a suitable
  status (`400` bad code, `502` research/writing failed, `503` a key
  is not set) — the app simply shows no description.
- Not counted against plan caps. Finished answers are cached in
  memory keyed by code+vehicle for 24 hours, so repeat lookups burn
  no further Serper/OpenAI credits.

### POST /api/torque-specs

The Torque Specs tab in the search results: the torque values for
the job the user just searched, found "the Google way" (no licensed
data). Serper is queried with the bare words a person types
(`"<year> <make> <model> <job> torque specs"` and `"<year> <make>
<model> <job> torque specifications"`, vehicle words omitted when
empty, engine/trim never included) and gpt-4o extracts ONLY the
torque specifications the returned titles, snippets and page text
actually state — each fastener or item, its value with the units
the source gives, and any tightening sequence or torque-plus-angle
note the source states. Every spec is attributed to one numbered
research result, and the server maps that number back to the
result's real title and URL, so a spec never carries an invented
source.

The research reads the top results' pages, not only their
snippets: a spec chart lives in the page body, and a snippet rarely
states more than a value or two. The first 4 fetchable results
(Google order; video pages and PDFs skipped) are fetched in
parallel with a 6-second timeout each, and only each page's
torque-bearing lines — chart rows and sentences that state a
value — are kept (at most 2,500 characters per page, 10,000 in
total) and appended to that same numbered result's research
entry, so a value read from a page is still attributed to that
page. A page that fails to load, times out, or is blocked simply
leaves its result snippet-only; page reading never fails the
lookup.

```json
{
  "year": 2010,
  "make": "Toyota",
  "model": "Corolla",
  "job": "front brake pads replacement"
}
```

`job` is required; `year`, `make`, and `model` may be empty.
Response:

```json
{
  "ok": true,
  "intro": "Torque specs found for your 2010 Toyota Corolla front brake job.",
  "specs": [
    {
      "item": "Caliper bracket bolts",
      "spec": "79 ft-lb (107 Nm)",
      "sourceTitle": "...",
      "sourceUrl": "https://..."
    }
  ]
}
```

- Values are copied as the sources state them — never invented,
  converted, or rounded. Repair costs and prices never appear.
- When the research states no torque values, the response is a
  successful empty result: `{"ok": true, "intro": "", "specs": []}`.
- On failure the response is `{"ok": false}` with a suitable status
  (`400` bad input, `502` research/writing failed, `503` a key is
  not set).
- The endpoint itself does no plan counting (the app applies its
  shared Step-by-Step/Tools allowance before calling). Finished
  answers are cached in memory keyed by vehicle+job for 24 hours.

### Errors

- `400` — missing or bad input (`{"error":"bad_request","message":"..."}`).
- `429` — over the monthly cap (`{"error":"limit_reached","remaining":0}`).
- `502` — OpenAI could not be reached or its reply could not be read.
- `503` — no API key is set on the server; on `/api/support`, the support
  email env vars are not set (`support_not_configured`).
- `404` — unknown endpoint.

## Deploy it (Render, free tier)

1. Put this `server/` folder in a Git repo (GitHub, for example).
2. In Render, create a **Web Service** from that repo. Render picks up
   `render.yaml` in this folder: build `npm install`, start `node server.js`.
3. In the Render dashboard, open the service, go to **Environment**, and add
   the variable `OPENAI_API_KEY` with Gian's OpenAI key as the value.
   **That dashboard field is where the key is entered — nowhere else.**
   The key is never written into the repo. For support email forwarding,
   also add `RESEND_API_KEY` and `SUPPORT_TO` there (the `SMTP_*` vars are
   an optional fallback — see POST /api/support above).
4. Render gives the service a URL like
   `https://fixseeker-ai-server.onrender.com`. That is the URL the app calls.
   Note: on the free tier Render spins the service down after inactivity,
   so the first request after a while can take ~30 seconds to wake it up.
5. Check it is live: open `https://<your-service>.onrender.com/` in a
   browser — it should show `{"service":"fixseeker-ai-server","status":"ok"}`.

Later the app's step-by-step and photo-ID calls switch from their built-in
procedures to this server's `/api/step-by-step` and `/api/photo-id`
endpoints.
