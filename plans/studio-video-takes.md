# Studio video takes — film yourself singing, export a Reel

**Status: DONE, 2026-12-16 (extension 2.1.218) — built on his go. Checked silently in headless Edge (valid 1080×1920 H.264 + AAC MP4; picture and sound within one frame); not yet used on his real camera.**

As built, differences from the plan: the file goes to plain `Downloads` (an `<a download>` from the page, no `downloads` permission); the AAC encoder's 2112-sample start delay is cancelled at export; the MP4 packer loads only when a video is made (`import()` of `vendor/mp4-muxer.mjs`, fallback `chrome.scripting` of `vendor/mp4-muxer.js`); videos live in their own IndexedDB `qneVideos` so the old `qneLayers` connection never blocks an upgrade.

## What he asked

He records himself singing in Photo Booth and posts it to Instagram and Facebook.
Photo Booth only hears the Apollo mic: the song in his headphones and the studio's
Voice sound are missing from the video. He wants the camera inside the YouTube Music
studio (Edge extension, `~/edge-extensions/amazon-author-youtube/ytmusic-lab.js`), so
one take gives a finished, postable video.

## The result

- A **🎥** toggle beside the record button. On: the camera starts and a small portrait
  preview sits in the studio (he watches himself, as in Photo Booth). Off: no camera,
  no cost.
- Every take recorded while it is on is also filmed: a bit, or a whole song (`+ Song`).
- A filmed voice lane gets a **⤓ Video** button: an MP4 lands in
  `Downloads/Studio/`, named after the song and the date.
- Format for both Instagram Reels and Facebook Reels: **vertical 9:16, 1080×1920,
  H.264 video + AAC audio, MP4.** Camera centre-cropped, not mirrored (what viewers see).
- Sound in the video = what he heard (song with its speed/pitch/reverb, earlier voices)
  + this take with its Voice sound (and Tune, if on). Takes stay raw in storage, as now.

## How (for the agent building it)

Speed rule in the extension's `CLAUDE.md` applies: nothing runs while 🎥 is off; old
copies close the camera in `window.__qneLabAudioOff`.

1. **Camera**: `getUserMedia({video})`, device picker beside the mic picker
   (`listDevices`), saved in `data.camera`. Preview = `<video>` element, CSS crop to 9:16.
2. **Filming a take**: `MediaStreamTrackProcessor` on the camera track → `VideoEncoder`
   (`avc1`, 1080×1920 after a centre-crop draw into an `OffscreenCanvas`, ~5 Mbps).
   Encode from `beginTake` to `finishTake`; keep the encoded chunks with their
   timestamps, mapped onto the take's clock (`rec.t0`, mctx time) via
   `mctx.getOutputTimestamp()` at start. Store the chunks in IndexedDB (new store
   `videos`, keyed by the layer id; DB version bump). Deleting a voice deletes its video.
   Fallback when WebCodecs H.264 is missing: `MediaRecorder` on the camera (webm), then
   the real-time re-record path in step 3b.
3. **What he heard**: when 🎥 is on, every take also records `rec.ref` (today only with
   Speaker out): `refHook()` already brings the song (post-effects, `qne-song-ref`) and
   the earlier voices (`vref`) into the recorder's second channel.
   a. **Export audio** in an `OfflineAudioContext`: `rec.ref` (shifted to the song
      timeline — see the open question) + the take (tuned buffer if Tune is on)
      through `buildChain()`, which already works on any context. Encode with
      `AudioEncoder` (`mp4a.40.2`), mux with the vendored **mp4-muxer** library
      (MIT, single file) → MP4 in seconds, no real-time pass, no sound played.
   b. Fallback: draw the webm into a canvas, play the rendered audio into a
      `MediaStreamDestination` (never the speakers), `MediaRecorder` to
      `video/mp4;codecs=avc1,mp4a.40.2`; takes as long as the song.
4. **Saving**: `chrome.downloads.download` (add the `downloads` permission) into
   `Studio/`. Background script does the call; the page sends a blob URL.
5. **Sync**: a nudge on the export (voice and picture together vs the song), remembered
   per mic+headphone pair like `syncLag`.

## Open questions

- **Song vs voice alignment in `rec.ref`.** The song reaches the recorder through a
  MediaStream hop from the page's audio context; that hop's delay is unknown, so the
  ref is late by `lag − hop`. Measure the hop once per session (cross-correlate the
  ref against the page's own tap with a click), or rely on the nudge. Decide while
  building; test silently (`qneLabSilent`, muted tab).
- Posting straight to Instagram/Facebook from the studio needs a Meta business
  account + app review — not planned; he uploads the file.
- Mirror option? Default unmirrored; add only if he asks.
