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
// Guide quality gate (added 2026-12-10): tool-size enforcement cannot
// help when the weak draw is generic all the way down — steps that name
// no sizes at all (a generic splash-guard method) even though the
// grounding research for the same job named the real fasteners. After
// generation, the fastener sizes in the research are compared with the
// sizes the guide's steps actually use; when the research named sizes
// and the steps use NONE of them, the guide is regenerated ONCE with
// an instruction to write the procedure using those fasteners and the
// research's method for this model year. The regenerated guide is
// used when it arrives; otherwise the original is served. The whole
// gate runs inside the one request, so counting is unaffected: still
// exactly one use per distinct search.
//
// Symptom gate (added 2026-12-10): FixSeeker is for DIY mechanics, but a
// symptom job ("car stalls after start up") can draw a dealer TSB
// procedure — ISTA/D scans, module part numbers, a DME software update
// to an integration level — that an owner cannot use, while the same
// question answered for a home mechanic is a diagnosis: likely causes
// ranked, hands-on checks, concrete specs. Jobs are classified
// server-side from the job text (classifyJobKind): symptom markers
// (stalls, dies, won't start, rough idle, misfire, noise words, leaking,
// shaking, overheating, warning light, ...) make a job a SYMPTOM job,
// while an explicit component test ("how to test ...") or a repair
// verb with its object ("replace ...") stays a PROCEDURE job. Symptom
// jobs get a DIY-diagnosis
// block in the writer prompt, and after generation a symptom gate
// regenerates the guide ONCE when it contains dealer-only markers
// (ISTA, integration level, module software update, immobilizer/CAS)
// or leads with a module/part replacement before any basic check.
// Same pattern as the size gate: one regeneration inside the same
// request, the regenerated guide is served when it arrives, counting
// is unaffected — still exactly one use per distinct search. The
// grounding debug string gains a "| diyregen" note when it fired.
//
// Research layer rebuilt (2026-12-10): every gate above compares the
// guide against its research, so the gates are only as good as the
// research — and the Responses-API web_search research proved to be
// the weak link: few and wildly variable sources (2–6 URLs, sometimes
// the right DIY pages, sometimes dealer TSBs, sometimes almost
// nothing). Guide research now runs through Serper first — the same
// Google-results provider /api/search uses — with the bare query a
// person would type ("<year> <make> <model> <job>", no engine/trim),
// fetching the top results' page text with the existing scraping
// machinery. The web_search research stays as the fallback when
// Serper returns nothing usable or errors, and the grounding top-up
// (a second, simpler query when the first comes back thin) applies on
// whichever path produced the research. The grounding debug string
// names the path: "serper ok (n urls)" vs "websearch ok (n urls)".
// A deflection gate joins the other gates: a guide whose first steps
// send the reader to a dealership, a service manual, or a subscription
// service — or whose tools are all "not on file" while the research
// holds concrete specifics — is regenerated once as the hands-on
// procedure itself ("| deflregen"). The symptom gate's dealer markers
// also grew TSB artifacts: a numbered "repair instruction" reference,
// and an early directive to replace a control module tied to a part
// number (the EKPS draw that slipped through carried both).
//
// Fastener-size top-up (added 2026-12-10): one gap survived the
// research rebuild — a draw whose research names no fastener sizes at
// all. The Escalade fog-light job grounded "serper ok (5 urls)" with
// a real hands-on procedure, yet its tools still read "Socket wrench
// (specific sizes not on file)": none of the fetched pages listed the
// T15 / 7 mm / 10 mm fasteners an earlier draw had found, the size
// gate had no research sizes to compare against, and enforceToolSizes
// had no step sizes to mine. After the research is assembled —
// whichever path produced it — if it contains no fastener-size
// tokens, ONE extra Serper query aimed at the sizes ("<bare query>
// bolt size socket size") is run and any size-bearing material is
// merged into the research the writer, the size gate, and
// enforceToolSizes see. At most one top-up per guide (at most 3
// Serper calls per guide in total); a failed or fruitless top-up
// changes nothing. The grounding debug string gains a "| sizetopup"
// note when it merged. Counting is unaffected, as with every gate:
// still exactly one use per distinct search.
//
// Video order mirrors Google's page (added 2026-12-10): the app's
// video list came solely from Serper's /videos endpoint, whose
// ranking is YouTube-style (accumulated views) — for "2025 Cadillac
// Escalade fog light replacement" it led with a 2015–2020 video,
// while google.com's results page puts the exact-year 2025 video
// first in its video block, and the user compares against google.com.
// Serper's /search response carries that block as a `videos` array
// in page order, so the video path now takes the block first, in
// that order, and fills the remaining slots (10 total, as before)
// from /videos in its order, skipping URLs already present. No block
// — or a failed block call — falls back to /videos alone, exactly as
// before; if /videos itself fails while a block exists, the block is
// served rather than an error. The merged list is what the 10-minute
// cache stores. Video results also keep the info Google shows:
// channel, duration, publish date, and thumbnail pass through when
// the provider supplies them (`datePublished` or `date`; `imageUrl`,
// `image`, or `thumbnail`) — the app does not display them yet, but
// the API no longer discards them. Web results and the guide
// research path are unchanged.
//
// Upgrade 2026-12-04 (Gian's go-ahead): written guides use the full gpt-4o
// (was gpt-4o-mini) and are GROUNDED — before writing, the server looks up
// real web results for the exact vehicle + question and feeds the top
// sources to the model, which writes from them. Grounding is best-effort:
// if the lookup fails, the guide is written ungrounded rather than failing.
//
// Code descriptions (added 2026-12-18): POST /api/code-description gives
// the Code Lookup page a written description under a code's standard
// definition — meaning, common causes, quick checks. Gian's call: no
// purchased code data; the text comes "the Google way," through this
// server's existing Serper + OpenAI path. Serper is queried with the
// bare words a person types, gpt-4o writes strictly from the returned
// titles and snippets, costs/prices never appear, and finished answers
// are cached in memory keyed by code+vehicle so repeat lookups burn no
// further credits. Not counted against plan caps.
//
// Torque specs (added 2026-12-23): POST /api/torque-specs gives the
// results page a Torque Specs tab — the torque values for the job the
// user just searched, found the same Google way while MOTOR's licensed
// data stays out of reach (Gian's design). gpt-4o extracts ONLY the
// values the returned titles and snippets actually state, each one
// attributed to the numbered research result it came from so the app
// can show the source; nothing is invented, and an empty list — never
// a fabricated spec — is the answer when the research states none.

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

// ----------------------------------------------------- quality gate ----
// The other weak-draw failure mode: the guide is generic all the way
// down — its steps name no fastener sizes at all — even though the
// grounding research for the same job named the real ones. When the
// research named fastener sizes and the generated steps use NONE of
// them, the caller regenerates the guide once with those sizes called
// out (see the step-by-step handler). Sizes are compared with the same
// normalized tokens sizeTokensIn produces ("7mm", "t15", "1/4in").

