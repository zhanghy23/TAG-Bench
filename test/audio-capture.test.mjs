import test from "node:test";
import assert from "node:assert/strict";
import { buildAudioMuxArgs } from "../src/audio-capture.mjs";

test("audio mux preserves replay video and pads captured Opus audio", () => {
  const args = buildAudioMuxArgs({
    visualPath: "visual.webm",
    audioPath: "audio.webm",
    outputPath: "replay.webm",
    audioOffsetMs: 275
  });

  assert.deepEqual(args.slice(args.indexOf("-map"), args.indexOf("-c:v")), [
    "-map", "0:v:0", "-map", "1:a:0"
  ]);
  assert.equal(args[args.indexOf("-itsoffset") + 1], "0.275");
  assert.equal(args[args.indexOf("-c:v") + 1], "copy");
  assert.equal(args[args.indexOf("-c:a") + 1], "libopus");
  assert.equal(args.includes("apad"), true);
  assert.equal(args.at(-1), "replay.webm");
});
