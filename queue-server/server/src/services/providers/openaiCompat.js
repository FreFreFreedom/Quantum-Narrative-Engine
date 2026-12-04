// Generic OpenAI-compatible adapter (plan "Always-On Models") — one fetch-based
// client speaking POST {baseUrl}/chat/completions, parameterised per call by a
// catalog.js provider entry. This is what lets every free provider in the
// catalogue plug into the router with one implementation instead of one file
// per vendor.
//
// No HTTP client dependency is added here — claudeText.js and chat.js already
// hand-roll `fetch` against the Anthropic API; this matches that existing style.

import { getProviderCatalog } from '../ai/catalog.js';

export const id = 'openai-compat';
export const label = 'OpenAI-compatible (free providers)';

function apiKeyFor(providerId) {
  const cat = getProviderCatalog(providerId);
  if (!cat) return null;
  return process.env[cat.apiKeyEnv] || null;
}

function endpointFor(providerId) {
  const cat = getProviderCatalog(providerId);
  return cat ? `${cat.baseUrl.replace(/\/$/, '')}/chat/completions` : null;
}

// Quota / rate-limit detection across the free-provider landscape: HTTP status
// text, common JSON error codes, and prose limit wording all show up depending
// on the vendor.
const LIMIT_RE = /(?:rate.?limit|too many requests|insufficient_quota|quota exceeded|resource_exhausted|\b429\b|\b402\b|try again (?:in|after)|limit will reset)/i;
export function detectLimit(text, headers = null) {
  if (headers) {
    const retryAfter = headers.get?.('retry-after');
    if (retryAfter) return { label: 'quota/limit reached', retryAfterSec: Number(retryAfter) || null };
  }
  return LIMIT_RE.test(String(text || '')) ? { label: 'quota/limit reached' } : null;
}

// A thinking model is charged for its thoughts out of the SAME budget as its
// answer, so `max_tokens` is not an answer budget there — it is both, and the
// thinking goes first. Measured on production 2026-09-13: the analogy call asked
// Cerebras for 1200 tokens and got 5,475 characters of reasoning and an EMPTY
// answer, every single time, with finish_reason "length" and no error — which
// reads exactly like a dead lane, so the call then walked the whole fallback
// chain and a 1.4-second answer became a 109-second wait. The same call with room
// to think answered in 1.5s.
//
// So a lane that always thinks gets headroom on top of what the caller asked for.
// The caller's number stays the answer budget, which is what every caller means
// by it.
const THINKING_HEADROOM = 2000;
function budgetFor(providerId, maxTokens) {
  return getProviderCatalog(providerId)?.thinksByDefault ? (maxTokens || 800) + THINKING_HEADROOM : maxTokens;
}

async function postChatCompletions({ providerId, model, messages, maxTokens, tools, timeoutMs = 60_000, cacheKey = null }) {
  const apiKey = apiKeyFor(providerId);
  const endpoint = endpointFor(providerId);
  if (!apiKey || !endpoint) return { error: 'no_api_key', message: `${providerId}: API key not configured` };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: budgetFor(providerId, maxTokens),
        // Gemini-flash is a thinking model: with a small max_tokens budget its
        // "thoughts" can consume the whole budget and leave the visible answer
        // empty (verified live — a 50-token call returned zero visible text).
        // reasoning_effort "low" caps the thinking share so the answer fits.
        // Only Google's endpoint understands this field, and only small-budget
        // calls need it — large generations keep full thinking quality.
        // A provider marked `thinksByDefault` (Cerebras) needs it at EVERY budget,
        // not just small ones: its models spend the whole allowance thinking and
        // return an empty answer with no error, which is indistinguishable from a
        // dead lane. See the catalog entry for the measurement.
        ...(getProviderCatalog(providerId)?.thinksByDefault
          || (providerId === 'google-ai-studio' && (maxTokens < 512 || tools))
          ? { reasoning_effort: 'low' } : {}),
        ...(tools ? { tools } : {}),
        // Routes every turn of one conversation to the same cache, instead of
        // scattering across machines — see stream_options below for why this is
        // OpenAI-only. Sent only when the caller has a stable id to give it
        // (e.g. the Idea Studio conversation id); never per-turn-varying.
        ...(providerId === 'openai' && cacheKey ? { prompt_cache_key: cacheKey } : {}),
      }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    return { error: 'network_error', message: e.message };
  }
  clearTimeout(timer);

  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 500); } catch {}
    const limit = detectLimit(detail, resp.headers);
    return { error: limit ? 'quota_error' : 'api_error', message: detail || `HTTP ${resp.status}`, status: resp.status, headers: resp.headers, limit };
  }

  let data;
  try { data = await resp.json(); } catch (e) { return { error: 'bad_response', message: e.message }; }
  return { data, headers: resp.headers };
}