// A normalized size token in the form a mechanic would write it.
function readableSizeToken(tok) {
  if (tok.charAt(0) === 't') return 'T' + tok.slice(1);
  if (tok.endsWith('mm')) return tok.slice(0, -2) + ' mm';
  if (tok.endsWith('in')) return tok.slice(0, -2) + ' inch';
  return tok;
}

// The research's fastener-size tokens, when the gate applies: the
// research named at least one size and the guide's steps use none of
// them. Returns null when the gate does not apply (no research, the
// research named no sizes, or the steps already use one of them).
function missingResearchSizes(grounding, steps) {
  if (!grounding || !grounding.text) return null;
  const researchTokens = sizeTokensIn(grounding.text);
  if (!researchTokens.size) return null;
  const stepTokens = sizeTokensIn((steps || []).join(' '));
  for (const tok of researchTokens) {
    if (stepTokens.has(tok)) return null;
  }
  return [...researchTokens];
}

// -------------------------------------------------- deflection gate ----
// The third weak-draw failure mode (2026-12-10): the guide gives up
// and sends the reader elsewhere — step 1 "Contact a Cadillac
// dealership's service department to obtain the official service
// manual", step 2 "subscribe to ACDelco TechConnect or AllData", tools
// ["Not on file"], a dozen steps of "follow the service manual". A
// deflection in the FIRST TWO steps is the tell: a real guide may
// mention a manual in passing, but it never leads with sending the
// reader away. The gate also fires when the tools list carries no
// concrete entry at all (empty, or only "not on file" admissions)
// while the research holds concrete specifics — sizes, pressures,
// voltages, resistances — the guide could have used AND the steps
// ignored those specifics too. A hands-on guide whose steps use the
// research's sizes but whose tools list lagged is NOT a deflection:
// enforceToolSizes repairs that list deterministically, with no
// regeneration (the earlier rounds' contract).
const DEFLECTION_MARKERS = [
  /\bdealership\b/i,
  /service manual/i,
  /\balldata\b/i,
  /\btechconnect\b/i,
  /consult a professional/i,
  /\bsubscri(be|ption|bing)\b/i,
];

// Concrete specifics in research text: fastener sizes, or a number
// carrying a physical unit a DIY guide would quote.
function researchHasSpecifics(text) {
  if (!text) return false;
  if (sizeTokensIn(text).size) return true;
  return /\b\d+(?:\.\d+)?\s?(psi|volts?|ohms?|nm|n·m|lb-ft|ft-lb|in-lb|°[cf]\b|mmhg|kpa)\b/i.test(text);
}

// Why a guide of ANY kind must be regenerated for deflecting, or null.
function deflectionProblem(guide, grounding) {
  if (!guide) return null;
  const firstTwo = (guide.steps || []).slice(0, 2).join('\n');
  for (const re of DEFLECTION_MARKERS) {
    if (re.test(firstTwo)) return 'leads with a deflection (' + re.source + ')';
  }
  const tools = Array.isArray(guide.tools) ? guide.tools : [];
  const anyConcreteTool = tools.some((t) => !/not on file/i.test(String(t)));
  if (!anyConcreteTool && grounding && researchHasSpecifics(grounding.text)
      && !researchHasSpecifics((guide.steps || []).join(' '))) {
    return 'tools list has no concrete entry while the research provides specifics';
  }
  return null;
}

// ----------------------------------------------------- symptom gate ----
// A symptom job ("car stalls after start up") needs a DIY diagnosis,
// not a dealer TSB procedure. The classifier is deliberately simple
// (see classifyJobKind): an explicit component test ("how to test
// ...") is a procedure; a strong drivability symptom is a symptom; a
// repair verb with its object is a procedure; any other symptom
// marker is a symptom; everything else is a procedure.
const SYMPTOM_MARKERS = [
  /\bstall(s|ed|ing)?\b/i, /\bdie(s|d)?\b/i, /\bdying\b/i, /\bcuts? out\b/i,
  /\bshuts? off\b/i, /\bturns? off\b/i, /\bwon'?t (start|run|idle|crank)\b/i,
  /\bwill not start\b/i, /\bno[-\s]?start\b/i, /\bnot starting\b/i,
  /\bno crank\b/i, /\bhard (to )?start/i, /\blong crank\b/i,
  /\brough (idle|running)\b/i, /\bruns rough\b/i, /\bsurging\b/i,
  /\bhesitat\w*\b/i, /\bmisfir\w*\b/i, /\bshak\w*\b/i, /\bvibrat\w*\b/i,
  /\bjerking\b/i, /\bbogging\b/i, /\blosing power\b/i, /\bno power\b/i,
  /\bnoise\b/i, /\bsqueal\w*\b/i, /\bgrind\w*\b/i, /\bclicking\b/i,
  /\bknock\w*\b/i, /\bticking\b/i, /\bwhin\w*\b/i, /\brattl\w*\b/i,
  /\bhumming\b/i, /\bsqueak\w*\b/i, /\bleak\w*\b/i, /\boverheat\w*\b/i,
  /\brunning hot\b/i, /\bwarning light\b/i, /\bcheck engine\b/i,
  /\blight (is |stays )?on\b/i, /\bsmok\w*\b/i, /\bburning smell\b/i,
];

// Drivability symptoms strong enough to outrank a repair verb: a job
// naming one of these is a diagnosis even if it also says "replace".
const STRONG_SYMPTOM_MARKERS = [
  /\bstall(s|ed|ing)?\b/i, /\bdie(s|d)?\b/i, /\bdying\b/i, /\bcuts? out\b/i,
  /\bshuts? off\b/i, /\bwon'?t (start|run|idle|crank)\b/i,
  /\bwill not start\b/i, /\bno[-\s]?start\b/i, /\bnot starting\b/i,
  /\brough (idle|running)\b/i, /\bruns rough\b/i, /\bhesitat\w*\b/i,
  /\bmisfir\w*\b/i, /\boverheat\w*\b/i,
];

function classifyJobKind(job) {
  const text = String(job || '');
  // An explicit component test is a procedure even when its framing
  // mentions a symptom ("how to test the MAF for a stall").
  if (/\bhow to test\b/i.test(text)) return 'procedure';
  if (STRONG_SYMPTOM_MARKERS.some((re) => re.test(text))) return 'symptom';
  // A repair verb with its object ("replace leaking valve cover
  // gasket") is a procedure even though a symptom word appears.
  if (/\b(replace|install|remove|change|swap|rebuild|adjust|bleed|flush)\b/i.test(text)) return 'procedure';
  if (SYMPTOM_MARKERS.some((re) => re.test(text))) return 'symptom';
  return 'procedure';
}

// Content a DIY guide must never be built on: dealer diagnostic
// software and procedures only a dealer can run.
const DEALER_ONLY_MARKERS = [
  /\bISTA\b/i,
  /integration level/i,
  /\bsoftware update\b/i,
  /module programming/i,
  /program(ming)? (a |the )?(module|dme|ecu|control unit)\b/i,
  /\bimmobilizer\b/i,
  /\bCAS\b/,
  /dealer(-|\s)?only/i,
  /\bdealership\b/i,
  // A numbered factory repair-instruction reference ("repair
  // instruction 16 14 500") is a TSB artifact — a DIY diagnosis never
  // sends the reader to one. Added after the EKPS draw slipped past
  // every marker above (2026-12-10).
  /repair instructions?\s*(no\.?\s*)?\d/i,
];

