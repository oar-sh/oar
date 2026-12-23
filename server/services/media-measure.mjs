// What a file's first bytes say about audio and text that the magic-byte
// sniffer (mime-sniffer.mjs) does not tell: the media type of MP3, AAC (ADTS),
// OGG, FLAC, WebM/Matroska and WAV files, their length where the headers
// give it cheaply, and plain text (valid UTF-8 without a NUL byte).
//
// The pipeline file registry (pipeline-files.mjs) calls it after the image
// and magic-byte checks, so audio ports with a `mime` limit can be checked
// and `maxSeconds` is read against a measured length. Uploads keep their own
// sniffer: a text claim is not "corrected" there.
//
// Lengths, in seconds:
// - WAV: the data chunk's size over the byte rate.
// - FLAC: STREAMINFO's total samples over its sample rate.
// - MP3: a Xing/Info or VBRI header's frame count; else the audio bytes over
//   the first frame's bit rate, marked `secondsEstimated` (a constant bit
//   rate is assumed).
// - OGG (Vorbis, Opus): the last page's granule position over the rate.
// - WebM/Matroska: the Segment Info's Duration, where it is in the head.
// Anything else stays null: a length is never guessed past these.
//
// No dependency, no file system call of its own: reads past the head go
// through `readAt(offset, length)`, which the caller gives.

const ascii = (buffer, offset, length) => (buffer && buffer.length >= offset + length ? buffer.toString('latin1', offset, offset + length) : '');
const round3 = (value) => Math.round(value * 1000) / 1000;
// A length that rounds to 0 (a sub-millisecond or garbage header) is no length.
const seconds = (value) => {
  const rounded = Number.isFinite(value) ? round3(value) : 0;
  return rounded > 0 ? rounded : null;
};

function safeRead(readAt, offset, length) {
  if (typeof readAt !== 'function' || !(offset >= 0) || !(length > 0)) return null;
  try {
    const buffer = readAt(offset, length);
    return Buffer.isBuffer(buffer) && buffer.length ? buffer : null;
  } catch {
    return null;
  }
}

// --- WAV -------------------------------------------------------------------

function wav(head, size) {
  if (ascii(head, 0, 4) !== 'RIFF' || ascii(head, 8, 4) !== 'WAVE') return null;
  let byteRate = 0;
  let at = 12;
  while (at + 8 <= head.length) {
    const id = ascii(head, at, 4);
    const length = head.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 20 <= head.length) byteRate = head.readUInt32LE(at + 16);
    if (id === 'data') {
      const start = at + 8;
      // A streamed file leaves the size at 0 or all ones: the rest of the file is the data then.
      const dataBytes = length > 0 && length !== 0xffffffff && start + length <= size ? length : Math.max(0, size - start);
      return { mime: 'audio/wav', seconds: byteRate > 0 ? seconds(dataBytes / byteRate) : null };
    }
    at += 8 + length + (length % 2);
  }
  return { mime: 'audio/wav', seconds: null };
}

// --- FLAC ------------------------------------------------------------------

function flac(head) {
  if (ascii(head, 0, 4) !== 'fLaC') return null;
  // The first metadata block is STREAMINFO (type 0, 34 bytes) by the format's rule.
  if (head.length < 8 + 18 || (head[4] & 0x7f) !== 0) return { mime: 'audio/flac', seconds: null };
  const b = head;
  const sampleRate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  const totalSamples = (b[21] & 0x0f) * 2 ** 32 + b.readUInt32BE(22);
  return { mime: 'audio/flac', seconds: sampleRate > 0 && totalSamples > 0 ? seconds(totalSamples / sampleRate) : null };
}

// --- MPEG audio (MP3) and ADTS (AAC) ----------------------------------------

const MPEG_BITRATES = {
  // [version 1 | 2] -> layer -> kbit/s by index
  1: { 1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], 2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], 3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] },
  2: { 1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], 3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] },
};
const MPEG_RATES = [44100, 48000, 32000];

