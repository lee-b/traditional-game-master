// Joining a passage's clips into one stream the table can play (issue 97).
//
// A passage is rendered as several clips — prose in the narrator's voice,
// each speaker's lines in their own (src/lib/tts-segments.ts) — and the
// table is given one address to play. The renderer used to join them by
// concatenating the bytes outright, on the assumption that a clip is bare
// MPEG frames, which do run together cleanly.
//
// A speech server is under no obligation to send MP3. The one this was
// found on (audiocpp) answers every request with a WAV whatever
// `response_format` asks for, and concatenated WAVs are not a playable
// file: each clip carries its own RIFF header, and a player reads the
// first one, believes the passage is as long as that header says, and
// stops at the end of clip 1 — cleanly, with no error to report. A table
// with character voices heard the opening sentence of prose and nothing
// after it, because every later clip was a speaker's line (and nothing
// said so: the render had succeeded).
//
// So the clips are joined by what they actually are. WAV clips become one
// WAV: the samples run together under a single corrected header, which is
// exact and lossless because every clip of a passage comes from the same
// server, model and format. Anything else is concatenated as before, which
// is right for MPEG frames and is no worse than it was for the rest.
//
// Pure, so scripts/test-tts-join.mjs checks it without a speech server.

// A WAV being streamed cannot say how long it is: the last clip has not been
// rendered yet. Players read this as "until the connection closes", which is
// what the live narration route wants (src/lib/tts-render.ts).
const UNKNOWN_LENGTH = 0xffffffff;

function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

export type ClipFormat = "wav" | "other";

export function clipFormat(clip: Uint8Array): ClipFormat {
  return clip.length >= 12 && tag(clip, 0) === "RIFF" && tag(clip, 8) === "WAVE" ? "wav" : "other";
}

// A WAV clip's format chunk and its samples, or null when it is not a WAV
// this can take apart. The format chunk is kept as written rather than
// re-made from its fields, so a server that adds to it (an extensible
// header, say) is passed through untouched.
export function wavParts(clip: Uint8Array): { fmt: Uint8Array; data: Uint8Array } | null {
  if (clipFormat(clip) !== "wav") {
    return null;
  }
  const view = new DataView(clip.buffer, clip.byteOffset, clip.byteLength);
  let fmt: Uint8Array | null = null;
  let offset = 12;
  while (offset + 8 <= clip.length) {
    const id = tag(clip, offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (body + size > clip.length) {
        return null;
      }
      fmt = clip.subarray(body, body + size);
    } else if (id === "data") {
      // A clip written as it was streamed may say its data runs to the end
      // of the file, or further; what is really there is what counts.
      const end = size === 0 || size === UNKNOWN_LENGTH ? clip.length : Math.min(clip.length, body + size);
      return fmt ? { fmt, data: clip.subarray(body, end) } : null;
    }
    // Chunks are padded to an even length.
    offset = body + size + (size % 2);
  }
  return null;
}

function wavHeader(fmt: Uint8Array, dataBytes: number): Uint8Array {
  const header = new Uint8Array(20 + fmt.length);
  const view = new DataView(header.buffer);
  const write = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  const riff = dataBytes === UNKNOWN_LENGTH ? UNKNOWN_LENGTH : 4 + 8 + fmt.length + 8 + dataBytes;
  write(0, "RIFF");
  view.setUint32(4, riff, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, fmt.length, true);
  header.set(fmt, 20);
  return header;
}

function dataChunk(dataBytes: number): Uint8Array {
  const chunk = new Uint8Array(8);
  const view = new DataView(chunk.buffer);
  for (let index = 0; index < 4; index += 1) {
    view.setUint8(index, "data".charCodeAt(index));
  }
  view.setUint32(4, dataBytes, true);
  return chunk;
}

function sameFormat(parts: Array<{ fmt: Uint8Array }>): boolean {
  const [first] = parts;
  return parts.every(
    (part) => part.fmt.length === first.fmt.length && part.fmt.every((byte, index) => byte === first.fmt[index]),
  );
}

export type JoinedSpeech = {
  audio: Buffer;
  format: ClipFormat;
  // False when the clips had to be run together as they came, which is
  // right for MPEG frames and all that can be done for a container this
  // does not know.
  rewrapped: boolean;
};

// A passage's clips as the one stream its address serves.
export function joinSpeechClips(clips: ReadonlyArray<Uint8Array>): JoinedSpeech {
  if (clips.length <= 1) {
    return { audio: Buffer.concat(clips.map((clip) => Buffer.from(clip))), format: clipFormat(clips[0] ?? new Uint8Array()), rewrapped: false };
  }
  const parts = clips.map(wavParts);
  const wav = parts.filter((part) => part !== null);
  if (wav.length !== clips.length || !sameFormat(wav)) {
    // Not every clip is a WAV this understands, or they disagree about the
    // samples: joining them would make something worse than either.
    return { audio: Buffer.concat(clips.map((clip) => Buffer.from(clip))), format: clipFormat(clips[0]), rewrapped: false };
  }
  const dataBytes = wav.reduce((total, part) => total + part.data.length, 0);
  return {
    audio: Buffer.concat([
      Buffer.from(wavHeader(wav[0].fmt, dataBytes)),
      Buffer.from(dataChunk(dataBytes)),
      ...wav.map((part) => Buffer.from(part.data)),
    ]),
    format: "wav",
    rewrapped: true,
  };
}

// What the live narration route sends for a clip as it lands: the passage is
// still being rendered, so its length is not yet known. The first WAV clip
// opens the stream with a header of unknown length and its own samples;
// every clip after it is samples alone. A clip of any other kind goes as it
// came.
//
// WAV has no way to say "length unknown", so the header claims the largest
// it can and the stream ends when the connection does. Both engines play
// every sample that way (checked against Chromium and Firefox); Firefox
// also believes the passage is as long as the claim until the stream
// closes, which nothing reads — narration shows no scrubber and no
// duration, and `ended` still fires at the end, which is what hands the
// table its next passage (src/app/campaigns/[campaignId]/useNarrationAudio.ts).
export function liveSpeechBytes(clip: Uint8Array, index: number): Buffer {
  const parts = wavParts(clip);
  if (!parts) {
    return Buffer.from(clip);
  }
  if (index > 0) {
    return Buffer.from(parts.data);
  }
  return Buffer.concat([
    Buffer.from(wavHeader(parts.fmt, UNKNOWN_LENGTH)),
    Buffer.from(dataChunk(UNKNOWN_LENGTH)),
    Buffer.from(parts.data),
  ]);
}
