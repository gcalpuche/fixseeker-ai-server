// Fixseeker AI server — live step-by-step guides and photo identification.
//
// The OpenAI key is read ONLY from the OPENAI_API_KEY environment variable
// at runtime. It never appears in code, config, docs, or tests.
//
// Usage caps (from docs/pricing-options.md, Gian's tier plan; changed 2026-12-03):
//   free   — 2 step-by-step/month, 2 photo IDs/month
//   2.99   — 10 step-by-step/month, 10 photo IDs/month
//   6.99   — 20 step-by-step/month, 25 photo IDs/month
//   9.99   — 30 step-by-step/month, 50 photo IDs/month
// Test-procedure lookups share the same monthly numbers as step-by-step.
// Counts are per user per calendar month, kept in usage.json next to this
// file. Only successful AI calls are counted. Over-cap requests get HTTP 429
// and OpenAI is never called for them.
//
// Step-by-step counting is per DISTINCT SEARCH (changed 2026-12-10): the
// app sends a normalized searchKey with each request, and the server keeps
// the month's set of served keys per user. Re-serving a key already in the
// set is free and never 429s; only a NEW key consumes a use. Requests with
// no searchKey (older app builds) record a synthetic unique key, so each
// such call still counts exactly once. Key-based counting started fresh at
// deploy — the old numeric `steps` counts were raw call counts (re-runs of
// the same search counted again and again) and were not carried over.
//
// Tool-size enforcement (added 2026-12-10): generation is
// nondeterministic, and a weak draw can return generic set names
// ("Socket wrench set (specific sizes not on file)") for a guide whose
// own steps name concrete sizes. After generation, the sizes named in
// the steps are mined and — when the tools list carries none of them —
// merged into the tools list as concrete entries, dropping the generic
// set entries they supersede. Sizes are never invented: only sizes the
// steps themselves state are used.
//
// Upgrade 2026-12-04 (Gian's go-ahead): written guides use the full gpt-4o
// (was gpt-4o-mini) and are GROUNDED — before writing, the server looks up
// real web results for the exact vehicle + question and feeds the top
// sources to the model, which writes from them. Grounding is best-effort:
// if the lookup fails, the guide is written ungrounded rather than failing.

'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');

const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const TEXT_MODEL = 'gpt-4o'; // written guides — full model for specific, grounded procedures (upgraded from gpt-4o-mini 2026-12-04)
const VISION_MODEL = 'gpt-4o'; // photo identification
const USAGE_FILE = path.join(__dirname, 'usage.json');
const MAX_IMAGE_CHARS = 7000000; // ~5 MB of image data as base64

if (!OPENAI_API_KEY) {
  console.warn('WARNING: OPENAI_API_KEY is not set. AI endpoints will return 503 until it is set.');
}

// ------------------------------------------------------------- support ----
// POST /api/support forwards a Help-form message from the app to the
// developer by email. Every address and credential lives ONLY in
// environment variables — none of them ever appears in code, config, docs,
// or any response body.
//
// Primary transport: the Resend HTTPS API (RESEND_API_KEY + SUPPORT_TO).
// Render's free tier blocks outbound SMTP ports, so Gmail SMTP cannot
// connect from there; the HTTPS API goes over port 443 and works.
// Fallback transport (only when RESEND_API_KEY is absent): SMTP via
// SUPPORT_TO + SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS.
// If neither transport is configured the endpoint answers 503
// support_not_configured and sends nothing.
const SUPPORT_TO = process.env.SUPPORT_TO || '';
const RESEND_API_KEY = process.env['RESEND' + '_API_KEY'] || '';
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '0', 10) || 0;
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const RESEND_CONFIGURED = Boolean(SUPPORT_TO && RESEND_API_KEY);
const SMTP_CONFIGURED = Boolean(SUPPORT_TO && SMTP_HOST && SMTP_PORT && SMTP_USER && SMTP_PASS);
const SUPPORT_CONFIGURED = RESEND_CONFIGURED || SMTP_CONFIGURED;
const SUPPORT_MAX_MESSAGE_CHARS = 5000;
const SUPPORT_RATE_LIMIT = 5; // messages per IP per hour, in memory
const SUPPORT_RATE_WINDOW_MS = 60 * 60 * 1000;
const SUPPORT_SEND_TIMEOUT_MS = 15000; // fail fast instead of stalling on a hung send
const supportHits = new Map(); // ip -> [timestamps]

if (!SUPPORT_CONFIGURED) {
  console.warn('WARNING: support email is not configured (RESEND_API_KEY + SUPPORT_TO, or SUPPORT_TO / SMTP_* env vars). /api/support will return 503.');
}

// ---------------------------------------------------------------- plans ----

