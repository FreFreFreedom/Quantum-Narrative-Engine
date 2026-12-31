// Free-provider catalogue (plan "Always-On Models") — a static, hand-maintained
// table of OpenAI-compatible providers with a free tier, so the router
// (services/ai/router.js) always has somewhere to fall through to once the
// Claude Code subscription is exhausted, without ever spending money.
//
// codingRank (0-100) is a single hand-set "how good is this model at coding"
// score, anchored on Anthropic's own tiers (opus 95 / sonnet 85 / haiku 55) so
// free models slot in meaningfully against the models QNE already trusts.
// Sorting a model list by codingRank descending IS the fallback order.
//
// A provider only becomes selectable once its apiKeyEnv is actually set in the
// environment (see listModels({ availableOnly: true })) — a missing key is a
// silent skip, never a runtime error, and it is what makes accidental spend on
// a provider we never intended to use structurally impossible.
//
// ─── The one metered exception ───────────────────────────────────────────────
// Everything above assumed every entry here is free. One is not: `openai`
// (gpt-4.1, gpt-4o) bills per token, added deliberately for Idea Studio brainstorming
// because Antoine wants that specific conversational feel.
//
// A key-present check is NOT enough of a guard for a paid entry. router.js's
// pickChain() selects from this catalogue automatically, by codingRank, as the
// fallback tail for EVERY feature — so a plain paid row would quietly become a
// paid fallback for build/judge/warmup, and the first sign of it would be an
// invoice rather than an error.
//
// Hence `metered: true` and the includeMetered flags below:
//   - listModels()    excludes metered by DEFAULT  → pickChain() cannot reach it
//   - listProviders() includes metered by default  → module/capability lookup and
//                                                    the settings UI still see it
// The consequence is that a metered provider is reachable ONLY when a feature's
// ai_settings.defaults_json row names it explicitly. That is the load-bearing
// safety property of the paid lane — do not "simplify" it away. billingGuard.js
// holds the second half (an explicit opt-in plus a monthly ceiling).
//
// ─── The per-model equivalent: `pinnedOnly` ──────────────────────────────────
// `metered` is a provider-level flag, so it cannot exempt ONE model of a free
// provider. A model marked `pinnedOnly: true` is skipped by listModels() the
// same way — so pickChain() can never reach it — while staying visible to the
// provider catalogue, and therefore to the Room's manual model picker. Used for
// a model that works but whose free allowance is too small to spend on
// background work (see gemini-pro-latest below).

export const ANTHROPIC_RANKS = { opus: 95, sonnet: 85, haiku: 55 };