const BASIC_CHECK_WORDS =
  /\b(inspect|check|test|scan|unplug|disconnect|look|listen|measure|clean|examine|verify|wiggle|observe|watch)\b/i;

// True when one of the first two steps swaps a module or part and no
// hands-on check comes before the swap (in an earlier step, or earlier
// in the same step — "inspect the connector, then replace ..." is a
// check-first guide and passes).
function leadsWithReplacement(steps) {
  const first = (steps || []).slice(0, 2);
  for (let i = 0; i < first.length; i++) {
    const m = /\b(replace|install a new|swap in|fit a new)\b/i.exec(first[i]);
    if (!m) continue;
    const before = first.slice(0, i).join(' ') + ' ' + first[i].slice(0, m.index);
    return !BASIC_CHECK_WORDS.test(before);
  }
  return false;
}

// True when one of the first three steps directs replacing a control
// module or control unit that the same step ties to a part number —
// the TSB pattern ("if the part number is 16 14 7 447 895, replace
// both the fuse and the EKPS control module"). A basic check earlier
// in the guide does not excuse it: the swap is still being prescribed
// off a part number before any diagnosis has run.
function leadsWithModulePartSwap(steps) {
  const first = (steps || []).slice(0, 3);
  for (const s of first) {
    if (!/\b(replace|install|swap)\b/i.test(s)) continue;
    if (!/\b(control module|control unit|module|ecu|dme|ekps)\b/i.test(s)) continue;
    if (/(\bp\/?n\b|part (number|no\.?\b)|#\s?\d|\b\d{2}\s\d{2}\s\d{3,}\b|\b\d{7,}\b)/i.test(s)) return true;
  }
  return false;
}

// Why a symptom job's guide must be regenerated, or null when it is a
// usable DIY diagnosis: it contains dealer-only content, or it leads
// with a module/part replacement before any basic check.
function symptomGuideProblem(jobKind, guide) {
  if (jobKind !== 'symptom' || !guide) return null;
  const text = [...(guide.steps || []), ...(guide.tools || []), guide.notes || ''].join('\n');
  for (const re of DEALER_ONLY_MARKERS) {
    if (re.test(text)) return 'dealer-only content (' + re.source + ')';
  }
  if (leadsWithModulePartSwap(guide.steps)) return 'prescribes a control-module swap off a part number';
  if (leadsWithReplacement(guide.steps)) return 'leads with a part swap before any basic check';
  return null;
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
// Primary path (2026-12-10): Serper — Google's own results, the same
// provider /api/search uses — queried with the bare question a person
// would type, with the top results' page text fetched and handed to
// the writer. The web-search model research below (Responses API with
// the web_search tool) was the primary until live probing showed its
// sources are few and wildly variable; it is now the fallback when
// Serper returns nothing usable or errors, and the search-engine
// scraping path stays as the last resort. Whichever path produced the
// research, a thin result (fewer than 3 sources) earns one top-up
// retry with a simpler query before anything is accepted.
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

// One Serper research pass for a guide query: Google's top organic
// results with their page text, in the same prompt-ready shape the
// other research paths return. Returns null when the pass produced
// nothing usable (no results, or no snippet or page text at all).
async function serperResearch(query) {
  const results = await serperSearch(query, 'web');
  const top = results.slice(0, 5);
  if (!top.length) return null;
  // Fetch the top readable pages (videos have no readable text) with
  // the same scraping machinery the fallback path uses.
  const readable = top.filter(r => !/youtube\.com|youtu\.be/.test(r.url)).slice(0, 3);
  const pages = await Promise.all(readable.map(async r => {
    try {
      const html = await fetchText(r.url, 6000);
      return { url: r.url, text: stripTags(html).slice(0, 3000) };
    } catch (e) { return null; }
  }));
  const goodPages = pages.filter(Boolean);
  const contentChars = top.reduce((n, r) => n + (r.snippet || '').length, 0)
    + goodPages.reduce((n, p) => n + p.text.length, 0);
  if (!contentChars) return null;
  const lines = [];
  top.forEach((r, i) => {
    lines.push('Source ' + (i + 1) + ': ' + r.title + ' — ' + r.url);
    if (r.snippet) lines.push('  ' + r.snippet);
  });
  goodPages.forEach(p => {
    lines.push('', 'Page text from ' + p.url + ':', p.text);
  });
  console.log('Grounding (serper): ' + top.length + ' results, ' + goodPages.length + ' pages for "' + query + '"');
  return { text: lines.join('\n'), urls: top.map(r => r.url) };
}

// Serper research for one guide, with the top-up rule: at most two
// Serper calls per guide, and a thin first pass (fewer than 3
// sources) earns a second pass with the alternate query — for a
// symptom job the diagnosis framing leads and the bare query backs it
// up; for a procedure job the bare query leads and its core terms
// back it up. Keeps whichever pass found more sources.
async function serperGuideGrounding(bareQuery, jobKind) {
  const attempts = [];
  if (jobKind === 'symptom') attempts.push(bareQuery + ' causes diagnose');
  attempts.push(bareQuery);
  if (jobKind !== 'symptom') {
    const simple = coreTerms(bareQuery).join(' ');
    if (simple && simple !== bareQuery) attempts.push(simple);
  }
  let best = null;
  for (const q of attempts.slice(0, 2)) {
    let r = null;
    try { r = await serperResearch(q); }
    catch (e) { console.warn('Serper guide research failed for "' + q + '":', e.message); }
    if (r && (!best || r.urls.length > best.urls.length)) best = r;
    if (best && best.urls.length >= 3) break;
  }
  return best;
}

async function fetchGroundingPaths(vehicle, job, opts) {
  const options = opts || {};
  const query = (vehicle ? vehicle + ' ' : '') + job;
  const bareQuery = (((options.bareVehicle || vehicle || '') + ' ' + job)).trim();
  let debug = '';
  // Primary: Serper (Google results + page text) on the bare query —
  // the same words a person types, no engine/trim. Any Serper failure
  // or empty result falls through to the web-search research below;
  // it never fails the guide.
  if (SERPER_API_KEY) {
    try {
      const serper = await serperGuideGrounding(bareQuery, options.jobKind || 'procedure');
      if (serper) {
        lastGroundingDebug = 'serper ok (' + serper.urls.length + ' urls)';
        return serper;
      }
      debug = 'serper: empty';
    } catch (err) {
      debug = 'serper failed: ' + String((err && err.message) || err).slice(0, 160);
      console.warn('Serper grounding failed, trying web-search research:', err.message);
    }
  }
  // Fallback: the web-search model researches the question itself.
  try {
    const research = await searchResearch(query);
    if (research) {
      const prefix = debug ? debug + ' | ' : '';
      if (research.urls.length >= 3) {
        lastGroundingDebug = prefix + 'websearch ok (' + research.urls.length + ' urls)';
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
            lastGroundingDebug = prefix + 'websearch ok (' + retry.urls.length + ' urls, simplified retry)';
            return retry;
          }
        }
      } catch (e) { /* keep the first research result */ }
      lastGroundingDebug = prefix + 'websearch ok (' + research.urls.length + ' urls)';
      return research;
    }
    debug = (debug ? debug + ' | ' : '') + 'websearch: empty';
  } catch (err) {
    debug = (debug ? debug + ' | ' : '') + 'websearch failed: ' + String((err && err.message) || err).slice(0, 220);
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

// ------------------------------------------------- fastener-size top-up ----
// The gap every gate above leaves open (found live 2026-12-10): the
// research itself names NO fastener sizes. The Escalade fog-light job
// grounded "serper ok (5 urls)" and produced a real procedure, but its
// tools still read "Socket wrench (specific sizes not on file)" —
// none of the pages the research fetched listed the T15 / 7 mm /
// 10 mm fasteners another draw of the same job had found. The size
// gate cannot fire (there are no research sizes to compare against)
// and enforceToolSizes can only mine sizes the steps name, so nothing
// downstream can recover sizes the research never contained. When the
// assembled research — whichever path produced it — carries no
// fastener-size tokens at all, run ONE more Serper query aimed at the
// sizes ("<bare query> bolt size socket size"), read its top pages
// with the same scraping machinery, and merge any size-bearing
// material into the research before the writer (and therefore the
// size gate and enforceToolSizes) sees it. Hard caps: at most one
// top-up per guide, so a guide costs at most 3 Serper calls in total
// (the research passes above plus this one). A failed or fruitless
// top-up changes nothing — the guide proceeds exactly as before. The
// grounding debug string gains a "| sizetopup" note when it merged.
async function sizeTopUp(grounding, bareQuery) {
  if (!grounding || !grounding.text) return grounding;
  if (!SERPER_API_KEY || !bareQuery) return grounding;
  if (sizeTokensIn(grounding.text).size) return grounding;
  let extra = null;
  try {
    extra = await serperResearch(bareQuery + ' bolt size socket size');
  } catch (e) {
    console.warn('Fastener-size top-up failed, keeping the research as-is:', e.message);
    return grounding;
  }
  if (!extra || !sizeTokensIn(extra.text).size) return grounding;
  const urls = (grounding.urls || []).slice();
  for (const u of extra.urls) if (!urls.includes(u)) urls.push(u);
  lastGroundingDebug += ' | sizetopup';
  console.log('Grounding (size top-up): merged fastener sizes for "' + bareQuery + '"');
  return {
    text: grounding.text + '\n\nAdditional research aimed at this job\'s fastener sizes:\n' + extra.text,
    urls: urls.slice(0, 6),
  };
}

// Guide research: whichever path produced the material, the
// fastener-size top-up gets its one chance to fill a size-less
// research before the writer sees it.
async function fetchGrounding(vehicle, job, opts) {
  const grounding = await fetchGroundingPaths(vehicle, job, opts);
  if (!grounding) return null;
  const options = opts || {};
  const bareQuery = (((options.bareVehicle || vehicle || '') + ' ' + job)).trim();
  return sizeTopUp(grounding, bareQuery);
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

// One Serper call, returning the parsed response. Throws the shaped
// errors /api/search has always surfaced: 502 search_error when the
// provider does not answer in time, 429 search_quota when it reports
// quota trouble, otherwise 502 search_error with its message.
async function serperFetch(endpoint, query) {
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
  return data;
}

function mapSerperResult(it) {
  const url = String(it.link || '');
  let source = '';
  try { source = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { /* keep '' */ }
  return { title: String(it.title || ''), url, snippet: String(it.snippet || ''), source };
}

// Video items carry more than the web mapping keeps — the channel,
// the duration, the publish date, and a thumbnail, the info Google
// shows next to each video. Pass them through when the provider
// supplies them (its items name the date `datePublished` or `date`,
// and the image `imageUrl`, `image`, or `thumbnail`) so a later app
// build can display them with no further server change. Fields the
// provider did not supply stay absent.
function mapSerperVideo(it) {
  const r = mapSerperResult(it);
  const pick = (...vals) => {
    for (const v of vals) {
      if (v != null && String(v).trim()) return String(v).trim();
    }
    return '';
  };
  const channel = pick(it.channel);
  if (channel) r.channel = channel;
  const duration = pick(it.duration);
  if (duration) r.duration = duration;
  const date = pick(it.datePublished, it.date);
  if (date) r.date = date;
  const thumbnail = pick(it.imageUrl, it.image, it.thumbnail);
  if (thumbnail) r.thumbnail = thumbnail;
  return r;
}

function keepSearchResult(r) {
  return /^https?:\/\//.test(r.url) && !GROUNDING_BANNED.some(d => r.url.includes(d));
}

function keepVideoResult(r) {
  // Only real YouTube watch pages — a channel or playlist is not a fix.
  return keepSearchResult(r) && (/youtube\.com\/watch/.test(r.url) || /youtu\.be\//.test(r.url));
}

// The video block on Google's own results page, in page order:
// Serper's /search response carries it as a `videos` array for
// video-rich queries. Best-effort — any failure, or no block in the
// response, yields [] and the caller uses the /videos endpoint
// alone, exactly as it did before this existed.
async function serperPageVideoBlock(query) {
  try {
    const data = await serperFetch('https://google.serper.dev/search', query);
    const items = Array.isArray(data.videos) ? data.videos : [];
    return items.map(mapSerperVideo).filter(keepVideoResult);
  } catch (e) {
    console.warn('Serper page video block failed for "' + query + '":', e.message);
    return [];
  }
}

async function serperSearch(query, type) {
  const cacheKey = type + '|' + query;
  const hit = searchCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.results;
  if (type !== 'video') {
    const data = await serperFetch('https://google.serper.dev/search', query);
    const items = Array.isArray(data.organic) ? data.organic : [];
    const results = items.map(mapSerperResult).filter(keepSearchResult);
    searchCache.set(cacheKey, { at: Date.now(), results });
    return results;
  }
  // Video: Google's page order leads (see the header note). The
  // /search video block reflects the block on Google's results page;
  // the /videos endpoint ranks YouTube-style, by accumulated views.
  // Block first, in its order; remaining slots (10 total, as before)
  // filled from /videos in its order, skipping URLs already present.
  const head = await serperPageVideoBlock(query);
  let tail = [];
  try {
    const data = await serperFetch('https://google.serper.dev/videos', query);
    const items = Array.isArray(data.videos) ? data.videos : [];
    tail = items.map(mapSerperVideo).filter(keepVideoResult);
  } catch (e) {
    if (!head.length) throw e;
    console.warn('Serper /videos failed for "' + query + '", serving the page block only:', e.message);
  }
  const seen = new Set(head.map(r => r.url));
  const results = head.concat(tail.filter(r => !seen.has(r.url))).slice(0, 10);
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

// -------------------------------------------------- code description ----
// POST /api/code-description {code, year, make, model} — the written
// description the Code Lookup page shows under a code's standard
// definition. Serper is queried with the bare words a person types
// ("<year> <make> <model> <code> code causes" and "<code> code what to
// check" — vehicle words omitted when empty, engine/trim never
// included), and gpt-4o writes strictly from the returned titles and
// snippets: a 1–2 sentence meaning, up to 5 common causes, up to 5
// quick checks a DIYer can do. No repair costs or prices anywhere, no
// invented specs or torque values. Not counted against plan caps —
// like /api/search it is a plain lookup. Finished answers are cached
// in memory keyed by code+vehicle, so repeat lookups burn no further
// Serper/OpenAI credits. The response contract is deliberately simpler
// than the AI endpoints': {ok:true, meaning, causes, checks} on
// success, {ok:false} on any failure, so the app just shows nothing
// extra when a description cannot be produced.
const codeDescCache = new Map(); // "CODE|year|make|model" -> { at, payload }
const CODE_DESC_CACHE_MS = 24 * 60 * 60 * 1000;
const CODE_DESC_CACHE_MAX = 500;

// A dollar amount in the written text breaks Gian's no-repair-costs
// rule: a price inside the meaning is cut out, and a cause or check
// line carrying one is dropped whole.
function scrubCostText(text) {
  return String(text).replace(/\$\s?\d[\d,]*(?:\.\d{2})?\b/g, '').replace(/\s{2,}/g, ' ').trim();
}
function hasCostText(text) {
  return /\$\s?\d/.test(String(text)) || /\b(costs?|prices?|pricing)\b/i.test(String(text));
}

async function codeDescResearch(queries) {
  const seen = new Set();
  const lines = [];
  let failures = 0;
  for (const q of queries) {
    let results = [];
    try {
      results = await serperSearch(q, 'web');
    } catch (e) {
      failures++;
      console.warn('Code-description research failed for "' + q + '":', e.message);
      continue;
    }
    for (const r of results.slice(0, 8)) {
      if (!r.url || seen.has(r.url)) continue;
      seen.add(r.url);
      lines.push('- ' + r.title + (r.snippet ? ' — ' + r.snippet : '') + ' (' + r.source + ')');
    }
  }
  if (failures === queries.length) {
    throw Object.assign(new Error('Search provider did not answer.'), { status: 502, code: 'search_error' });
  }
  return lines.join('\n');
}

app.post('/api/code-description', async (req, res) => {
  const fail = status => res.status(status).json({ ok: false });
  const body = req.body || {};
  const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
  const year = (typeof body.year === 'string' || typeof body.year === 'number') ? String(body.year).trim() : '';
  const make = typeof body.make === 'string' ? body.make.trim() : '';
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  if (!/^[PCBU][0-9A-F]{4}$/.test(code)) return fail(400);
  if (year.length > 4 || make.length > 60 || model.length > 60) return fail(400);
  if (!SERPER_API_KEY || !OPENAI_API_KEY) return fail(503);

  const cacheKey = code + '|' + year + '|' + make.toLowerCase() + '|' + model.toLowerCase();
  const hit = codeDescCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CODE_DESC_CACHE_MS) return res.json(hit.payload);

  try {
    const vehicle = [year, make, model].filter(Boolean).join(' ');
    const queries = [
      ((vehicle ? vehicle + ' ' : '') + code + ' code causes').trim(),
      code + ' code what to check',
    ];
    const research = await codeDescResearch(queries);
    if (!research) return fail(502);
    const written = await callOpenAI([
      {
        role: 'system',
        content: [
          'You write the short written description FixSeeker shows under a diagnostic',
          'trouble code\'s standard definition. Write ONLY from the research results',
          'provided — never from your own knowledge. Return JSON with exactly these',
          'fields: "meaning" (1–2 plain sentences saying what the code means for this',
          'vehicle), "causes" (up to 5 short common causes, most common first), and',
          '"checks" (up to 5 short quick checks a home mechanic can do with basic',
          'tools, simplest first). Plain DIY language. NEVER mention repair costs,',
          'prices, or dollar amounts. NEVER invent specifications, torque values, or',
          'readings the research does not state. If the research does not support a',
          'field, return an empty string or an empty array for it.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          'Diagnostic code: ' + code,
          'Vehicle: ' + (vehicle || 'not specified'),
          '',
          'Research results:',
          research,
          '',
          'Write the description as instructed.',
        ].join('\n'),
      },
    ], TEXT_MODEL);
    const meaning = scrubCostText(typeof written.meaning === 'string' ? written.meaning : '');
    const cleanList = v => (Array.isArray(v) ? v : [])
      .map(x => String(x || '').trim())
      .filter(x => x && !hasCostText(x))
      .slice(0, 5);
    const causes = cleanList(written.causes);
    const checks = cleanList(written.checks);
    if (!meaning || (!causes.length && !checks.length)) return fail(502);
    const payload = { ok: true, meaning, causes, checks };
    if (codeDescCache.size >= CODE_DESC_CACHE_MAX) {
      codeDescCache.delete(codeDescCache.keys().next().value);
    }
    codeDescCache.set(cacheKey, { at: Date.now(), payload });
    return res.json(payload);
  } catch (err) {
    console.warn('Code description failed for "' + code + '":', err && err.message);
    return fail(err && err.status ? err.status : 502);
  }
});

// ---------------------------------------------------- torque specs ----
// POST /api/torque-specs {year, make, model, job} — the Torque Specs
// tab in the search results: the torque values for the job the user
// just searched, found "the Google way" while MOTOR's licensed data
// stays out of reach (added 2026-12-23, Gian's design). Serper is
// queried with the bare words a person types ("<year> <make> <model>
// <job> torque specs" and "<year> <make> <model> <job> torque
// specifications" — vehicle words omitted when empty, engine/trim
// never included), and gpt-4o extracts ONLY the torque specifications
// the returned titles, snippets and page text actually state — the
// top results' pages are read as well as their snippets, because a
// spec chart lives in the page body, not the snippet. Each fastener
// or item, its value with the units the source gives, and any
// tightening
// sequence or torque-plus-angle note the source states. The model
// attributes every spec to one numbered research result, and the
// server maps that number back to the result's real title and URL,
// so a spec can never carry an invented source. No repair costs or
// prices anywhere. When the research states no torque values the
// answer is a successful empty list — never an invented spec. The
// response contract matches /api/code-description: {ok:true, intro,
// specs:[{item, spec, sourceTitle, sourceUrl}]} on success,
// {ok:false} on any failure. Like /api/code-description the endpoint
// itself does no plan counting; the app applies its shared
// Step-by-Step/Tools allowance before calling. Finished answers are
// cached in memory keyed by vehicle+job for 24 hours, so repeat
// lookups burn no further Serper/OpenAI credits. The lookup itself
// lives in getTorqueSpecs() below, shared with /api/step-by-step,
// which appends the same written list to its guides' notes through
// the same cache.
const torqueCache = new Map(); // "year|make|model|job" -> { at, payload }
const TORQUE_CACHE_MS = 24 * 60 * 60 * 1000;
const TORQUE_CACHE_MAX = 500;

// --- Torque page-text extraction -------------------------------------
// The values on a torque page live in its tables and prose, not in
// the search snippet, so this filter decides whether a spec is found
// at all. It depends only on decodeEntities (above) so it can be
// exercised offline against a saved page.

// A line states a torque value when it pairs a number with one of
// the units sources actually print. A chart that puts the unit in a
// column header instead is caught by the second pattern: the word
// "torque" alongside a number.
const TORQUE_VALUE_RE = /\d[\d.,]*\s*(?:ft[-\s]?lbs?|lbs?[-\s]?ft|foot[-\s]?pounds?|in[-\s]?lbs?|inch[-\s]?pounds?|n[·\s]?m|nm\b)/i;
const TORQUE_WORD_RE = /\btorque\b/i;
const TORQUE_PAGE_SOURCES = 4;        // results whose pages are read
const TORQUE_PAGE_TIMEOUT_MS = 6000;  // per page, all fetched in parallel
const TORQUE_PAGE_PER_PAGE_CHARS = 2500;
const TORQUE_PAGE_TOTAL_CHARS = 10000;

// HTML -> text lines with the table structure intact: cell ends
// become spaces and row/block ends become line breaks BEFORE the
// tags are stripped, so a spec-chart row ("Brake Caliper Bracket
// Torque Spec  184 ft-lbs") survives as one line with the part name
// attached to its value. stripTags() cannot be used for this — it
// collapses all whitespace to single spaces, merging every row of
// a chart into one unreadable blob.
function pageTextLines(html) {
  const text = decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:tr|li|p|div|h[1-6]|table|thead|tbody|section|article)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' ')
    .replace(/<[^>]+>/g, ' '));
  return text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// The torque-bearing lines of one fetched page, capped at capChars:
// chart rows and prose sentences that actually state a value. A long
// prose block is split into sentences first so a spec buried in a
// paragraph is not lost with the paragraph. Lines are kept whole —
// a part name never separates from its value — and the cap stops
// between lines rather than truncating one.
function torqueLinesFromPage(html, capChars) {
  const kept = [];
  let used = 0;
  for (const rawLine of pageTextLines(html)) {
    const candidates = rawLine.length > 300 ? rawLine.split(/(?<=[.!?])\s+/) : [rawLine];
    for (const line of candidates) {
      if (line.length > 400) continue; // a run-on blob, not a row or sentence
      if (!TORQUE_VALUE_RE.test(line) && !(TORQUE_WORD_RE.test(line) && /\d/.test(line))) continue;
      if (used + line.length + 1 > capChars) return kept.join('\n');
      kept.push(line);
      used += line.length + 1;
    }
  }
  return kept.join('\n');
}

async function torqueResearch(queries) {
  const seen = new Set();
  const sources = [];
  const lines = [];
  let failures = 0;
  for (const q of queries) {
    let results = [];
    try {
      results = await serperSearch(q, 'web');
    } catch (e) {
      failures++;
      console.warn('Torque research failed for "' + q + '":', e.message);
      continue;
    }
    for (const r of results.slice(0, 8)) {
      if (!r.url || seen.has(r.url)) continue;
      seen.add(r.url);
      sources.push({ title: r.title || r.source || '', url: r.url });
      lines.push('[' + sources.length + '] ' + r.title + (r.snippet ? ' — ' + r.snippet : '') + ' (' + r.source + ')');
    }
  }
  if (failures === queries.length) {
    throw Object.assign(new Error('Search provider did not answer.'), { status: 502, code: 'search_error' });
  }
  // Page text (added 2026-12-23): snippets alone miss most of a spec
  // chart — the full table lives in the page body, and Google's own
  // AI answer reads the pages. Read the first fetchable results'
  // pages too, in Google order, all in parallel through the same
  // fetcher the guide grounding uses (fetchText, hard timeout), keep
  // only each page's torque-bearing lines, and append them to that
  // same numbered source's entry — a value from a page still cites
  // the page it came from. Video pages carry no readable text and a
  // PDF is not HTML the fetcher can use, so both are skipped, as in
  // serperResearch. Any failure — timeout, block, non-HTML — leaves
  // the source snippet-only; page reading can never fail the lookup.
  const pageTargets = [];
  sources.forEach((s, i) => {
    if (pageTargets.length >= TORQUE_PAGE_SOURCES) return;
    if (/youtube\.com|youtu\.be/.test(s.url)) return;
    if (/\.pdf($|\?)/i.test(s.url)) return;
    pageTargets.push(i);
  });
  const pageTexts = await Promise.all(pageTargets.map(async i => {
    try {
      const html = await fetchText(sources[i].url, TORQUE_PAGE_TIMEOUT_MS);
      return torqueLinesFromPage(html, TORQUE_PAGE_PER_PAGE_CHARS);
    } catch (e) { return ''; }
  }));
  let pageBudget = TORQUE_PAGE_TOTAL_CHARS;
  pageTargets.forEach((sourceIdx, k) => {
    let text = pageTexts[k];
    if (!text || pageBudget <= 0) return;
    if (text.length > pageBudget) {
      const cut = text.lastIndexOf('\n', pageBudget);
      text = cut > 0 ? text.slice(0, cut) : '';
    }
    if (!text) return;
    pageBudget -= text.length;
    lines[sourceIdx] += '\nPage text: ' + text;
  });
  return { text: lines.join('\n'), sources };
}

// Shared torque lookup (extracted from the /api/torque-specs handler
// on 2026-12-23 so /api/step-by-step can append the same written list
// to its guides): validates and normalizes its inputs exactly as the
// endpoint always did, serves the shared torqueCache when fresh, and
// otherwise runs the research + extraction and caches the finished
// payload. Resolves with the {ok:true, intro, specs} payload; rejects
// with an error carrying .status (400 bad input, 503 a key is not
// set, otherwise the upstream error's own status) so each caller maps
// it to the same outcome the endpoint has always produced. Failures
// are never cached.
async function getTorqueSpecs(rawYear, rawMake, rawModel, rawJob) {
  const year = (typeof rawYear === 'string' || typeof rawYear === 'number') ? String(rawYear).trim() : '';
  const make = typeof rawMake === 'string' ? rawMake.trim() : '';
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  const job = typeof rawJob === 'string' ? rawJob.trim().replace(/\s+/g, ' ') : '';
  if (!job || job.length > 300) throw Object.assign(new Error('job is required and must be 300 characters or fewer.'), { status: 400 });
  if (year.length > 4 || make.length > 60 || model.length > 60) throw Object.assign(new Error('year/make/model is too long.'), { status: 400 });
  if (!SERPER_API_KEY || !OPENAI_API_KEY) throw Object.assign(new Error('Search or AI key is not configured.'), { status: 503 });

  const cacheKey = year + '|' + make.toLowerCase() + '|' + model.toLowerCase() + '|' + job.toLowerCase();
  const hit = torqueCache.get(cacheKey);
  if (hit && Date.now() - hit.at < TORQUE_CACHE_MS) return hit.payload;

  const finish = payload => {
    if (torqueCache.size >= TORQUE_CACHE_MAX) {
      torqueCache.delete(torqueCache.keys().next().value);
    }
    torqueCache.set(cacheKey, { at: Date.now(), payload });
    return payload;
  };

  try {
    const vehicle = [year, make, model].filter(Boolean).join(' ');
    const head = ((vehicle ? vehicle + ' ' : '') + job).trim();
    const queries = [
      head + ' torque specs',
      head + ' torque specifications',
    ];
    const { text: research, sources } = await torqueResearch(queries);
    if (!research) return finish({ ok: true, intro: '', specs: [] });
    const written = await callOpenAI([
      {
        role: 'system',
        content: [
          'You extract the torque specifications FixSeeker shows on its Torque',
          'Specs tab. Work ONLY from the research results provided — never from',
          'your own knowledge. Each research result is numbered. Return JSON',
          'with exactly these fields: "intro" (one short plain sentence naming',
          'the vehicle and job the specs are for, or an empty string) and',
          '"specs" (the torque specifications the research actually states,',
          'in the order their sources appear in the research results —',
          'Google\'s order, never re-ranked — at most 12). Each spec is an object with',
          '"item" (the fastener or part, e.g. "Wheel lug nuts"), "spec" (the',
          'torque value with the units the source gives — ft-lb, Nm, or',
          'in-lb — plus any tightening sequence or extra turn, such as',
          '"+ 90 degrees", when the source states one), and "source" (the',
          'number of the research result the value came from). NEVER invent,',
          'convert, round, or combine values: copy each value as its source',
          'states it. If two sources give different values for the same item,',
          'list each one with its own source. NEVER mention repair costs,',
          'prices, or dollar amounts. If the research states no torque',
          'values, return an empty intro and an empty specs list.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          'Vehicle: ' + (vehicle || 'not specified'),
          'Job: ' + job,
          '',
          'Research results:',
          research,
          '',
          'Extract the torque specifications as instructed.',
        ].join('\n'),
      },
    ], TEXT_MODEL);
    const rawSpecs = Array.isArray(written.specs) ? written.specs : [];
    const specs = [];
    for (const s of rawSpecs) {
      if (!s || typeof s !== 'object') continue;
      const item = scrubCostText(typeof s.item === 'string' ? s.item : '');
      const spec = scrubCostText(typeof s.spec === 'string' ? s.spec : '');
      if (!item || !spec || hasCostText(item) || hasCostText(spec)) continue;
      const idx = Number(s.source);
      if (!Number.isInteger(idx) || idx < 1 || idx > sources.length) continue;
      specs.push({ item, spec, sourceTitle: sources[idx - 1].title, sourceUrl: sources[idx - 1].url });
      if (specs.length >= 12) break;
    }
    const introRaw = typeof written.intro === 'string' ? written.intro : '';
    const intro = specs.length && !hasCostText(introRaw) ? scrubCostText(introRaw) : '';
    return finish({ ok: true, intro, specs });
  } catch (err) {
    // Nothing is cached on failure; the caller maps err.status to
    // its response, exactly as this handler did before the extraction.
    throw err;
  }
}

app.post('/api/torque-specs', async (req, res) => {
  const fail = status => res.status(status).json({ ok: false });
  const body = req.body || {};
  const jobIn = typeof body.job === 'string' ? body.job : (typeof body.question === 'string' ? body.question : '');
  try {
    const payload = await getTorqueSpecs(body.year, body.make, body.model, jobIn);
    return res.json(payload);
  } catch (err) {
    console.warn('Torque specs failed for "' + jobIn.trim() + '":', err && err.message);
    return fail(err && err.status ? err.status : 502);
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
  const jobKind = classifyJobKind(job);
  // Serper research uses the bare vehicle (year/make/model, no
  // engine/trim) so its query matches what a person types into Google.
  const bareVehicle = [year, make, model].filter(Boolean).join(' ');
  const grounding = await fetchGrounding(vehicle, job, { bareVehicle, jobKind });
  // Torque research for the guide (added 2026-12-23): the guide's own
  // grounding often states no torque values, so a step could only write
  // "not on file" even when the web states the spec plainly. Run the
  // same two Serper queries /api/torque-specs runs (bare vehicle + job
  // — engine/trim never included) and hand the numbered results to the
  // guide writer as a labeled sources block, so rule 3 below can put
  // real, sourced torque values into the steps that tighten those
  // fasteners. Best-effort only: a failure or an empty result leaves
  // the guide exactly as it generated before this block existed.
  let torqueText = '';
  try {
    const torqueHead = ((bareVehicle ? bareVehicle + ' ' : '') + job.replace(/\s+/g, ' ')).trim();
    const torqueResult = await torqueResearch([
      torqueHead + ' torque specs',
      torqueHead + ' torque specifications',
    ]);
    if (torqueResult && torqueResult.text) torqueText = torqueResult.text;
  } catch (e) {
    console.warn('Guide torque research failed for "' + job + '":', e.message);
  }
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
    ...(torqueText ? [
      'Torque sources for this job — real web results looked up for the',
      'torque specifications of this exact vehicle and job:',
      '',
      torqueText,
      '',
    ] : []),
    'Rules:',
    '1. Numbered steps only, specific to this exact ' + (vehicle ? 'vehicle and job' : 'procedure') + '. No generic',
    '   filler, no owner or forum comments dressed up as steps, no unrelated info.',
    '   Name the fastener sizes and types (socket sizes, Torx sizes) in the steps wherever the sources above give them.',
    '2. List the exact tools for this job' + (vehicle ? ' on this vehicle' : '') + ', with socket and wrench',
    '   sizes where they apply. Never list generic tools.',
    '3. Torque values: "the sources above" means everything above — the web',
    '   sources AND the Torque sources block. When a source above states a',
    '   torque specification for a fastener or part named in a step, include',
    '   that value in that step, copied exactly as the source states it —',
    '   the value and the units as given (ft-lb, Nm, in-lb), with no unit',
    '   conversion and no rounding. When the Torque sources state a value',
    '   for a fastener or part that a step tightens or installs, that step',
    '   MUST include the value. Include a tightening sequence or a',
    '   torque-plus-angle note in a step only when a source above states it.',
    '   NEVER state a torque value that does not appear in the sources',
    '   above — no estimating, no typical values, and nothing from general',
    '   knowledge. If no source anywhere above states a torque for a',
    '   fastener, write ONLY the words "not on file" and no number at all.',
    '   Never write a torque value with "not on file" next to it, and never',
    '   write a number followed by "(not on file)". Never guess or invent a',
    '   torque, bolt size, or spec.',
    '4. Note safety warnings that matter for this job (battery, hot parts, fuel,',
    '   lifting the vehicle) briefly.',
    '5. If this is a test or diagnosis procedure, lead with the standard test',
    '   method the sources teach for the fault — it is the first step, not a later',
    '   one — including testing with the circuit powered or under load when the',
    '   sources call for it — and state the readings that separate a good result',
    '   from a bad one, as the sources give them. Do not swap in a simpler check',
    '   that cannot detect the fault being tested for, and never present such a',
    '   check as ruling the fault out: state what it can and cannot detect.',
    ...(jobKind === 'symptom' ? [
      '',
      'This job is a SYMPTOM, not a named repair. Write a DIY diagnosis:',
      '6. Most likely causes first, ordered by likelihood for this exact',
      '   vehicle. For each cause, give a hands-on check an owner can do with',
      '   basic hand tools or a consumer scan tool — unplug-and-see tests,',
      '   visual and hose inspections, cleaning, listening. Checks before parts.',
      '7. Include the concrete specs the sources give — fuel pressures,',
      '   voltages, resistances, clearances — so the owner can compare their',
      '   own readings against good values.',
      '8. NEVER include dealer-only steps: no ISTA or other dealer diagnostic',
      '   software, no module programming, no DME or module software updates,',
      '   no integration levels, no immobilizer/CAS procedures. Never lead',
      '   with replacing a module or a part before the basic checks.',
    ] : []),
    '',
    'Reply as JSON only, with exactly these keys:',
    '{ "steps": ["1. ...", "2. ..."], "tools": ["...", "..."], "notes": "short notes, including any torque marked not on file" }',
  ].join('\n');

  const writeGuide = async (extraInstruction) => {
    const result = await callOpenAI(
      [{ role: 'user', content: extraInstruction ? prompt + '\n\n' + extraInstruction : prompt }],
      TEXT_MODEL
    );
    return {
      steps: Array.isArray(result.steps) ? result.steps.map(String).map(scrubNotOnFile) : [],
      tools: Array.isArray(result.tools) ? result.tools.map(String).map(scrubNotOnFile) : [],
      notes: typeof result.notes === 'string' ? scrubNotOnFile(result.notes) : '',
    };
  };

  try {
    let guide = await writeGuide(null);
    if (!guide.steps.length) throw Object.assign(new Error('OpenAI returned no steps.'), { status: 502, code: 'ai_bad_response' });
    // Symptom gate: a symptom job drew a dealer procedure (dealer-only
    // content, or a part swap before any basic check) instead of a DIY
    // diagnosis. Regenerate ONCE with the DIY-diagnosis instruction
    // emphasized; keep the original if the retry fails or is empty
    // (see symptomGuideProblem).
    let diyRegenerated = false;
    const problem = symptomGuideProblem(jobKind, guide);
    if (problem) {
      const diyInstruction = [
        'IMPORTANT: the first draft of this guide is not usable by a home mechanic —',
        'it has ' + problem + '. FixSeeker is for DIY mechanics working in a',
        'driveway. Rewrite it as a DIY diagnosis: the most likely causes first,',
        'ordered by likelihood for this exact vehicle, and for each cause a',
        'hands-on check the owner can do with basic hand tools or a consumer',
        'scan tool, including the concrete specs from the research above',
        '(fuel pressures, voltages, resistances) wherever it gives them.',
        'Do NOT include dealer-only steps: no ISTA or other dealer diagnostic',
        'software, no module programming, no DME or module software updates,',
        'no integration levels, no immobilizer/CAS procedures — and do not',
        'lead with replacing a module or a part before the basic checks.',
      ].join('\n');
      try {
        const retry = await writeGuide(diyInstruction);
        if (retry.steps.length) { guide = retry; diyRegenerated = true; }
      } catch (e) {
        console.warn('Symptom-guide regeneration failed, keeping the first guide:', e.message);
      }
    }
    // Deflection gate: the guide's first steps send the reader to a
    // dealership, a service manual, or a subscription service instead
    // of telling them how to do the job (or its tools are empty of
    // specifics the research provides). Regenerate ONCE with the
    // hands-on instruction; keep the original if the retry fails or
    // is empty (see deflectionProblem).
    let deflRegenerated = false;
    const deflProblem = deflectionProblem(guide, grounding);
    if (deflProblem) {
      const deflInstruction = [
        'IMPORTANT: the first draft of this guide is not usable — it has ' + deflProblem + '.',
        'FixSeeker readers are DIY mechanics: they need the hands-on procedure',
        'itself, not a referral. Rewrite the guide from the research above: the',
        'actual steps in order, the tools with their sizes, and the specs the',
        'research states. Do NOT tell the reader to contact or visit a',
        'dealership, to obtain or follow a service manual, or to subscribe to',
        'a service — write the procedure the research describes.',
      ].join('\n');
      try {
        const retry = await writeGuide(deflInstruction);
        if (retry.steps.length) { guide = retry; deflRegenerated = true; }
      } catch (e) {
        console.warn('Deflection-guide regeneration failed, keeping the first guide:', e.message);
      }
    }
    // Quality gate: the research named fastener sizes but the guide's
    // steps use none of them — the generation ignored its own sources
    // and wrote a generic procedure. Regenerate ONCE, calling out the
    // sizes and the research's method; keep the original if the retry
    // fails or comes back empty (see missingResearchSizes).
    let regenerated = false;
    const missing = missingResearchSizes(grounding, guide.steps);
    if (missing) {
      const regenInstruction = [
        'IMPORTANT: the first draft of this guide was too generic — it used none of',
        'the specific fasteners the research above names for this job: ' +
          missing.map(readableSizeToken).join(', ') + '.',
        'Rewrite the guide using those specific fasteners and sizes in the steps,',
        'and follow the method the research describes for this exact vehicle and',
        'model year — do not substitute a generic method from memory or from a',
        'different model or generation.',
      ].join('\n');
      try {
        const retry = await writeGuide(regenInstruction);
        if (retry.steps.length) { guide = retry; regenerated = true; }
      } catch (e) {
        console.warn('Guide regeneration failed, keeping the first guide:', e.message);
      }
    }
    // A weak generation can return generic set names for tools while
    // its own steps name the sizes — enforce the mined sizes here so
    // every client of this endpoint gets them (see enforceToolSizes).
    const tools = enforceToolSizes(guide.steps, guide.tools);
    // Appended torque section (added 2026-12-23): the guide writer,
    // even with torque sources in its prompt, does not reliably weave
    // the values into its steps, so the server appends the written
    // torque list itself — the same list /api/torque-specs returns
    // for this job, via the shared getTorqueSpecs helper and its
    // cache, so a guide lookup and a Torque-tab lookup for the same
    // job share one cached answer and burn no extra Serper/OpenAI
    // credits. This section is the guarantee, mirroring the torque
    // section in Google's own AI guide, so it is appended even when
    // the writer already put some values in the steps. Best-effort:
    // any failure, or an empty list, returns the guide exactly as
    // generated. Adds no counting — the guide's use is counted below.
    let notes = guide.notes;
    try {
      const tq = await getTorqueSpecs(year, make, model, job);
      if (tq && Array.isArray(tq.specs) && tq.specs.length) {
        notes = (notes ? notes + '\n\n' : '') +
          'Torque specs for this job (from Google results):' +
          tq.specs.map(s => '\n• ' + s.item + ' — ' + s.spec).join('');
      }
    } catch (e) {
      console.warn('Guide torque section failed for "' + job + '":', e.message);
    }
    // Count only successful calls, and only once per distinct search:
    // record the request's search key, or — for a request without one
    // (an older app build) — a synthetic unique key, so each such call
    // still counts exactly once, as the legacy behavior did.
    recordStepUse(userId, searchKey || ('legacy:' + crypto.randomUUID()));
    res.json({ steps: guide.steps, tools, notes, sources: grounding ? grounding.urls : [], grounding: lastGroundingDebug + (diyRegenerated ? ' | diyregen' : '') + (deflRegenerated ? ' | deflregen' : '') + (regenerated ? ' | regen' : '') });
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