// ─── Toolless call (ai/text.js free-fallback path) ────────────────────────────
// Matches the { code, text } shape claudeCode.runToolless / opencode.runToolless
// return, so ai/text.js's dispatch can treat every provider uniformly.
// `images`: optional array of already-inlined `data:` URLs (never a remote
// http(s) URL — this endpoint does not fetch one for you). When empty/absent
// the request body is byte-for-byte what it always was; every other caller of
// this function goes through the same line, so that has to stay true.
export async function runToolless({ prompt, model, providerId, timeoutMs = 60_000, maxTokens = 800, images = null }) {
  const content = images && images.length
    ? [{ type: 'text', text: prompt }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))]
    : prompt;
  const out = await postChatCompletions({
    providerId, model, maxTokens, timeoutMs,
    messages: [{ role: 'user', content }],
  });
  if (out.error) return { code: -1, text: out.message || out.error, limit: out.limit || null };
  const text = out.data?.choices?.[0]?.message?.content?.trim() || '';
  if (!text) return { code: -1, text: 'empty_response' };
  return { code: 0, text, usage: out.data?.usage || null };
}

// ─── Tool-capable chat call (chat.js free-fallback path) ──────────────────────
// Translates Anthropic-style `tools`/`tool_use`/`tool_result` to OpenAI's
// `tools`/`tool_calls`/role:"tool" shape and back, so chat.js's tool loop can
// drive a free provider with the same dispatch table it already has.
export function anthropicToolsToOpenAI(tools) {
  return (tools || []).map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

// messages: Anthropic-shaped [{role, content}], where content may be a string
// or an array of blocks (text / tool_use / tool_result / document — documents
// are dropped, since free providers here have no native PDF support).
function anthropicMessagesToOpenAI(messages, system) {
  const out = system ? [{ role: 'system', content: system }] : [];
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [m.content];
    const toolUses = blocks.filter((b) => b?.type === 'tool_use');
    const toolResults = blocks.filter((b) => b?.type === 'tool_result');
    if (toolResults.length) {
      for (const tr of toolResults) {
        out.push({ role: 'tool', tool_call_id: tr.tool_use_id, content: String(tr.content ?? '') });
      }
      continue;
    }
    const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
    if (toolUses.length) {
      out.push({
        role: 'assistant',
        content: text || null,
        tool_calls: toolUses.map((tu) => ({
          id: tu.id, type: 'function',
          function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
          // Google REQUIRES its own thought_signature to come back on every
          // functionCall it made. Without it Gemini rejects the next round with
          // 400 INVALID_ARGUMENT, "Function call is missing a thought_signature in
          // functionCall parts" — naming the offending call by position, which is
          // the only clue that this is a replay problem and not a tools problem.
          // Captured in chatCompletion below and carried on the tool_use block.
          // Only sent when the provider gave us one, so the field never appears
          // for a provider that would 400 on an unknown key.
          ...(tu.extra_content ? { extra_content: tu.extra_content } : {}),
        })),
      });
      continue;
    }
    out.push({ role: m.role, content: text || (blocks.length ? '(unsupported content dropped)' : '') });
  }
  return out;
}

// Returns { toolUses, text } in Anthropic-block shape so chat.js's existing
// dispatch/round loop needs no changes beyond swapping which function it calls.
export async function chatCompletion({ providerId, model, system, messages, tools, maxTokens = 1500, timeoutMs = 60_000, cacheKey = null }) {
  const oaMessages = anthropicMessagesToOpenAI(messages, system);
  const oaTools = anthropicToolsToOpenAI(tools);
  const out = await postChatCompletions({ providerId, model, messages: oaMessages, tools: oaTools, maxTokens, timeoutMs, cacheKey });
  if (out.error) return { error: out.error, message: out.message, limit: out.limit || null };

  const choice = out.data?.choices?.[0];
  const msg = choice?.message || {};
  const toolCalls = msg.tool_calls || [];
  const usage = out.data?.usage || null;
  if (toolCalls.length) {
    const content = toolCalls.map((tc) => ({
      type: 'tool_use',
      id: tc.id,
      name: tc.function?.name,
      input: (() => { try { return JSON.parse(tc.function?.arguments || '{}'); } catch { return {}; } })(),
      // Not an Anthropic field. Gemini returns its reasoning signature here
      // (extra_content.google.thought_signature, verified against a live call) and
      // demands it back on the next round, so it rides along on the block. The
      // tool loop in ai/text.js pushes these blocks through untouched, and
      // anthropicMessagesToOpenAI above puts it back. Undefined for every other
      // provider, and dropped rather than sent as null.
      ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
    }));
    return { content, toolUses: content, text: '', usage };
  }
  const text = (msg.content || '').trim();
  // 'length' means the model was still writing when the output ceiling hit —
  // the caller gets a sentence that stops mid-word unless it acts on this.
  const truncated = choice?.finish_reason === 'length';
  return { content: text ? [{ type: 'text', text }] : [], toolUses: [], text, usage, truncated };
}