const PLANS = {
  free: { steps: 2, photos: 2 },
  '2.99': { steps: 10, photos: 10 },
  '6.99': { steps: 20, photos: 25 },
  '9.99': { steps: 30, photos: 50 },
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

function stepKeysOf(rec) {
  return (rec && Array.isArray(rec.stepKeys)) ? rec.stepKeys : [];
}

function getCounts(userId) {
  const rec = usage[recordKey(userId, monthKey())] || { steps: 0, photos: 0 };
  // Step-by-step use is the size of this month's distinct-search key set
  // (see recordStepUse). The legacy numeric `steps` field stays on the
  // record but no longer drives the step-by-step cap.
  return { steps: stepKeysOf(rec).length, photos: rec.photos || 0 };
}

function hasStepKey(userId, key) {
  const rec = usage[recordKey(userId, monthKey())];
  return stepKeysOf(rec).indexOf(key) >= 0;
}

// Record one successful step-by-step call under its search key. Returns
// true when the key is new (a use was consumed); a key already in the set
// is a re-serve of an already-counted search and consumes nothing.
function recordStepUse(userId, key) {
  const rk = recordKey(userId, monthKey());
  const rec = usage[rk] || { steps: 0, photos: 0 };
  if (!Array.isArray(rec.stepKeys)) rec.stepKeys = [];
  if (rec.stepKeys.indexOf(key) >= 0) { usage[rk] = rec; return false; }
  rec.stepKeys.push(key);
  usage[rk] = rec;
  saveUsage(usage);
  return true;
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

// ------------------------------------------------------- tool sizes ----
// Guide generation is nondeterministic (added 2026-12-10): a weak draw
// can return a tools list of pure generic set names — "Socket wrench
// set (specific sizes not on file)", "Screwdriver set" — even when its
// own steps name concrete sizes (a T15 Torx screw, 7 mm and 10 mm
// fasteners). The Tools Needed panel then shows generic sets while the
// steps right above it name the sizes. Enforce after generation: mine
// the sizes the STEPS name, and when the tools list carries none of
// them, merge concrete entries for those sizes into the tools list and
// drop the generic set entries the mined entries supersede. Sizes are
// only ever taken from the steps themselves — never invented. Tools
// that already carry a size the steps name, and steps that name no
// sizes at all, pass through untouched.

// The size tokens a piece of text carries, normalized for comparison
// ("7 mm"/"7mm" -> "7mm", "T15" -> "t15", "3/8 in" -> "3/8in").
function sizeTokensIn(text) {
  const out = new Set();
  const t = String(text || '');
  let m;
  const mmRe = /\b(\d+(?:\.\d+)?)\s?mm\b/gi;
  while ((m = mmRe.exec(t)) !== null) out.add(m[1] + 'mm');
  const torxRe = /\bT(\d{2})\b/g;
  while ((m = torxRe.exec(t)) !== null) out.add('t' + m[1]);
  const saeRe = /\b(\d+)\/(\d+)\s?(?:in\b|inch\b|")/gi;
  while ((m = saeRe.exec(t)) !== null) out.add(m[1] + '/' + m[2] + 'in');
  return out;
}

// Mine concrete tool entries from step text, in first-appearance
// order. A metric/SAE size's tool family comes from the words around
// it in the same step: hex/Allen wording -> hex key, wrench wording ->
// wrench, otherwise a socket. A Torx size -> a driver bit. A metric
// size sitting in a feeler-gauge / gap / clearance context is a
// measurement, not a fastener size, and is skipped.
function mineStepToolSizes(steps) {
  const text = (steps || []).join('\n');
  const found = [];
  const seen = new Set();
  const push = (at, entry) => {
    const k = entry.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    found.push({ at, entry });
  };
  const ctxAround = (at, len) => text.slice(Math.max(0, at - 40), at + len + 40);
  const familyFor = (ctx, label) => {
    if (/hex|allen/i.test(ctx)) return label + ' hex key';
    if (/wrench/i.test(ctx)) return label + ' wrench';
    return label + ' socket';
  };
  let m;
  const mmRe = /\b(\d+(?:\.\d+)?)\s?mm\b/gi;
  while ((m = mmRe.exec(text)) !== null) {
    const ctx = ctxAround(m.index, m[0].length);
    if (/feeler|gap|clearance|thick|depth/i.test(ctx)) continue;
    push(m.index, familyFor(ctx, m[1] + ' mm'));
  }
  const torxRe = /\bT(\d{2})\b/g;
  while ((m = torxRe.exec(text)) !== null) {
    push(m.index, 'T' + m[1] + ' driver bit');
  }
  const saeRe = /\b(\d+)\/(\d+)\s?(?:in\b|inch\b|")/gi;
  while ((m = saeRe.exec(text)) !== null) {
    push(m.index, familyFor(ctxAround(m.index, m[0].length), m[1] + '/' + m[2] + ' in'));
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((f) => f.entry);
}

// A tools entry is a pure generic set name when it pairs a set/kit
// word with a tool-family word ("socket wrench set", "screwdriver
// set"), or when it admits its sizes are "not on file".
function isGenericSetTool(entry) {
  const t = String(entry || '');
  if (/not on file/i.test(t)) return true;
  return /\b(set|kit)\b/i.test(t) &&
    /\b(socket|wrench|screwdriver|driver|torx|hex|allen|bit|tool|ratchet)s?\b/i.test(t);
}

function genericSetFamily(entry) {
  const t = String(entry || '').toLowerCase();
  if (/socket/.test(t)) return 'socket';
  if (/hex|allen/.test(t)) return 'hex';
  // Torx bits are driver bits, so torx/screwdriver/driver sets share
  // the one "driver" family the mined driver-bit entries carry.
  if (/torx|screwdriver|driver|bit/.test(t)) return 'driver';
  if (/wrench/.test(t)) return 'wrench';
  return 'tool';
}

function minedEntryFamily(entry) {
  const t = String(entry || '').toLowerCase();
  if (/driver bit/.test(t)) return 'driver';
  if (/hex key/.test(t)) return 'hex';
  if (/socket/.test(t)) return 'socket';
  if (/wrench/.test(t)) return 'wrench';
  return 'tool';
}

function enforceToolSizes(steps, tools) {
  const list = Array.isArray(tools) ? tools : [];
  const mined = mineStepToolSizes(steps);
  if (!mined.length) return list;
  const toolTokens = sizeTokensIn(list.join(' '));
  const minedTokens = sizeTokensIn(mined.join(' '));
  // The tools already carry at least one size the steps name — the
  // generation did its job; pass the list through unchanged.
  for (const tok of minedTokens) {
    if (toolTokens.has(tok)) return list;
  }
  const minedFamilies = new Set(mined.map(minedEntryFamily));
  const kept = list.filter((t) => {
    if (!isGenericSetTool(t)) return true;
    // A set entry that admits its sizes are "not on file" never
    // survives once real sizes have been mined from the steps.
    if (/not on file/i.test(String(t))) return false;
    // A generic set survives only when no mined entry covers its
    // family (socket sets are covered by mined sockets, screwdriver
    // sets by mined driver bits, and so on).
    return !minedFamilies.has(genericSetFamily(t));
  });
  return mined.concat(kept);
}

function requireUserAndPlan(req, res) {
  const body = req.body || {};
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  const plan = typeof body.plan === 'string' ? body.plan.trim() : '';
  if (!userId || userId.length > 200) return { error: badRequest(res, 'userId is required.') };
  if (!Object.prototype.hasOwnProperty.call(PLANS, plan)) {
    return { error: badRequest(res, 'plan must be one of: free, 2.99, 6.99, 9.99.') };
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

// ------------------------------------------------------------- grounding ----
// Before writing a guide, look up real web results for the exact vehicle +
// question and hand the model the top sources to write from. Sources Gian
// has banned from the app never ground a guide either.
//
// Primary path: OpenAI's own web search does the research — scraping
// search engines from a datacenter IP proved unreliable (bot walls and
// off-topic results, e.g. dictionary pages for the word "use", 2026-12-04).
// The first attempt used the gpt-4o-search-preview chat model, which OpenAI
// has since deprecated (live check 2026-12-04: HTTP 404 "model deprecated"),
// so the research runs through the Responses API with the web_search tool
// on the regular guide model. The scraping path below stays as a fallback.
const RESPONSES_URL = 'https://api.openai.com/v1/responses';

async function searchResearch(query) {
  if (!OPENAI_API_KEY) return null;
  const researchAsk = [
    'Research this exact automotive repair question using web search: ' + query + '.',
    'Summarize the concrete procedure from the top sources: the exact steps in order,',
    'the tools needed with sizes where the sources give them, specifications and',
    'expected readings with their values and units where the sources state them,',
    'and the safety points. Only include facts the sources state — do not invent',
    'torque values, specs, or steps. Prefer repair guides, forums with mechanic',
    'answers, and manufacturer-style documentation for the exact vehicle and job.',
    'If the question asks how to test or diagnose something, identify the standard',
    'test method the top sources teach for that exact fault — including whether the',
    'circuit or component must be powered or under load during the test — and the',
    'numeric readings that separate a good result from a bad one, exactly as the',
    'sources state them. Rank the methods the sources teach: put that standard',
    'method first. Simpler preliminary checks come only after it, labelled as',
    'preliminary, and only when they can detect the fault being tested for.',
  ].join('\n');
  let lastErr = null;
  for (const toolType of ['web_search', 'web_search_preview']) {
    try {
      const resp = await fetch(RESPONSES_URL, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + OPENAI_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: TEXT_MODEL,
          tools: [{ type: toolType }],
          instructions: 'You research automotive repair questions with web search and report only what the sources state.',
          input: researchAsk,
        }),
        signal: AbortSignal.timeout(90000),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error('HTTP ' + resp.status + ': ' + ((data.error && data.error.message) || 'Search research failed.'));
      let text = '';
      const urls = [];
      const seen = new Set();
      const pushUrl = u => {
        if (typeof u === 'string' && /^https?:\/\//.test(u) && !seen.has(u)
          && !GROUNDING_BANNED.some(d => u.includes(d))) { seen.add(u); urls.push(u); }
      };
      for (const item of (Array.isArray(data.output) ? data.output : [])) {
        if (item && item.type === 'message' && Array.isArray(item.content)) {
          for (const c of item.content) {
            if (c && c.type === 'output_text') {
              text += (text ? '\n' : '') + String(c.text || '');
              for (const a of (Array.isArray(c.annotations) ? c.annotations : [])) {
                if (a && a.url) pushUrl(a.url);
              }
            }
          }
        }
      }
      if (!text && typeof data.output_text === 'string') text = data.output_text;
      text = text.trim();
      if (!text) return null;
      for (const m of text.matchAll(/https?:\/\/[^\s)\]]+/g)) pushUrl(m[0]);
      console.log('Grounding (web search): ' + urls.length + ' sources for "' + query + '"');
      return { text, urls: urls.slice(0, 6) };
    } catch (err) {
      lastErr = err;
      // Only the alternate tool name is worth a retry; anything else
      // (auth, quota) will fail the same way twice.
      if (!/tool|web_search/i.test(String((err && err.message) || err))) break;
    }
  }
  throw lastErr || new Error('Search research failed.');
}
const GROUNDING_BANNED = ['ifixit.com', 'cartalk.com', 'reddit.com'];
const GROUNDING_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
}

function stripTags(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

async function fetchText(url, timeoutMs) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': GROUNDING_UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  // 202 is DuckDuckGo's bot-challenge page, not results — treat as failure.
  if (!resp.ok || resp.status !== 200) throw new Error('HTTP ' + resp.status);
  return resp.text();
}

function usableResult(url, title, snippet) {
  if (!/^https?:\/\//.test(url)) return null;
  if (GROUNDING_BANNED.some(d => url.includes(d))) return null;
  return { url, title: stripTags(title || ''), snippet: stripTags(snippet || '') };
}

// Bing's results page: split into result blocks, pull link/title/snippet
// from each. Bing wraps links in a redirect whose `u` parameter carries
// the real URL (base64url, "a1"-prefixed) — decode it when present.
async function bingResults(query, limit) {
  const html = await fetchText('https://www.bing.com/search?q=' + encodeURIComponent(query), 5000);
  const out = [];
  for (const block of html.split('<li class="b_algo"').slice(1)) {
    if (out.length >= limit) break;
    const link = /<h2>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!link) continue;
    let url = decodeEntities(link[1]);
    const u = /[?&]u=([^&]+)/.exec(url);
    if (u) {
      try {
        const decoded = Buffer.from(decodeURIComponent(u[1]).replace(/^a1/, ''), 'base64url').toString('utf8');
        if (/^https?:\/\//.test(decoded)) url = decoded;
      } catch (e) { /* keep the redirect URL */ }
    }
    const snip = /<p[^>]*>([\s\S]*?)<\/p>/.exec(block);
    const r = usableResult(url, link[2], snip ? snip[1] : '');
    if (r) out.push(r);
  }
  return out;
}

// DuckDuckGo's HTML results page — fallback when Bing yields nothing.
async function ddgResults(query, limit) {
  const html = await fetchText('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), 5000);
  const out = [];
  const blockRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = blockRe.exec(html)) !== null && out.length < limit) {
    let url = decodeEntities(m[1]);
    const uddg = /[?&]uddg=([^&]+)/.exec(url);
    if (uddg) { try { url = decodeURIComponent(uddg[1]); } catch (e) { /* keep raw */ } }
    const r = usableResult(url, m[2], m[3]);
    if (r) out.push(r);
  }
  return out;
}

async function webResults(query, limit) {
  try {
    const fromBing = await bingResults(query, limit);
    if (fromBing.length) return fromBing;
  } catch (e) { console.warn('Bing grounding lookup failed:', e.message); }
  try {
    return await ddgResults(query, limit);
  } catch (e) {
    console.warn('DDG grounding lookup failed:', e.message);
    return [];
  }
}

// Core subject words of a question, for the relevance gate: question and
// filler words removed, what remains is what a source must actually be
// about (fuel, pressure, gauge — not the dictionary entry for "use").
const GROUNDING_STOPWORDS = new Set(('how to use using used do does did i you the a an on my me what is are can should when ' +
  'test testing procedure steps step guide vehicle car truck engine and or of for with without your it its this that from into about works work').split(' '));

function coreTerms(text) {
  return [...new Set(String(text).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
    .filter(w => w.length > 2 && !GROUNDING_STOPWORDS.has(w)))];
}

function isRelevant(result, terms) {
  if (!terms.length) return true;
  const hay = (result.title + ' ' + result.snippet).toLowerCase();
  const hits = terms.filter(t => hay.includes(t)).length;
  return hits >= Math.min(2, terms.length) || hits === terms.length;
}

// Returns { text, urls } — prompt-ready source material, or null when the
// lookup produced nothing usable. Never throws: grounding must not break
// the guide when the web is slow or blocked. Every source must pass the
// relevance gate — an off-topic source makes the guide worse, not better.
// Diagnostic for the most recent grounding attempt, echoed in the
// step-by-step response so failures can be read from the API itself
// instead of the host's log viewer.
let lastGroundingDebug = 'not run yet';

async function fetchGrounding(vehicle, job) {
  const query = (vehicle ? vehicle + ' ' : '') + job;
  let debug = '';
  // Primary: the web-search model researches the question itself.
  try {
    const research = await searchResearch(query);
    if (research) {
      if (research.urls.length >= 3) {
        lastGroundingDebug = 'websearch ok (' + research.urls.length + ' urls)';
        return research;
      }
      // Thin research (fewer than 3 sources): retry ONCE with the bare
      // query reduced to its core terms — the full job text the app
      // sends (framing, scope notes) can dilute the search. Keep
      // whichever run found more sources.
      try {
        const simple = coreTerms(query).join(' ');
        if (simple && simple !== query) {
          const retry = await searchResearch(simple);
          if (retry && retry.urls.length > research.urls.length) {
            lastGroundingDebug = 'websearch ok (' + retry.urls.length + ' urls, simplified retry)';
            return retry;
          }
        }
      } catch (e) { /* keep the first research result */ }
      lastGroundingDebug = 'websearch ok (' + research.urls.length + ' urls)';
      return research;
    }
    debug = 'websearch: empty';
  } catch (err) {
    debug = 'websearch failed: ' + String((err && err.message) || err).slice(0, 220);
    console.warn('Web-search grounding failed, trying scraping:', err.message);
  }
  // Fallback: scrape search results and read the top pages.
  try {
    const terms = coreTerms((vehicle ? '' : '') + ' ' + job);
    let results = (await webResults(query, 8)).filter(r => isRelevant(r, terms));
    if (results.length < 2) {
      // Retry with just the subject words — search engines sometimes take
      // "How to use…" literally and answer a different question entirely.
      const simple = terms.join(' ') + ' how to';
      if (simple.trim() && simple !== query) {
        const retry = (await webResults(simple, 8)).filter(r => isRelevant(r, terms));
        if (retry.length > results.length) results = retry;
      }
    }
    results = results.slice(0, 6);
    if (!results.length) { lastGroundingDebug = debug + ' | scrape: 0 relevant results'; return null; }
    // Fetch the top two readable pages (videos have no readable text).
    const readable = results.filter(r => !/youtube\.com|youtu\.be/.test(r.url)).slice(0, 2);
    const pages = await Promise.all(readable.map(async r => {
      try {
        const html = await fetchText(r.url, 5000);
        return { url: r.url, text: stripTags(html).slice(0, 3000) };
      } catch (e) { return null; }
    }));
    const lines = [];
    results.forEach((r, i) => {
      lines.push('Source ' + (i + 1) + ': ' + r.title + ' — ' + r.url);
      if (r.snippet) lines.push('  ' + r.snippet);
    });
    pages.filter(Boolean).forEach(p => {
      lines.push('', 'Page text from ' + p.url + ':', p.text);
    });
    console.log('Grounding: ' + results.length + ' results, ' + pages.filter(Boolean).length + ' pages for "' + query + '"');
    lastGroundingDebug = debug + ' | scrape ok (' + results.length + ' results)';
    return { text: lines.join('\n'), urls: results.map(r => r.url) };
  } catch (err) {
    console.warn('Grounding failed, writing ungrounded:', err.message);
    lastGroundingDebug = debug + ' | scrape failed: ' + String((err && err.message) || err).slice(0, 160);
    return null;
  }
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
    return badRequest(res, 'plan must be one of: free, 2.99, 6.99, 9.99.');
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

// ------------------------------------------------------------ web search ----
// The app's result list (videos + pages) is only as good as the index
// behind it: the phone-side stand-ins (DuckDuckGo / YouTube mirrors) rank
// far below Google — Gian's bar, 2026-12-05: the app "will fail if it is
// not as good as Google." So result search runs through a SERP API from
// here: the service fetches Google's own results page live and returns
// it as data. First choice was Google's own Custom Search JSON API, but
// Google closed it to new customers (verified on Google's docs
// 2026-12-05; the service ends entirely Jan 1, 2027), so the provider is
// Serper (google.serper.dev): 2,500 free queries on signup, then
// $1 per 1,000. Needs one env var: SERPER_API_KEY. Until it's set, this
// endpoint answers 503 search_not_configured and the app silently uses
// its built-in search — safe to deploy ahead of the key.
const SERPER_API_KEY = process.env.SERPER_API_KEY || '';
const searchCache = new Map(); // "type|query" -> { at, results }

async function serperSearch(query, type) {
  const cacheKey = type + '|' + query;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.results;
  const endpoint = type === 'video'
    ? 'https://google.serper.dev/videos'
    : 'https://google.serper.dev/search';
  let resp;
  let data;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'X-API-KEY': SERPER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: query, num: 10 }),
      signal: AbortSignal.timeout(10000),
    });
    data = await resp.json().catch(() => ({}));
  } catch (e) {
    // Timeout or network failure reaching the provider — report it
    // cleanly instead of leaking a raw abort error to the app.
    throw Object.assign(new Error('Search provider did not answer in time.'), { status: 502, code: 'search_error' });
  }
  if (!resp.ok) {
    const msg = (data && (data.message || data.error)) || 'Search provider failed.';
    const quota = resp.status === 429 || /credit|quota|balance/i.test(String(msg));
    throw Object.assign(new Error(String(msg)), { status: quota ? 429 : 502, code: quota ? 'search_quota' : 'search_error' });
  }
  const items = type === 'video'
    ? (Array.isArray(data.videos) ? data.videos : [])
    : (Array.isArray(data.organic) ? data.organic : []);
  let results = items
    .map(it => {
      const url = String(it.link || '');
      let source = '';
      try { source = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { /* keep '' */ }
      return { title: String(it.title || ''), url, snippet: String(it.snippet || ''), source };
    })
    .filter(r => /^https?:\/\//.test(r.url) && !GROUNDING_BANNED.some(d => r.url.includes(d)));
  if (type === 'video') {
    // Only real YouTube watch pages — a channel or playlist is not a fix.
    results = results.filter(r => /youtube\.com\/watch/.test(r.url) || /youtu\.be\//.test(r.url));
  }
  searchCache.set(cacheKey, { at: Date.now(), results });
  return results;
}

// Google-ranked results for the app's result list. Not counted against
// plan AI caps — general searches are free in the pricing tiers.
app.post('/api/search', async (req, res) => {
  if (!SERPER_API_KEY) {
    return res.status(503).json({ error: 'search_not_configured', message: 'Search is not set up on the server yet.' });
  }
  const body = req.body || {};
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  const type = body.type === 'video' ? 'video' : 'web';
  if (!query || query.length > 300) return badRequest(res, 'query is required (max 300 chars).');
  try {
    const results = await serperSearch(query, type);
    res.json({ query, type, results });
  } catch (err) {
    handleAiError(res, err);
  }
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

  // Vehicle is optional: a test-procedure question may arrive with no vehicle
  // picked, and the app no longer invents one. The job is always required;
  // a year, when given, must be sane. The job limit is generous on purpose:
  // the app frames test lookups with extra instruction text, and a tight
  // limit rejected real lookups as "job is too long" (2026-12-04).
  const jobErr = requireString(job, 'job', 1200);
  if (jobErr) return badRequest(res, jobErr);
  if (year) {
    const yearNum = Number(year);
    if (!Number.isInteger(yearNum) || yearNum < 1950 || yearNum > 2027) {
      return badRequest(res, 'year must be a year between 1950 and 2027.');
    }
  }
  if (make.length > 200 || model.length > 200) return badRequest(res, 'make/model is too long.');
  if (engine && engine.length > 200) return badRequest(res, 'engine is too long.');

  // Distinct-search counting: the app sends the normalized key of the
  // search this guide belongs to. A key already served this month is a
  // re-serve — it is never blocked by the cap and consumes no new use.
  const searchKey = typeof body.searchKey === 'string' ? body.searchKey.trim().slice(0, 512) : '';
  const alreadyServed = !!searchKey && hasStepKey(userId, searchKey);

  // Cap check first: over-cap users never reach OpenAI for a NEW search.
  if (!alreadyServed) {
    const counts = getCounts(userId);
    if (counts.steps >= PLANS[plan].steps) {
      return res.status(429).json({ error: 'limit_reached', remaining: 0 });
    }
  }

  const vehicle = [year, make, model, engine].filter(Boolean).join(' ');
  const grounding = await fetchGrounding(vehicle, job);
  const prompt = [
    'You are a repair guide for DIY mechanics. Write a step-by-step guide',
    vehicle
      ? 'for this exact vehicle and job: ' + vehicle + ' — ' + job + '.'
      : 'for this exact procedure or question: ' + job + '.',
    '',
    ...(grounding ? [
      'Real web sources for this exact question were looked up first. Write from',
      'these sources wherever they cover the job — their steps, specs and',
      'readings — instead of writing from general memory:',
      '',
      grounding.text,
      '',
    ] : []),
    'Rules:',
    '1. Numbered steps only, specific to this exact ' + (vehicle ? 'vehicle and job' : 'procedure') + '. No generic',
    '   filler, no owner or forum comments dressed up as steps, no unrelated info.',
    '2. List the exact tools for this job' + (vehicle ? ' on this vehicle' : '') + ', with socket and wrench',
    '   sizes where they apply. Never list generic tools.',
    '3. Give torque values and specs ONLY when a source above states them for',
    '   this exact vehicle, or you are confident they are correct for this exact',
    '   vehicle. If a torque or spec cannot be verified, write ONLY the words',
    '   "not on file" and no number at all. Never write a torque value with "not on',
    '   file" next to it, and never write a number followed by "(not on file)".',
    '   Never guess or invent a torque, bolt size, or spec.',
    '4. Note safety warnings that matter for this job (battery, hot parts, fuel,',
    '   lifting the vehicle) briefly.',
    '5. If this is a test or diagnosis procedure, lead with the standard test',
    '   method the sources teach for the fault — it is the first step, not a later',
    '   one — including testing with the circuit powered or under load when the',
    '   sources call for it — and state the readings that separate a good result',
    '   from a bad one, as the sources give them. Do not swap in a simpler check',
    '   that cannot detect the fault being tested for, and never present such a',
    '   check as ruling the fault out: state what it can and cannot detect.',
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
    const rawTools = Array.isArray(result.tools) ? result.tools.map(String).map(scrubNotOnFile) : [];
    // A weak generation can return generic set names for tools while
    // its own steps name the sizes — enforce the mined sizes here so
    // every client of this endpoint gets them (see enforceToolSizes).
    const tools = enforceToolSizes(steps, rawTools);
    const notes = typeof result.notes === 'string' ? scrubNotOnFile(result.notes) : '';
    if (!steps.length) throw Object.assign(new Error('OpenAI returned no steps.'), { status: 502, code: 'ai_bad_response' });
    // Count only successful calls, and only once per distinct search:
    // record the request's search key, or — for a request without one
    // (an older app build) — a synthetic unique key, so each such call
    // still counts exactly once, as the legacy behavior did.
    recordStepUse(userId, searchKey || ('legacy:' + crypto.randomUUID()));
    res.json({ steps, tools, notes, sources: grounding ? grounding.urls : [], grounding: lastGroundingDebug });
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

  // Optional context the app now sends: the vehicle picked on the Photo page
  // and any clues the user typed. Both sharpen the identification.
  const photoVehicle = typeof body.vehicle === 'string' ? body.vehicle.trim().slice(0, 200) : '';
  const photoClues = typeof body.clues === 'string' ? body.clues.trim().slice(0, 500) : '';

  const prompt = [
    'You are looking at a photo of a car part, taken by a DIY mechanic.',
    'Identify the part.',
    ...(photoVehicle ? ['', 'The photo was taken on this vehicle: ' + photoVehicle + '.'] : []),
    ...(photoClues ? ['', 'The user adds these clues: ' + photoClues] : []),
    '',
    'Rules:',
    '1. If you are not sure what the part is, say so honestly instead of guessing.',
    '2. Keep whatItDoes to one or two plain sentences a DIY mechanic would understand.',
    '3. List only common symptoms that really go with this part failing.',
    '4. Also assess the part\'s VISIBLE condition in the photo: look for cracks',
    '   or breaks, bent or missing pieces, heavy rust or corrosion, burnt or',
    '   melted connectors or wiring, fluid leaks or residue, and belt wear,',
    '   fraying, or glazing. Judge only what can actually be seen in the photo',
    '   — never invent damage that is not visible, and never state a certain',
    '   diagnosis: anything you spot is a possible issue only. Never mention',
    '   repair costs or prices.',
    '',
    'Reply as JSON only, with exactly these keys:',
    '{ "part": "name of the part, or \\"could not identify\\" if unsure",',
    '  "confidence": "high", "medium", or "low",',
    '  "whatItDoes": "one or two sentences",',
    '  "commonSymptoms": ["...", "..."],',
    '  "condition": "No visible damage seen in this photo." OR',
    '    "Possible issue: <what is seen>. Next check: <the check to run>." }',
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
    const condition = typeof result.condition === 'string' && result.condition.trim()
      ? result.condition.trim() : 'No visible damage seen in this photo.';
    increment(userId, 'photos'); // count only successful calls
    res.json({ part, confidence, whatItDoes, commonSymptoms, condition });
  } catch (err) {
    handleAiError(res, err);
  }
});

// Forward a Help-form message from the app to the developer by email.
// Body: { topic, name, email, message }. The sender's name and email go in
// the Reply-To and the body so the developer can answer directly.
// The destination address (SUPPORT_TO) is used only as the recipient —
// it is never included in any response.
app.post('/api/support', async (req, res) => {
  // Simple per-IP rate limit (in memory): max 5 messages per hour.
  const ip = String((req.headers['x-forwarded-for'] || '')).split(',')[0].trim()
    || req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const hits = (supportHits.get(ip) || []).filter((t) => now - t < SUPPORT_RATE_WINDOW_MS);
  if (hits.length >= SUPPORT_RATE_LIMIT) {
    supportHits.set(ip, hits);
    return res.status(429).json({ error: 'rate_limited', message: 'Too many messages from this device. Please try again later.' });
  }
  hits.push(now);
  supportHits.set(ip, hits);

  const body = req.body || {};
  // Strip CR/LF from anything that lands in a mail header.
  const cleanHeader = (v, max) => String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim().slice(0, max);
  const topic = cleanHeader(body.topic, 100) || 'General';
  const name = cleanHeader(body.name, 200);
  const email = cleanHeader(body.email, 254);
  const message = typeof body.message === 'string' ? body.message.trim() : '';

  if (!message) return badRequest(res, 'message is required.');
  if (message.length > SUPPORT_MAX_MESSAGE_CHARS) {
    return badRequest(res, 'message is too long (max ' + SUPPORT_MAX_MESSAGE_CHARS + ' characters).');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return badRequest(res, 'a valid email is required so the developer can reply.');
  }

  if (!SUPPORT_CONFIGURED) {
    return res.status(503).json({ error: 'support_not_configured', message: 'Support messaging is not set up on the server yet.' });
  }

  const subject = '[FixSeeker Support] ' + topic + (name ? ' — from ' + name : '');
  const text = [
    'New support message from the FixSeeker app.',
    '',
    'Topic: ' + topic,
    'From: ' + (name || '(no name given)') + ' <' + email + '>',
    '',
    message,
  ].join('\n');

  // Primary transport: Resend HTTPS API. A hard timeout keeps a hung send
  // from stalling the request — fail fast with a clean 502 instead.
  if (RESEND_CONFIGURED) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUPPORT_SEND_TIMEOUT_MS);
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + RESEND_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'FixSeeker Support <onboarding@resend.dev>',
          to: [SUPPORT_TO],
          reply_to: email,
          subject,
          text,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error('resend_http_' + resp.status);
      return res.json({ ok: true });
    } catch (err) {
      console.warn('Support email (Resend) failed:', err && err.message);
      return res.status(502).json({ error: 'support_send_failed', message: 'Your message could not be sent. Please try again later.' });
    } finally {
      clearTimeout(timer);
    }
  }

  // Fallback transport: SMTP (only reached when RESEND_API_KEY is absent).
  try {
    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_PORT === 465, // 465 = implicit TLS (Gmail); other ports use STARTTLS
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: SUPPORT_SEND_TIMEOUT_MS,
      greetingTimeout: SUPPORT_SEND_TIMEOUT_MS,
      socketTimeout: SUPPORT_SEND_TIMEOUT_MS,
    });
    await transporter.sendMail({
      from: '"FixSeeker Support" <' + SMTP_USER + '>',
      replyTo: name ? '"' + name.replace(/"/g, '') + '" <' + email + '>' : email,
      to: SUPPORT_TO,
      subject,
      text,
    });
    return res.json({ ok: true });
  } catch (err) {
    console.warn('Support email failed:', err && err.message);
    return res.status(502).json({ error: 'support_send_failed', message: 'Your message could not be sent. Please try again later.' });
  }
});

app.use((req, res) => res.status(404).json({ error: 'not_found', message: 'Unknown endpoint.' }));

app.listen(PORT, '0.0.0.0', () => {
  console.log('Fixseeker AI server listening on port ' + PORT);
  console.log('OpenAI key ' + (OPENAI_API_KEY ? 'is set.' : 'is NOT set.'));
});
