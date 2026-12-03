// Fixseeker AI server — live step-by-step guides and photo identification.
//
// The OpenAI key is read ONLY from the OPENAI_API_KEY environment variable
// at runtime. It never appears in code, config, docs, or tests.
//
// Usage caps (from docs/pricing-options.md, Gian's tier plan):
//   free   — 5 step-by-step/month, 2 photo IDs/month
//   2.99   — unlimited step-by-step, 10 photo IDs/month
//   6.99   — unlimited step-by-step, 25 photo IDs/month
//   14.99  — unlimited step-by-step, 50 photo IDs/month
// Counts are per user per calendar month, kept in usage.json next to this
// file. Only successful AI calls are counted. Over-cap requests get HTTP 429
// and OpenAI is never called for them.

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const TEXT_MODEL = 'gpt-4o-mini'; // cheap, ~1 cent per guide
const VISION_MODEL = 'gpt-4o'; // photo identification
const USAGE_FILE = path.join(__dirname, 'usage.json');
const MAX_IMAGE_CHARS = 7000000; // ~5 MB of image data as base64

if (!OPENAI_API_KEY) {
  console.warn('WARNING: OPENAI_API_KEY is not set. AI endpoints will return 503 until it is set.');
}

// ---------------------------------------------------------------- plans ----

const PLANS = {
  free: { steps: 5, photos: 2 },
  '2.99': { steps: Infinity, photos: 10 },
  '6.99': { steps: Infinity, photos: 25 },
  '14.99': { steps: Infinity, photos: 50 },
};

// ------------------------------------------------------------ usage store ----

function monthKey(date) {
  const d = date || new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function loadUsage() {
  try {
    const raw = fs.readFileSync(USAGE_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') return data;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Could not read usage.json, starting fresh:', err.message);
  }
  return {};
}

function saveUsage(data) {
  // Write to a temp file then rename, so a crash mid-write never corrupts it.
  const tmp = USAGE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, USAGE_FILE);
}

let usage = loadUsage();

function recordKey(userId, month) {
  return userId + '|' + month;
}

function getCounts(userId) {
  const rec = usage[recordKey(userId, monthKey())] || { steps: 0, photos: 0 };
  return { steps: rec.steps || 0, photos: rec.photos || 0 };
}

function increment(userId, kind) {
  const month = monthKey();
  const key = recordKey(userId, month);
  const rec = usage[key] || { steps: 0, photos: 0 };
  rec[kind] = (rec[kind] || 0) + 1;
  usage[key] = rec;
  saveUsage(usage);
  return rec[kind];
}

function remainingFor(plan, used, kind) {
  const limit = PLANS[plan][kind];
  if (limit === Infinity) return { limit: null, used, remaining: null };
  return { limit, used, remaining: Math.max(0, limit - used) };
}

// ------------------------------------------------------------------ app ----

const app = express();
app.use(express.json({ limit: '10mb' }));

// CORS: the Fixseeker app calls this server from browsers (web app, and the
// Capacitor app's webview), so browsers send an OPTIONS preflight first.
// Answer it and allow cross-origin requests; without this the browser blocks
// every call even though the server itself works fine.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function badRequest(res, message) {
  return res.status(400).json({ error: 'bad_request', message });
}

// The AI sometimes writes an invented number next to "(not on file)", e.g.
// "34 lb-ft (not on file)". Strip just the number so only "not on file" remains.
function scrubNotOnFile(text) {
  return String(text)
    .replace(/\d+(?:\.\d+)?\s*(?:lb-ft|ft-lb|ft\.?\s*lbs?|in-lb|Nm|N·m)\s*\(not on file\)/gi, 'not on file')
    .replace(/\d+(?:\.\d+)?\s*\(not on file\)/gi, 'not on file');
}

function requireUserAndPlan(req, res) {
  const body = req.body || {};
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  const plan = typeof body.plan === 'string' ? body.plan.trim() : '';
  if (!userId || userId.length > 200) return { error: badRequest(res, 'userId is required.') };
  if (!Object.prototype.hasOwnProperty.call(PLANS, plan)) {
    return { error: badRequest(res, 'plan must be one of: free, 2.99, 6.99, 14.99.') };
  }
  return { userId, plan };
}