export function listModels(providerId) {
  const cat = getProviderCatalog(providerId);
  if (!cat) return { models: [], error: 'unknown_provider' };
  // `free` is not a given any more — the `openai` entry is metered.
  return { models: cat.models.map((m) => ({ id: m.id, free: !cat.metered, codingRank: m.codingRank })), error: null };
}

// ─── Streaming chat completions (for queue execution) ─────────────────────────
// Returns an async iterator yielding parsed SSE events:
// { type: 'content', text }, { type: 'tool_use', tool: { name, input } },
// { type: 'usage', usage: { prompt_tokens, completion_tokens, cost } },
// { type: 'session', sessionId }, { type: 'error', error: { message } }
export async function postChatCompletionsStream({ providerId, model, messages, maxTokens, tools, timeoutMs = 60_000, cacheKey = null }) {
  const apiKey = apiKeyFor(providerId);
  const endpoint = endpointFor(providerId);
  if (!apiKey || !endpoint) return { error: 'no_api_key', message: `${providerId}: API key not configured` };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: budgetFor(providerId, maxTokens),
        stream: true,
        // A streamed OpenAI response carries NO usage block unless you ask for
        // it, and without token counts services/openaiSpend.js cannot price the
        // call — the monthly cap would silently never fire. The final SSE chunk
        // then arrives with empty choices and a populated `usage`, which the
        // iterator below already emits as { type: 'usage' }.
        // Sent only where it is understood: the free providers in the catalogue
        // are OpenAI-compatible to varying degrees and an unknown field is a
        // hard 400 on some of them.
        ...(providerId === 'openai' ? { stream_options: { include_usage: true } } : {}),
        // Same reasoning and same OpenAI-only guard as postChatCompletions above.
        ...(providerId === 'openai' && cacheKey ? { prompt_cache_key: cacheKey } : {}),
        // KNOWN LIMITATION: Gemini 3.x "thinking" models can spend the whole
        // reply on an internal reasoning trace (extra_content.google.thought_
        // signature) and hit [DONE] with zero actual answer text — confirmed via
        // raw SSE capture. Tried reasoning_effort:'none' to disable it; Google's
        // endpoint rejected it outright ("invalid argument"), so it's reverted
        // rather than left in place erroring on every call. Whatever the correct
        // knob is (thinking_config? a different param name?) needs a check
        // against Google's actual OpenAI-compat docs before trying again.
        ...(tools ? { tools } : {}),
      }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    return { error: 'network_error', message: e.message };
  }
  clearTimeout(timer);

  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 500); } catch {}
    const limit = detectLimit(detail, resp.headers);
    return { error: limit ? 'quota_error' : 'api_error', message: detail || `HTTP ${resp.status}`, status: resp.status, headers: resp.headers, limit };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // Parsed-but-not-yet-delivered events.
  //
  // This queue is load-bearing, not tidiness. One read() can deliver several SSE
  // lines at once (they are not aligned to network chunks), and the previous
  // version parsed a whole batch of lines but `return`ed on the FIRST event it
  // recognised — silently discarding every other line in that batch. Verified:
  // a three-delta reply came out as two, with a word missing from the middle,
  // and the final usage chunk (which OpenAI sends last, in the same tail read)
  // was dropped every time, so no call could ever be priced.
  const pending = [];

  // Tool-call fragments, keyed by the delta's `index`.
  //
  // A streamed tool call does NOT arrive whole: OpenAI sends the id and function
  // name in the first delta and the JSON arguments in fragments across many
  // more, so the previous version — which required `function.name` on every
  // delta and JSON.parse'd whatever arguments string that delta happened to
  // carry — could only ever have emitted a call with EMPTY arguments, and only
  // for the first fragment. Nothing consumed tool events yet, so it never showed.
  // They are accumulated here and emitted complete, once, at finish_reason (or
  // at end of stream, whichever comes first).
  const toolAcc = new Map();
  let toolsFlushed = false;
  function flushToolCalls(sessionId) {
    if (toolsFlushed || !toolAcc.size) return;
    toolsFlushed = true;
    for (const [, acc] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
      if (!acc.name) continue;
      let input = {};
      try { input = JSON.parse(acc.args || '{}'); } catch { input = {}; }
      pending.push({ type: 'tool_use', tool: { id: acc.id, name: acc.name, input, ...(acc.extra_content ? { extra_content: acc.extra_content } : {}) }, sessionId });
    }
    toolAcc.clear();
  }

  // Whether the provider said it was done (a finish_reason or [DONE]). Google can
  // drop a stream half-way — 503 "high demand", or its per-minute quota — and say
  // so only in a bare JSON error block, not an SSE line. Reading that as the end
  // of the answer saved replies that stop mid-sentence (2026-12-04). So a stream
  // that closes without either signal is reported as interrupted, with whatever
  // stray text came, and the caller picks the answer back up.
  let finished = false;
  let stray = '';
  function parseLine(trimmed) {
    if (trimmed === 'data: [DONE]') { finished = true; return; }
    if (trimmed && !trimmed.startsWith('data:') && !trimmed.startsWith(':') && !/^(event|id|retry):/.test(trimmed) && stray.length < 4000) stray += trimmed + ' ';
    if (!trimmed || !trimmed.startsWith('data: ')) return;
    let parsed;
    try { parsed = JSON.parse(trimmed.slice(6)); } catch { return; }

    // Usage FIRST, and before the no-choice guard below. With
    // stream_options.include_usage, OpenAI reports token counts in a final chunk
    // whose `choices` array is EMPTY — so anything that requires a choice (or
    // pairs usage with finish_reason) drops it on the floor, and
    // services/openaiSpend.js then prices every call at zero and the monthly cap
    // never fires.
    if (parsed.usage) {
      pending.push({
        type: 'usage',
        usage: {
          prompt_tokens: parsed.usage.prompt_tokens,
          completion_tokens: parsed.usage.completion_tokens,
          // Carried through so cached input can be billed at the cheaper cached
          // rate rather than at full price.
          prompt_tokens_details: parsed.usage.prompt_tokens_details || null,
          cost: null,
        },
        sessionId: parsed.id,
      });
    }

    const choice = parsed.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let acc = toolAcc.get(idx);
        if (!acc) { acc = { id: tc.id || null, name: '', args: '' }; toolAcc.set(idx, acc); }
        if (tc.id) acc.id = tc.id;
        if (tc.function?.name) acc.name += tc.function.name;
        if (tc.function?.arguments) acc.args += tc.function.arguments;
        // Gemini's thought_signature must go back with the call on the next round,
        // or Google refuses it (400) — the same rule as the non-streamed path.
        if (tc.extra_content) acc.extra_content = tc.extra_content;
      }
    }
    if (delta.content) {
      pending.push({ type: 'content', text: delta.content, sessionId: parsed.id });
    }
    // finish_reason closes the turn — that is when a tool call is known complete.
    if (choice.finish_reason) {
      finished = true;
      // 'length' means the output ceiling stopped it mid-word. Emitted as its
      // own event so the caller can ask the model to carry on instead of
      // handing over half a sentence.
      if (choice.finish_reason === 'length') pending.push({ type: 'truncated' });
      flushToolCalls(parsed.id);
      return;
    }
    if (!delta.content && !delta.tool_calls && parsed.id) {
      pending.push({ type: 'session', sessionId: parsed.id });
    }
  }

  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          while (true) {
            if (pending.length) return { done: false, value: pending.shift() };
            const { done, value } = await reader.read();
            if (done) {
              // Flush a trailing line with no newline after it.
              if (buffer.trim()) { parseLine(buffer.trim()); buffer = ''; }
              // Belt to finish_reason's braces: a provider that ends the stream
              // without one must not swallow the tool call it already sent.
              flushToolCalls(null);
              if (!finished) {
                finished = true;
                pending.push({ type: 'interrupted', message: stray.replace(/\s+/g, ' ').trim().slice(0, 600) });
              }
              if (pending.length) return { done: false, value: pending.shift() };
              return { done: true, value: undefined };
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) parseLine(line.trim());
          }
        },
        async return() {
          reader.cancel();
          return { done: true, value: undefined };
        },
      };
    },
  };
}
