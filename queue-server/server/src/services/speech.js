// Read aloud in the Room (his ask, 2026-12-06: "just like Gemini", only in the app).
// Gemini's own speech models on the Google AI Studio free key — no other engine, his
// call ("just gemini"). The browser asks for one stretch of text at a time and plays
// it while the next is made, so a long answer starts in a few seconds.
//
// Free allowance is per model and small, so a refusal moves to the next model and the
// refused one is rested until its limit resets. Three refusals = nothing left today.
//
// Measured 2026-12-06: the models read ANY instruction aloud ("Read this warmly: …"
// came back spoken), so only the text itself is sent. 3.8 models answer WAV; 2.5
// answers raw 24 kHz PCM, wrapped here so the browser always gets a WAV.

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts'];
// Warm and unhurried; the closest to the voice he chose for his Mac reader.
export const DEFAULT_VOICE = 'Sulafat';
const VOICES = new Set(['Sulafat', 'Achird', 'Aoede', 'Charon', 'Kore', 'Vindemiatrix', 'Gacrux', 'Schedar', 'Puck', 'Iapetus']);
const MAX_CHARS = 4000;

const restedUntil = new Map(); // model -> ms timestamp

// Google Cloud trial (2026-12-06): Chirp 3 HD — the same voices (Sulafat etc.) through
// Cloud Text-to-Speech, paid from the trial's credit (a trial account cannot charge; it
// just stops). Tried first; the free AI Studio key is the fallback. Measured: the Gemini
// models on Cloud TTS refuse a plain API key (they need aiplatform rights, and Google
// blocks service-account keys by default), Chirp 3 HD accepts one. 5000 bytes a request.
const CLOUD_TTS = 'https://texttospeech.googleapis.com/v1/text:synthesize';

// Each lane: where to send the same request body, and how to sign it.
async function lanes() {
  const out = [];
  const ck = process.env.GOOGLE_CLOUD_TTS_KEY;
  if (ck) out.push({ kind: 'chirp', model: 'chirp3-hd', url: CLOUD_TTS, headers: async () => ({ 'x-goog-api-key': ck }) });
  const key = process.env.GOOGLE_AI_STUDIO_API_KEY || process.env.GEMINI_API_KEY;
  if (key) for (const m of MODELS) out.push({ model: m, url: BASE + m + ':generateContent', headers: async () => ({ 'x-goog-api-key': key }) });
  return out;
}

function nextPacificMidnight(now = Date.now()) {
  // Google's daily free counts reset at midnight Pacific; 08:00 UTC is close enough
  // (an hour early in summer just means one wasted try).
  const d = new Date(now);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8);
  return t > now ? t : t + 86_400_000;
}

function restFor(model, err) {
  const details = Array.isArray(err?.details) ? err.details : [];
  const perDay = details.some((d) => (d.violations || []).some((v) => /PerDay/i.test(v.quotaId || '')));
  const retry = details.map((d) => d.retryDelay).find(Boolean);
  const secs = retry ? parseFloat(String(retry)) : 60;
  restedUntil.set(model, perDay ? nextPacificMidnight() : Date.now() + Math.max(10, secs || 60) * 1000);
}

// Markdown read aloud is noise: "hash hash", link addresses, asterisks.
export function speakableText(raw) {
  return String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+•]\s+/gm, '')
    .replace(/^\s*\|?[-:\s|]{3,}\|?\s*$/gm, ' ')
    .replace(/\|/g, ', ')
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/[*#]{2,}/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function wavFromPcm(pcm, rate = 24000, channels = 1, bits = 16) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * bits / 8, 28);
  h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

export async function speak({ text, voice } = {}) {
  const route = await lanes();
  if (!route.length) return { error: 'no_key' };
  const words = speakableText(text).slice(0, MAX_CHARS);
  if (!words) return { error: 'empty' };
  const voiceName = VOICES.has(voice) ? voice : DEFAULT_VOICE;
  const geminiBody = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: words }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
  });
  const chirpBody = JSON.stringify({ input: { text: words }, voice: { languageCode: 'en-US', name: 'en-US-Chirp3-HD-' + voiceName },
    audioConfig: { audioEncoding: 'MP3' } });
  let lastError = 'used_up';
  for (const { kind, model, url, headers } of route) {
    if ((restedUntil.get(model) || 0) > Date.now()) continue;
    if (kind === 'chirp' && Buffer.byteLength(words) > 4900) continue;
    const body = kind === 'chirp' ? chirpBody : geminiBody;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 120_000);
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(await headers()) }, body, signal: ctrl.signal,
      });
      clearTimeout(timer);
      const j = await r.json().catch(() => ({}));
      if (r.status === 429) { restFor(model, j.error); lastError = 'used_up'; continue; }
      if (!r.ok) { console.warn('[speech]', model, r.status, String(j.error?.message || '').slice(0, 160)); lastError = 'refused'; continue; }
      if (kind === 'chirp') {
        if (!j.audioContent) { lastError = 'refused'; continue; }
        return { audio: Buffer.from(j.audioContent, 'base64'), mime: 'audio/mpeg', model, voice: voiceName };
      }
      const part = (j.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
      if (!part) { lastError = 'refused'; continue; }
      const mime = String(part.inlineData.mimeType || '');
      let audio = Buffer.from(part.inlineData.data, 'base64');
      if (!/wav/i.test(mime)) {
        const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
        audio = wavFromPcm(audio, rate);
      }
      return { audio, mime: 'audio/wav', model, voice: voiceName };
    } catch (err) {
      console.warn('[speech]', model, err.message);
      lastError = 'unavailable';
    }
  }
  return { error: lastError };
}