export const PROVIDERS = [
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    limits: { rpm: 30, rpd: 14400 },
    // Same reason as Cerebras: gpt-oss thinks before it answers and the thinking is charged
    // to the answer's budget, so the lane always asks for low reasoning. The note below
    // ("nothing here asks for less than 150") was the old workaround for it.
    thinksByDefault: true,
    // Read from the account's own /v1/models and each one answered, 2026-09-10.
    // The three llama/deepseek ids that used to sit here are gone from Groq.
    // gpt-oss thinks before it answers and the thinking eats the output budget:
    // ask for 20 tokens and the reply is an empty string with no error at all —
    // which reads exactly like a broken lane. Nothing here asks for less than 150.
    // `tpmTokens` is the free tier's TOKENS-PER-MINUTE ceiling, which is far
    // smaller than the context window and is the number that actually decides
    // whether a lane can take a prompt: a Room turn is ~27k tokens and Groq's
    // free tier stops at 7-8k per minute, so every one of these refused it. Read
    // off the refusals themselves, 2026-09-10. generateText skips a lane whose
    // ceiling the prompt cannot fit rather than burning an attempt on it.
    models: [
      { id: 'openai/gpt-oss-120b', codingRank: 68, contextTokens: 128000, tpmTokens: 8000 },
      { id: 'qwen/qwen3.8-27b', codingRank: 62, contextTokens: 128000, tpmTokens: 7000 },
      { id: 'openai/gpt-oss-20b', codingRank: 50, contextTokens: 128000, tpmTokens: 8000 },
    ],
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnv: 'CEREBRAS_API_KEY',
    // Read off the account's own x-ratelimit-* response headers 2026-09-11, not guessed:
    // 5 requests a MINUTE (this used to say 30, which is why a paced batch job kept being
    // refused), 150 an hour, 2400 a day, and 30k tokens a minute.
    limits: { rpm: 5, rph: 150, rpd: 2400 },
    // Both models here think before answering, and the thinking is charged to the SAME
    // output budget as the answer — a 4000-token call came back with 14,802 characters of
    // reasoning and an empty answer, which reads exactly like a broken lane. Unlike
    // Gemini, where only tiny budgets are affected, there is no budget at which this is
    // affordable, so the lane always asks for low reasoning. Measured: same call with it
    // returned 50 extracted turns in 1.9s.
    thinksByDefault: true,
    // Model ids re-read from the account's own /v1/models on 2026-09-10 — the two
    // that used to be listed here (llama-3.3-70b, qwen-3-32b) answer
    // model_not_found now. Both of these answered, including a 25k-token prompt,
    // so this lane can carry a Room turn — which Groq's free tier cannot.
    // gemma-4-31b is listed by /v1/models and refuses every call: not here.
    models: [
      { id: 'gpt-oss-120b', codingRank: 68, contextTokens: 128000 },
      { id: 'qwen-3.8-27b', codingRank: 60, contextTokens: 128000 },
    ],
  },
  {
    id: 'google-ai-studio',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GOOGLE_AI_STUDIO_API_KEY',
    // Measured off Google's own refusals, 2026-09-12. The free allowance here is
    // PER MODEL and the two differ by a factor of twenty-five, so a single
    // provider-wide number is a lie whichever one it copies: flash allows 20 a day,
    // flash-lite 500 ("generate_content_free_tier_requests, limit: N"). The old
    // 15/min and 1500/day were the paid-tier numbers and made the quota panel say
    // the opposite of the truth. Provider-level stays as the smaller of the two, so
    // anything reading it errs careful; each model carries its own below.
    limits: { rpd: 20 },
    models: [
      // '-latest' aliases (Google-maintained, hot-swapped to the current release)
      // instead of pinned version ids — gemini-2.0-flash was retired outright and
      // broke every call using it by fixed id; aliases avoid repeating that.
      { id: 'gemini-flash-latest', codingRank: 70, contextTokens: 1000000, limits: { rpd: 20 } },
      { id: 'gemini-flash-lite-latest', codingRank: 55, contextTokens: 1000000, limits: { rpd: 500 } },
      // His pick for Room answers only (2026-10-11). Twenty free a day, so pinnedOnly:
      // nothing automatic may spend one — it answers only when the Room's picker names it.
      { id: 'gemini-3.8-flash', codingRank: 72, contextTokens: 1000000, limits: { rpd: 20 }, pinnedOnly: true },
      // gemini-pro-latest is GONE, and deliberately not coming back as a hand pick
      // either. It has no usable free allowance at all: checked 2026-09-07 and
      // again 2026-09-12, on a key where both flash models answered in the same
      // second, it returned 429 in under 200ms every single time. Offering a lane
      // that has never once answered is worse than not offering it — it is a
      // choice in the picker that silently costs a turn.
    ],
  },
  {
    id: 'mistral',
    label: 'Mistral (La Plateforme, free tier)',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'MISTRAL_API_KEY',
    limits: { rpm: 1, rpd: 500 },
    models: [
      { id: 'codestral-latest', codingRank: 68, contextTokens: 32000 },
      { id: 'mistral-large-latest', codingRank: 64, contextTokens: 128000 },
    ],
  },
  {
    id: 'openrouter-free',
    label: 'OpenRouter (:free models)',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    limits: { rpm: 20, rpd: 200 },
    models: [
      { id: 'deepseek/deepseek-chat-v3-0324:free', codingRank: 65, contextTokens: 64000 },
      { id: 'qwen/qwen-2.5-coder-32b-instruct:free', codingRank: 63, contextTokens: 32000 },
      { id: 'meta-llama/llama-3.3-70b-instruct:free', codingRank: 59, contextTokens: 65000 },
    ],
  },
  {
    id: 'cohere',
    label: 'Cohere',
    baseUrl: 'https://api.cohere.ai/compatibility/v1',
    apiKeyEnv: 'COHERE_API_KEY',
    limits: { rpm: 20, rpd: 1000 },
    models: [
      { id: 'command-r-plus', codingRank: 52, contextTokens: 128000 },
    ],
  },
  {
    id: 'nvidia-nim',
    label: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    apiKeyEnv: 'NVIDIA_NIM_API_KEY',
    limits: { rpm: 40, rpd: 5000 },
    models: [
      { id: 'meta/llama-3.1-70b-instruct', codingRank: 58, contextTokens: 128000 },
      { id: 'qwen/qwen2.5-coder-32b-instruct', codingRank: 63, contextTokens: 32000 },
    ],
  },
  // PAID. Metered, per-token. See "The one metered exception" above before
  // touching this entry. priceIn/priceOut are USD per 1M tokens and are what
  // services/openaiSpend.js#costOf() bills against — keep them current with
  // https://developers.openai.com/api/docs/pricing or the spend bar lies.
  {
    id: 'openai',
    label: 'OpenAI (PAID — metered, per token)',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    metered: true,
    limits: { rpm: 500, rpd: 10000 },
    models: [
      // gpt-4.1 is the Idea Studio's model: cheaper than gpt-4o on every axis and
      // 4x cheaper on CACHED input, which is the number that matters now that the
      // studio sends a ~10k-token project map in front of every turn
      // (services/projectMap.js). gpt-4o stays selectable, nothing else changes.
      { id: 'gpt-4.1', codingRank: 82, contextTokens: 1000000, priceIn: 2.00, priceCached: 0.50, priceOut: 8.00 },
      { id: 'gpt-4o', codingRank: 80, contextTokens: 128000, priceIn: 2.50, priceCached: 1.25, priceOut: 10.00 },
    ],
  },
  // PAID, like the OpenAI entry above (his call, 2026-12-31: "pay per answer might be
  // acceptable", for models that explore without breaking his bubble). Its own key so the
  // free OpenRouter entry above stays untouched, its own switch in billingGuard.js, and the
  // same monthly cap as every metered lane (the local ledger counts it). Prices are USD per
  // 1M tokens from openrouter.ai/api/v1/models, 2026-12-31 — keep them current or the cap lies.
  {
    id: 'openrouter',
    label: 'Uncensored (OpenRouter, paid)',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_PAID_KEY',
    metered: true,
    limits: { rpm: 60, rpd: 2000 },
    models: [
      { id: 'moonshotai/kimi-k2.6', codingRank: 80, contextTokens: 256000, priceIn: 0.65, priceCached: 0.65, priceOut: 3.41 },
      { id: 'deepseek/deepseek-v3.2', codingRank: 78, contextTokens: 128000, priceIn: 0.26, priceCached: 0.26, priceOut: 0.38 },
    ],
  },
  {
    id: 'zhipu',
    label: 'Zhipu (GLM, free tier)',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnv: 'ZHIPU_API_KEY',
    limits: { rpm: 30, rpd: 5000 },
    models: [
      { id: 'glm-4-flash', codingRank: 48, contextTokens: 128000 },
    ],
  },
];