/** An MPEG audio frame header at `at`: { version, layer, bitrate, sampleRate, channels, length, samples } or null. */
export function mpegFrameAt(buffer, at) {
  if (!buffer || at + 4 > buffer.length || buffer[at] !== 0xff || (buffer[at + 1] & 0xe0) !== 0xe0) return null;
  const versionBits = (buffer[at + 1] >> 3) & 3; // 0: 2.5, 2: 2, 3: 1
  const layerBits = (buffer[at + 1] >> 1) & 3; // 1: III, 2: II, 3: I
  const bitrateIndex = buffer[at + 2] >> 4;
  const rateIndex = (buffer[at + 2] >> 2) & 3;
  if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const version = versionBits === 3 ? 1 : 2;
  const layer = 4 - layerBits;
  const bitrate = MPEG_BITRATES[version][layer][bitrateIndex] * 1000;
  const sampleRate = MPEG_RATES[rateIndex] / (versionBits === 3 ? 1 : versionBits === 2 ? 2 : 4);
  const padding = (buffer[at + 2] >> 1) & 1;
  const channels = (buffer[at + 3] >> 6) === 3 ? 1 : 2;
  let length;
  let samples;
  if (layer === 1) {
    length = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
    samples = 384;
  } else {
    const perFrame = layer === 3 && version === 2 ? 72 : 144;
    length = Math.floor((perFrame * bitrate) / sampleRate) + padding;
    samples = layer === 3 && version === 2 ? 576 : 1152;
  }
  return { version, layer, bitrate, sampleRate, channels, length, samples };
}

function adtsAt(buffer, at) {
  // 12 sync bits, layer 00; protection and profile bits free.
  return Boolean(buffer && at + 7 <= buffer.length && buffer[at] === 0xff && (buffer[at + 1] & 0xf6) === 0xf0);
}

function id3Length(head) {
  // ID3v2.2 to 2.4 only, with syncsafe size bytes: text starting "ID3" is no tag.
  if (ascii(head, 0, 3) !== 'ID3' || head.length < 10 || head[3] < 2 || head[3] > 4 || head[4] === 0xff) return 0;
  if (head[6] >= 0x80 || head[7] >= 0x80 || head[8] >= 0x80 || head[9] >= 0x80) return 0;
  const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
  return 10 + size + ((head[5] & 0x10) ? 10 : 0);
}

function mpegSeconds(buffer, frame, audioBytes) {
  // Xing/Info sits after the side information; VBRI 32 bytes after the header.
  const side = frame.version === 1 ? (frame.channels === 1 ? 17 : 32) : (frame.channels === 1 ? 9 : 17);
  const xing = 4 + side;
  const tag = ascii(buffer, xing, 4);
  if ((tag === 'Xing' || tag === 'Info') && buffer.length >= xing + 12 && (buffer.readUInt32BE(xing + 4) & 1)) {
    const frames = buffer.readUInt32BE(xing + 8);
    if (frames > 0) return { seconds: seconds((frames * frame.samples) / frame.sampleRate), estimated: false };
  }
  if (ascii(buffer, 36, 4) === 'VBRI' && buffer.length >= 36 + 18) {
    const frames = buffer.readUInt32BE(36 + 14);
    if (frames > 0) return { seconds: seconds((frames * frame.samples) / frame.sampleRate), estimated: false };
  }
  const value = seconds((audioBytes * 8) / frame.bitrate);
  return { seconds: value, estimated: value !== null };
}