function requireString(value, field, maxLen) {
  if (typeof value !== 'string' || !value.trim()) return field + ' is required.';
  if (value.length > maxLen) return field + ' is too long.';
  return null;
}

async function callOpenAI(messages, model) {
  if (!OPENAI_API_KEY) {
    const err = new Error('AI is not configured on this server (no API key).');
    err.status = 503;
    err.code = 'ai_not_configured';
    throw err;
  }
  let resp;
  try {
    resp = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + OPENAI_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        response_format: { type: 'json_object' },
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (err) {
    const e = new Error('Could not reach OpenAI: ' + err.message);
    e.status = 502;
    e.code = 'ai_unreachable';
    throw e;
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (data.error && data.error.message) || 'OpenAI request failed.';
    const e = new Error(msg);
    e.status = 502;
    e.code = 'ai_error';
    throw e;
  }
  const text = data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content : '';
  try {
    return JSON.parse(text);
  } catch (err) {
    const e = new Error('OpenAI returned a response that could not be read. Please try again.');
    e.status = 502;
    e.code = 'ai_bad_response';
    throw e;
  }
}

function handleAiError(res, err) {
  const status = err.status || 500;
  return res.status(status).json({ error: err.code || 'server_error', message: err.message });
}

// ------------------------------------------------------------- endpoints ----

app.get('/', (req, res) => {
  res.json({ service: 'fixseeker-ai-server', status: 'ok' });
});

// Remaining monthly AI use for a user.
app.get('/api/usage', (req, res) => {
  const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
  const plan = typeof req.query.plan === 'string' ? req.query.plan.trim() : '';
  if (!userId || userId.length > 200) return badRequest(res, 'userId is required.');
  if (!Object.prototype.hasOwnProperty.call(PLANS, plan)) {
    return badRequest(res, 'plan must be one of: free, 2.99, 6.99, 14.99.');
  }
  const counts = getCounts(userId);
  const steps = remainingFor(plan, counts.steps, 'steps');
  const photos = remainingFor(plan, counts.photos, 'photos');
  res.json({
    userId,
    plan,
    month: monthKey(),
    stepsUsed: steps.used,
    stepsLimit: steps.limit,
    stepsRemaining: steps.remaining,
    photosUsed: photos.used,
    photosLimit: photos.limit,
    photosRemaining: photos.remaining,
  });
});

// Live step-by-step guide for one vehicle and one job.
app.post('/api/step-by-step', async (req, res) => {
  const parsed = requireUserAndPlan(req, res);
  if (parsed.error) return;
  const { userId, plan } = parsed;
  const body = req.body;

  const year = String(body.year || '').trim();
  const make = typeof body.make === 'string' ? body.make.trim() : '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const engine = typeof body.engine === 'string' ? body.engine.trim() : '';
  const job = typeof body.job === 'string' ? body.job.trim() : '';

  const yearNum = Number(year);
  if (!Number.isInteger(yearNum) || yearNum < 1950 || yearNum > 2027) {
    return badRequest(res, 'year must be a year between 1950 and 2027.');
  }
  for (const [value, field] of [[make, 'make'], [model, 'model'], [job, 'job']]) {
    const errMsg = requireString(value, field, 200);
    if (errMsg) return badRequest(res, errMsg);
  }
  if (engine && engine.length > 200) return badRequest(res, 'engine is too long.');

  // Cap check first: over-cap users never reach OpenAI.
  const counts = getCounts(userId);
  if (counts.steps >= PLANS[plan].steps) {
    return res.status(429).json({ error: 'limit_reached', remaining: 0 });
  }

  const vehicle = [year, make, model, engine].filter(Boolean).join(' ');
  const prompt = [
    'You are a repair guide for DIY mechanics. Write a step-by-step repair guide',
    'for this exact vehicle and job: ' + vehicle + ' — ' + job + '.',
    '',
    'Rules:',
    '1. Numbered steps only, specific to this exact vehicle and job. No generic',
    '   filler, no owner or forum comments dressed up as steps, no unrelated info.',
    '2. List the exact tools for this job on this vehicle, with socket and wrench',
    '   sizes where they apply. Never list generic tools.',
    '3. Give torque values ONLY when you are confident they are correct for this',
    '   exact vehicle. If a torque or spec cannot be verified, write ONLY the words',
    '   "not on file" and no number at all. Never write a torque value with "not on',
    '   file" next to it, and never write a number followed by "(not on file)".',
    '   Never guess or invent a torque, bolt size, or spec.',
    '4. Note safety warnings that matter for this job (battery, hot parts, fuel,',
    '   lifting the vehicle) briefly.',
    '',
    'Reply as JSON only, with exactly these keys:',
    '{ "steps": ["1. ...", "2. ..."], "tools": ["...", "..."], "notes": "short notes, including any torque marked not on file" }',
  ].join('\n');

  try {
    const result = await callOpenAI(
      [{ role: 'user', content: prompt }],
      TEXT_MODEL
    );
    const steps = Array.isArray(result.steps) ? result.steps.map(String).map(scrubNotOnFile) : [];
    const tools = Array.isArray(result.tools) ? result.tools.map(String).map(scrubNotOnFile) : [];
    const notes = typeof result.notes === 'string' ? scrubNotOnFile(result.notes) : '';
    if (!steps.length) throw Object.assign(new Error('OpenAI returned no steps.'), { status: 502, code: 'ai_bad_response' });
    increment(userId, 'steps'); // count only successful calls
    res.json({ steps, tools, notes });
  } catch (err) {
    handleAiError(res, err);
  }
});

// Identify a car part from a photo.
app.post('/api/photo-id', async (req, res) => {
  const parsed = requireUserAndPlan(req, res);
  if (parsed.error) return;
  const { userId, plan } = parsed;
  const body = req.body;

  const image = typeof body.image === 'string' ? body.image.trim() : '';
  if (!image.startsWith('data:image/') || image.indexOf(';base64,') === -1) {
    return badRequest(res, 'image must be a base64 data URL (data:image/...;base64,...).');
  }
  if (image.length > MAX_IMAGE_CHARS) {
    return badRequest(res, 'image is too large (over about 5 MB).');
  }

  // Cap check first: over-cap users never reach OpenAI.
  const counts = getCounts(userId);
  if (counts.photos >= PLANS[plan].photos) {
    return res.status(429).json({ error: 'limit_reached', remaining: 0 });
  }

  const prompt = [
    'You are looking at a photo of a car part, taken by a DIY mechanic.',
    'Identify the part.',
    '',
    'Rules:',
    '1. If you are not sure what the part is, say so honestly instead of guessing.',
    '2. Keep whatItDoes to one or two plain sentences a DIY mechanic would understand.',
    '3. List only common symptoms that really go with this part failing.',
    '',
    'Reply as JSON only, with exactly these keys:',
    '{ "part": "name of the part, or \\"could not identify\\" if unsure",',
    '  "confidence": "high", "medium", or "low",',
    '  "whatItDoes": "one or two sentences",',
    '  "commonSymptoms": ["...", "..."] }',
  ].join('\n');

  try {
    const result = await callOpenAI(
      [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: image } },
          ],
        },
      ],
      VISION_MODEL
    );
    const part = typeof result.part === 'string' && result.part.trim()
      ? result.part.trim() : 'could not identify';
    const confidence = ['high', 'medium', 'low'].includes(result.confidence)
      ? result.confidence : 'low';
    const whatItDoes = typeof result.whatItDoes === 'string' ? result.whatItDoes : '';
    const commonSymptoms = Array.isArray(result.commonSymptoms)
      ? result.commonSymptoms.map(String) : [];
    increment(userId, 'photos'); // count only successful calls
    res.json({ part, confidence, whatItDoes, commonSymptoms });
  } catch (err) {
    handleAiError(res, err);
  }
});

app.use((req, res) => res.status(404).json({ error: 'not_found', message: 'Unknown endpoint.' }));

app.listen(PORT, '0.0.0.0', () => {
  console.log('Fixseeker AI server listening on port ' + PORT);
  console.log('OpenAI key ' + (OPENAI_API_KEY ? 'is set.' : 'is NOT set.'));
});
