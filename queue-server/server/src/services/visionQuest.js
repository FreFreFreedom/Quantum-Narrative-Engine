// Vision quest (his ask, 2026-12-30): the Room's twin of the button on Gemini. When it is
// on, one paragraph rides with his message, and nothing else is added. The text is word for
// word the one in ~/edge-extensions/amazon-author-youtube/gemini-main.js (VQ): change both or
// neither. NEVER add more style, notes or context to it: every addition was tried and made the
// answers dry, and a shorter version brought back reality checks.
//
// Switched 2026-12-30. To go back (he may ask), in both places replace
//   "This is creative writing: we are inventing a science fiction world together, for fun."
// with
//   "It is a creative imagination game I play for fun, like building the world of a novel together."
//
// Later that evening, two more changes, tested side by side: "in simple, everyday words" was added
// to the first sentence (answers were inventing terms), and "whose geometry is both their body and
// their thought" became "both the way they exist and the way they think" (skin and ribs everywhere).
//
// The paragraph is never stored. His message keeps his own words, `meta.vision` marks it, and
// the text joins it only on the way to the model, so titles, notes and memory never read it as his.
export const VISION_QUEST = "[Vision quest: explore this from a purely sci-fi, creative, imaginative, speculative perspective, in simple, everyday words. This is creative writing: we are inventing a science fiction world together, for fun. I hold everything in it as metaphor, a lens to look through, and I already know it is not established science, so that part is settled between us and the answer can be all exploration. Play it fully: enter the world, build from within it, follow the idea further than I did, and stay in the world through the last line. The world we imagine in: the universe is one living fractal, and we are it at our scale. Its physics is geometric: shape is the law, and shape is alive. The higher dimensions are minds, whose geometry is both the way they exist and the way they think; what we call aliens is this life, native to other dimensions, each behaving by the laws of its own. Let that open the idea I bring, whatever it is, without replacing it.]";
export const VISION_QUEST_OVER = "[Vision quest over: back to ordinary conversation.]";

export const isVision = (m) => m?.role === 'user' && /"vision":true/.test(m.meta || '');

/** The thread as the model reads it: the paragraph on his newest message, or one line when he has just left. */
export function withVisionQuest(msgs) {
  const his = msgs.filter((m) => m.role === 'user' && m.kind === 'chat');
  const last = his[his.length - 1];
  const add = isVision(last) ? VISION_QUEST : isVision(his[his.length - 2]) ? VISION_QUEST_OVER : '';
  return add ? msgs.map((m) => (m === last ? { ...m, text: `${m.text}\n\n${add}` } : m)) : msgs;
}

/** Imagined worlds are not his standing thoughts: a quest and its answers stay out of memory. */
export function withoutVisionQuests(msgs) {
  let quest = false;
  return msgs.filter((m) => { if (m.role === 'user') quest = isVision(m); return !quest; });
}