function mpeg(head, size, readAt) {
  const tagged = id3Length(head);
  if (!tagged && !(head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return null;
  let buffer = head;
  let base = 0;
  if (tagged) {
    // A cover picture can push the first frame past the head: one more small read.
    if (tagged + 4 > head.length) {
      buffer = safeRead(readAt, tagged, 4096);
      base = tagged;
      if (!buffer) return { mime: 'audio/mpeg', seconds: null };
    }
  }
  const at = tagged - base;
  const frameBuffer = at > 0 ? buffer.subarray(at) : buffer;
  const frame = mpegFrameAt(frameBuffer, 0);
  if (!frame) {
    if (adtsAt(frameBuffer, 0)) return { mime: 'audio/aac', seconds: null };
    // An ID3 tag alone is taken as MP3, its common carrier; a bare sync without a frame is nothing.
    return tagged ? { mime: 'audio/mpeg', seconds: null } : null;
  }
  // Without a tag, a second frame where the first ends, when the head reaches it: two bytes of 0xFF are no MP3.
  if (!tagged && frame.length + 4 <= frameBuffer.length && !mpegFrameAt(frameBuffer, frame.length)) return null;
  const length = mpegSeconds(frameBuffer, frame, Math.max(0, size - tagged));
  return { mime: 'audio/mpeg', seconds: length.seconds, ...(length.estimated ? { secondsEstimated: true } : {}) };
}

// --- OGG -------------------------------------------------------------------

/** A page header at `at`: capture pattern, stream structure version 0, only the three known header-type flags. */
const oggPageAt = (buffer, at) => at >= 0 && at + 27 <= buffer.length && ascii(buffer, at, 4) === 'OggS' && buffer[at + 4] === 0 && (buffer[at + 5] & 0xf8) === 0;

function ogg(head, size, readAt) {
  if (!oggPageAt(head, 0)) return null;
  const segments = head[26];
  const packet = 27 + segments;
  let mime = 'audio/ogg';
  let rate = 0;
  let preSkip = 0;
  if (ascii(head, packet, 7) === '\x01vorbis' && head.length >= packet + 16) {
    rate = head.readUInt32LE(packet + 12);
  } else if (ascii(head, packet, 8) === 'OpusHead' && head.length >= packet + 12) {
    rate = 48000;
    preSkip = head.readUInt16LE(packet + 10);
  } else if (ascii(head, packet, 7) === '\x80theora') {
    mime = 'video/ogg';
  }
  if (!rate) return { mime, seconds: null };
  const tailLength = Math.min(size, 65536);
  const tail = size <= head.length ? head : safeRead(readAt, size - tailLength, tailLength);
  if (!tail) return { mime, seconds: null };
  // The last real page header: an "OggS" inside a packet's payload rarely passes the header checks.
  let last = tail.lastIndexOf('OggS', tail.length - 27, 'latin1');
  while (last >= 0 && !oggPageAt(tail, last)) last = last > 0 ? tail.lastIndexOf('OggS', last - 1, 'latin1') : -1;
  if (last < 0) return { mime, seconds: null };
  const granule = Number(tail.readBigUInt64LE(last + 6));
  // All ones (no packet ends on that page) or past a safe integer: no length.
  if (!Number.isSafeInteger(granule) || granule <= preSkip) return { mime, seconds: null };
  return { mime, seconds: seconds((granule - preSkip) / rate) };
}

// --- WebM / Matroska -------------------------------------------------------

function ebml(head) {
  if (!(head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3)) return null;
  const docType = head.indexOf(Buffer.from([0x42, 0x82]), 4);
  const webm = docType > 0 && head.indexOf('webm', docType, 'latin1') === docType + 3;
  // TrackType elements (0x83, one byte long): 1 video, 2 audio.
  const video = head.indexOf(Buffer.from([0x83, 0x81, 0x01])) >= 0;
  const audio = head.indexOf(Buffer.from([0x83, 0x81, 0x02])) >= 0;
  const kind = audio && !video ? 'audio' : 'video';
  const mime = webm ? `${kind}/webm` : `${kind}/x-matroska`;
  // Duration (0x4489) as a float in TimecodeScale units (0x2AD7B1, default 1 ms).
  let scale = 1e6;
  const scaleAt = head.indexOf(Buffer.from([0x2a, 0xd7, 0xb1]));
  if (scaleAt >= 0 && scaleAt + 4 <= head.length) {
    const width = head[scaleAt + 3] & 0x0f;
    if ((head[scaleAt + 3] & 0xf0) === 0x80 && width >= 1 && width <= 6 && scaleAt + 4 + width <= head.length) scale = head.readUIntBE(scaleAt + 4, width);
  }
  let value = null;
  const durationAt = head.indexOf(Buffer.from([0x44, 0x89]));
  if (durationAt >= 0) {
    const width = head[durationAt + 2];
    if (width === 0x84 && durationAt + 7 <= head.length) value = head.readFloatBE(durationAt + 3);
    else if (width === 0x88 && durationAt + 11 <= head.length) value = head.readDoubleBE(durationAt + 3);
  }
  return { mime, seconds: value === null ? null : seconds((value * scale) / 1e9) };
}

/**
 * The audio (or audio container) a file's head shows: `{ mime, seconds,
 * secondsEstimated? }`, or null. `size` is the file's size; `readAt(offset,
 * length)` reads more of it (OGG's last page, a first MP3 frame past a big
 * ID3 tag), synchronously; without it those lengths stay null.
 */
export function sniffAudio(head, { size = head?.length || 0, readAt = null } = {}) {
  if (!Buffer.isBuffer(head) || head.length < 4) return null;
  return wav(head, size) || flac(head) || ogg(head, size, readAt) || ebml(head) || mpeg(head, size, readAt)
    || (adtsAt(head, 0) ? { mime: 'audio/aac', seconds: null } : null);
}

/**
 * 'text/plain' for a head that is valid UTF-8 without a NUL byte, else ''.
 * `truncated`: the head is the file's start only, so a character cut at its
 * end is not counted against it. An empty file is not text.
 */
export function sniffText(head, { truncated = false } = {}) {
  if (!Buffer.isBuffer(head) || !head.length || head.includes(0)) return '';
  let bytes = head;
  if (truncated) {
    // Drop a last character the read cut in two (at most three bytes of it).
    let cut = bytes.length;
    for (let back = 1; back <= 3 && back <= bytes.length; back += 1) {
      const byte = bytes[bytes.length - back];
      if ((byte & 0xc0) === 0x80) continue;
      if (byte >= 0xc0) {
        const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
        if (need > back) cut = bytes.length - back;
      }
      break;
    }
    bytes = bytes.subarray(0, cut);
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'text/plain';
  } catch {
    return '';
  }
}
