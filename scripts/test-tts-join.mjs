// A passage's clips joined into one playable stream (issue 97). A speech
// server that answers in WAV whatever format was asked for used to leave
// the table hearing only the first clip: every clip carried its own RIFF
// header and players stopped at the end of the first one.
import assert from "node:assert/strict";
import { register } from "node:module";

register("./lib/register-alias.mjs", import.meta.url);

const { clipFormat, joinSpeechClips, liveSpeechBytes, wavParts } = await import("../src/lib/tts-join.ts");

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
}

// A WAV as the speech server writes one: 24 kHz, 16-bit, mono.
function wav(samples, { sampleRate = 24_000, channels = 1 } = {}) {
  const data = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    data.writeInt16LE((index % 100) - 50, index * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([header, data]));
}

const mp3 = (text) => new Uint8Array(Buffer.concat([Buffer.from("ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0000"), Buffer.from(text)]));

test("a clip says which kind it is", () => {
  assert.equal(clipFormat(wav(10)), "wav");
  assert.equal(clipFormat(mp3("frames")), "other");
  assert.equal(clipFormat(new Uint8Array()), "other");
});

test("a WAV clip is taken apart into its format and its samples", () => {
  const parts = wavParts(wav(100));
  assert.equal(parts.fmt.length, 16);
  assert.equal(parts.data.length, 200, "the samples, without the header");
  assert.equal(wavParts(mp3("frames")), null);
});

test("WAV clips join into one WAV of the whole passage", () => {
  const clips = [wav(100), wav(250), wav(75)];
  const { audio, format, rewrapped } = joinSpeechClips(clips);
  assert.equal(format, "wav");
  assert.equal(rewrapped, true);
  // One header, not three: the file used to hold a RIFF per clip and
  // players stopped at the end of the first.
  assert.equal([...audio].filter((_, at) => audio.toString("latin1", at, at + 4) === "RIFF").length, 1);
  assert.equal(audio.toString("latin1", 0, 4), "RIFF");
  assert.equal(audio.readUInt32LE(40), (100 + 250 + 75) * 2, "the data chunk is every clip's samples");
  assert.equal(audio.readUInt32LE(4), 36 + (100 + 250 + 75) * 2, "and the RIFF size agrees with it");
  assert.equal(audio.length, 44 + (100 + 250 + 75) * 2, "nothing of the samples is lost or added");
  // The samples themselves are the clips' own, in order and untouched.
  assert.deepEqual([...audio.subarray(44, 44 + 200)], [...Buffer.from(wavParts(clips[0]).data)]);
  assert.deepEqual([...audio.subarray(44 + 200, 44 + 200 + 500)], [...Buffer.from(wavParts(clips[1]).data)]);
});

test("one clip is left exactly as it came", () => {
  const only = wav(100);
  assert.deepEqual([...joinSpeechClips([only]).audio], [...only], "a passage of one clip is already playable");
  assert.equal(joinSpeechClips([]).audio.length, 0);
});

test("clips that are not WAV run together as before", () => {
  const { audio, rewrapped } = joinSpeechClips([mp3("one"), mp3("two")]);
  assert.equal(rewrapped, false, "MPEG frames concatenate cleanly on their own");
  assert.equal(audio.length, mp3("one").length + mp3("two").length);
});

test("clips that disagree about the samples are not joined", () => {
  // Re-wrapping these under one header would play the second at the wrong
  // speed, which is worse than the truncation it fixes.
  const { rewrapped } = joinSpeechClips([wav(100), wav(100, { sampleRate: 16_000 })]);
  assert.equal(rewrapped, false);
  assert.equal(joinSpeechClips([wav(100), mp3("frames")]).rewrapped, false, "a mixed passage is left alone");
});

test("a live passage opens with a header of unknown length", () => {
  const first = liveSpeechBytes(wav(100), 0);
  assert.equal(first.toString("latin1", 0, 4), "RIFF");
  assert.equal(first.readUInt32LE(4), 0xffffffff, "the length is not known until the last clip exists");
  assert.equal(first.readUInt32LE(40), 0xffffffff);
  assert.equal(first.length, 44 + 200, "the header and the first clip's samples");
  const later = liveSpeechBytes(wav(250), 1);
  assert.equal(later.length, 500, "every clip after it is samples alone");
  assert.equal(later.toString("latin1", 0, 4) === "RIFF", false);
  // A clip the stream cannot take apart goes as it came, whichever it is.
  assert.deepEqual([...liveSpeechBytes(mp3("frames"), 1)], [...mp3("frames")]);
});

console.log(`test-tts-join: ${passed} passed`);