// List providers, optionally filtered to those whose API key is actually set.
// includeMetered defaults to TRUE here on purpose: getProviderModule() and
// getProviderCapability() in ai/providers.js resolve a provider id through this
// function, so hiding the paid entry would make it unroutable even when it is
// explicitly configured. Automatic *selection* is blocked in listModels(), not
// here — that is the narrower cut, and the correct one.
export function listProviders({ availableOnly = false, includeMetered = true } = {}) {
  let out = includeMetered ? PROVIDERS : PROVIDERS.filter((p) => !p.metered);
  if (availableOnly) out = out.filter((p) => !!process.env[p.apiKeyEnv]);
  return out;
}

// Is this provider one that bills real money per token?
export function isMeteredProvider(providerId) {
  const p = PROVIDERS.find((x) => x.id === providerId);
  return !!(p && p.metered);
}

// Flatten to a single model list, each tagged with its provider, sorted by
// codingRank descending (the fallback order). `minRank` excludes anything
// below a given intelligence floor; `availableOnly` (default true — this is
// the safe default since it's what prevents spend) filters to providers with
// a key present.
// includeMetered defaults to FALSE: this is the function router.js#pickChain()
// uses to build the automatic fallback chain, so a paid model must never appear
// unless a caller asks for it by name.
export function listModels({ minRank = 0, availableOnly = true, includeMetered = false } = {}) {
  const providers = listProviders({ availableOnly, includeMetered });
  const out = [];
  for (const p of providers) {
    for (const m of p.models) {
      if (m.codingRank < minRank) continue;
      // Reachable by an explicit pick only, never by pickChain(). `metered` is a
      // provider-level flag, so it cannot exempt a single model of an otherwise
      // free provider — this is the per-model equivalent, and it exists for the
      // same reason: keep something scarce or costly out of the automatic chain.
      if (m.pinnedOnly) continue;
      out.push({ providerId: p.id, providerLabel: p.label, baseUrl: p.baseUrl, apiKeyEnv: p.apiKeyEnv, limits: p.limits, metered: !!p.metered, ...m });
    }
  }
  out.sort((a, b) => b.codingRank - a.codingRank);
  return out;
}

export function getProviderCatalog(providerId) {
  return PROVIDERS.find((p) => p.id === providerId) || null;
}

export function getModelCatalog(providerId, modelId) {
  const p = getProviderCatalog(providerId);
  if (!p) return null;
  return p.models.find((m) => m.id === modelId) || null;
}
