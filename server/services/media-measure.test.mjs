import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { mpegFrameAt, sniffAudio, sniffText } from './media-measure.mjs';
import { inspectFile, measureHead } from './pipeline-files.mjs';

// --- small fixtures, built byte by byte -------------------------------------

function wavBytes({ seconds = 2, rate = 8000, channels = 1, bits = 16 } = {}) {
  const byteRate = rate * channels * (bits / 8);
  const data = Buffer.alloc(Math.round(byteRate * seconds));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(byteRate, 28);
  head.writeUInt16LE(channels * (bits / 8), 32);
  head.writeUInt16LE(bits, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function flacBytes({ rate = 44100, samples = 44100 * 3 } = {}) {
  const b = Buffer.alloc(8 + 34);
  b.write('fLaC', 0, 'latin1');
  b[4] = 0x80; // last block, STREAMINFO
  b.writeUIntBE(34, 5, 3);
  // sample rate (20 bits), channels-1 (3), bps-1 (5), total samples (36)
  b[18] = (rate >> 12) & 0xff;
  b[19] = (rate >> 4) & 0xff;
  b[20] = ((rate & 0x0f) << 4) | (1 << 1) | 0; // 2 channels, bps high bit 0
  b[21] = (15 << 4) | Math.floor(samples / 2 ** 32); // bps-1 low bits, samples high
  b.writeUInt32BE(samples % 2 ** 32, 22);
  return b;
}

function oggPage(granule, packet) {
  const head = Buffer.alloc(27 + 1);
  head.write('OggS', 0, 'latin1');
  head.writeBigUInt64LE(BigInt(granule), 6);
  head[26] = 1;
  head[27] = packet.length;
  return Buffer.concat([head, packet]);
}

function vorbisBytes({ rate = 22050, seconds = 4 } = {}) {
  const id = Buffer.alloc(30);
  id.write('\x01vorbis', 0, 'latin1');
  id.writeUInt32LE(rate, 12);
  return Buffer.concat([oggPage(0, id), Buffer.alloc(200), oggPage(rate * seconds, Buffer.from('x'))]);
}

function opusBytes({ preSkip = 312, seconds = 1.5 } = {}) {
  const id = Buffer.alloc(19);
  id.write('OpusHead', 0, 'latin1');
  id[8] = 1;
  id.writeUInt16LE(preSkip, 10);
  return Buffer.concat([oggPage(0, id), oggPage(48000 * seconds + preSkip, Buffer.from('y'))]);
}

// MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, stereo: FF FB 90 00; 417 bytes a frame.
const MP3_HEADER = [0xff, 0xfb, 0x90, 0x00];
function mp3Frames(count) {
  const frame = Buffer.alloc(417);
  Buffer.from(MP3_HEADER).copy(frame, 0);
  return Buffer.concat(Array.from({ length: count }, () => frame));
}

function mp3Xing(frames) {
  const first = Buffer.alloc(417);
  Buffer.from(MP3_HEADER).copy(first, 0);
  first.write('Xing', 4 + 32, 'latin1');
  first.writeUInt32BE(1, 4 + 32 + 4);
  first.writeUInt32BE(frames, 4 + 32 + 8);
  return Buffer.concat([first, mp3Frames(3)]);
}

function id3(size) {
  const tag = Buffer.alloc(10 + size);
  tag.write('ID3', 0, 'latin1');
  tag[3] = 4;
  tag[6] = (size >> 21) & 0x7f;
  tag[7] = (size >> 14) & 0x7f;
  tag[8] = (size >> 7) & 0x7f;
  tag[9] = size & 0x7f;
  return tag;
}

function webmBytes({ audio = true, video = false, durationMs = 2500 } = {}) {
  const parts = [
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x88, 0x42, 0x82, 0x84]), Buffer.from('webm', 'latin1'),
    Buffer.from([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]), // TimecodeScale 1,000,000
  ];
  const duration = Buffer.alloc(7);
  duration[0] = 0x44; duration[1] = 0x89; duration[2] = 0x84;
  duration.writeFloatBE(durationMs, 3);
  parts.push(duration);
  if (video) parts.push(Buffer.from([0x83, 0x81, 0x01]));
  if (audio) parts.push(Buffer.from([0x83, 0x81, 0x02]));
  return Buffer.concat(parts);
}

const readerOf = (bytes) => (offset, length) => bytes.subarray(offset, offset + length);

// --- tests --------------------------------------------------------------------

test('WAV: media type and length from the data chunk', () => {
  const bytes = wavBytes({ seconds: 2 });
  assert.deepEqual(sniffAudio(bytes, { size: bytes.length }), { mime: 'audio/wav', seconds: 2 });
});

test('FLAC: STREAMINFO gives the length', () => {
  const bytes = flacBytes({ rate: 44100, samples: 44100 * 3 });
  assert.deepEqual(sniffAudio(bytes), { mime: 'audio/flac', seconds: 3 });
});

test('OGG Vorbis and Opus: the last granule position over the rate', () => {
  const vorbis = vorbisBytes({ rate: 22050, seconds: 4 });
  assert.deepEqual(sniffAudio(vorbis, { size: vorbis.length, readAt: readerOf(vorbis) }), { mime: 'audio/ogg', seconds: 4 });
  const opus = opusBytes({ preSkip: 312, seconds: 1.5 });
  assert.deepEqual(sniffAudio(opus, { size: opus.length, readAt: readerOf(opus) }), { mime: 'audio/ogg', seconds: 1.5 });
  // Only the head and no way to read the end: the type, no length.
  const head = vorbis.subarray(0, 60);
  assert.deepEqual(sniffAudio(head, { size: vorbis.length }), { mime: 'audio/ogg', seconds: null });
});

test('MP3: a Xing frame count is exact, a bare stream is an estimate from the bit rate', () => {
  const frame = mpegFrameAt(Buffer.from(MP3_HEADER), 0);
  assert.equal(frame.bitrate, 128000);
  assert.equal(frame.sampleRate, 44100);
  assert.equal(frame.length, 417);
  const xing = mp3Xing(1000);
  assert.deepEqual(sniffAudio(xing, { size: xing.length }), { mime: 'audio/mpeg', seconds: Math.round((1000 * 1152 / 44100) * 1000) / 1000 });
  const bare = mp3Frames(10);
  const got = sniffAudio(bare, { size: bare.length });
  assert.equal(got.mime, 'audio/mpeg');
  assert.equal(got.secondsEstimated, true);
  assert.equal(got.seconds, Math.round((bare.length * 8 / 128000) * 1000) / 1000);
});

test('MP3 behind an ID3 tag, also one longer than the head', () => {
  const small = Buffer.concat([id3(100), mp3Xing(50)]);
  assert.equal(sniffAudio(small, { size: small.length }).mime, 'audio/mpeg');
  const big = Buffer.concat([id3(70000), mp3Xing(50)]);
  const head = big.subarray(0, 65536);
  const got = sniffAudio(head, { size: big.length, readAt: readerOf(big) });
  assert.equal(got.mime, 'audio/mpeg');
  assert.equal(got.seconds, Math.round((50 * 1152 / 44100) * 1000) / 1000);
  // Without the extra read: still MP3, length unknown.
  assert.deepEqual(sniffAudio(head, { size: big.length }), { mime: 'audio/mpeg', seconds: null });
});

test('a lone 0xFF 0xFB is no MP3 when the next frame is not there', () => {
  const bytes = Buffer.alloc(1000, 0x41);
  Buffer.from(MP3_HEADER).copy(bytes, 0);
  assert.equal(sniffAudio(bytes), null);
});

test('AAC in ADTS frames', () => {
  const bytes = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0, 0, 0]);
  assert.deepEqual(sniffAudio(bytes), { mime: 'audio/aac', seconds: null });
});

test('WebM: audio only, with video, and the Duration', () => {
  assert.deepEqual(sniffAudio(webmBytes({ audio: true })), { mime: 'audio/webm', seconds: 2.5 });
  assert.equal(sniffAudio(webmBytes({ audio: true, video: true })).mime, 'video/webm');
});

test('text: valid UTF-8 without NUL; binary and a cut character', () => {
  assert.equal(sniffText(Buffer.from('Hello, wörld\n', 'utf8')), 'text/plain');
  assert.equal(sniffText(Buffer.from([0x48, 0x00, 0x49])), '');
  assert.equal(sniffText(Buffer.from([0xc3, 0x28])), '');
  assert.equal(sniffText(Buffer.alloc(0)), '');
  const cut = Buffer.from('ab€', 'utf8').subarray(0, 4); // the euro sign cut after its second byte
  assert.equal(sniffText(cut), '');
  assert.equal(sniffText(cut, { truncated: true }), 'text/plain');
});

test('measureHead: images and magic bytes first, audio length only with its own type', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
  assert.equal(measureHead(png).mime, 'image/png');
  assert.equal(measureHead(Buffer.from('%PDF-1.7\n')).mime, 'application/pdf');
  const wav = wavBytes({ seconds: 1 });
  assert.deepEqual(measureHead(wav), { mime: 'audio/wav', width: null, height: null, seconds: 1 });
  assert.equal(measureHead(Buffer.from('plain words')).mime, 'text/plain');
});

test('inspectFile measures an audio file on disk, OGG length from its last page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-measure-'));
  try {
    const file = path.join(dir, 'clip.ogg');
    const bytes = Buffer.concat([vorbisBytes({ rate: 16000, seconds: 3 }).subarray(0, 58), Buffer.alloc(80000), oggPage(16000 * 3, Buffer.from('z'))]);
    fs.writeFileSync(file, bytes);
    const seen = inspectFile(file, { roots: [dir] });
    assert.equal(seen.ok, true);
    assert.equal(seen.mime, 'audio/ogg');
    assert.equal(seen.seconds, 3);
    const notes = path.join(dir, 'notes.txt');
    fs.writeFileSync(notes, 'a line\n');
    assert.equal(inspectFile(notes, { roots: [dir] }).mime, 'text/plain');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('no prefix of a valid file makes a sniffer throw, and measureHead never throws', () => {
  const samples = {
    wav: wavBytes({ seconds: 0.01 }), flac: flacBytes(), ogg: opusBytes(), mp3: Buffer.concat([id3(20), mp3Xing(10)]), webm: webmBytes(),
  };
  for (const [name, bytes] of Object.entries(samples)) {
    for (let end = 0; end <= bytes.length; end += 1) {
      const head = bytes.subarray(0, end);
      assert.doesNotThrow(() => sniffAudio(head, { size: bytes.length, readAt: readerOf(bytes) }), `${name}, ${end} bytes`);
      assert.doesNotThrow(() => sniffAudio(head, { size: end, readAt: readerOf(head) }), `${name}, ${end} bytes alone`);
      assert.doesNotThrow(() => measureHead(head, { size: end }), `${name}, ${end} bytes measured`);
    }
  }
  // A WAV cut inside its fmt chunk, where the byte rate was read past the end.
  const wav = wavBytes();
  for (let end = 28; end < 32; end += 1) assert.deepEqual(sniffAudio(wav.subarray(0, end)), { mime: 'audio/wav', seconds: null });
  // A reader that throws is a read that found nothing.
  const vorbis = vorbisBytes();
  assert.deepEqual(measureHead(vorbis.subarray(0, 60), { size: vorbis.length, readAt: () => { throw new Error('gone'); } }).mime, 'audio/ogg');
});

test('text that starts like a tag or a page is text: ID3 needs version 2 to 4 and syncsafe sizes, OggS version 0', () => {
  for (const words of ['ID3 tags explained', 'ID3\x04\x01\x01é sizes not syncsafe', 'OggS is the capture pattern of every page, see the spec for more']) {
    const head = Buffer.from(words, 'utf8');
    assert.equal(sniffAudio(head), null, words);
    assert.equal(measureHead(head).mime, 'text/plain', words);
  }
  const v5 = id3(0); v5[3] = 5;
  assert.equal(sniffAudio(Buffer.concat([v5, Buffer.alloc(8)])), null);
  const tagged = Buffer.concat([id3(0), mp3Frames(2)]);
  assert.equal(sniffAudio(tagged, { size: tagged.length }).mime, 'audio/mpeg');
});

test('OGG: an "OggS" inside the last packet is not taken for the last page', () => {
  const id = Buffer.alloc(30);
  id.write('\x01vorbis', 0, 'latin1');
  id.writeUInt32LE(8000, 12);
  // The last page's payload holds "OggS" with a bad version byte and a huge granule after it.
  const fake = Buffer.alloc(40);
  fake.write('OggS', 0, 'latin1');
  fake[4] = 7;
  fake.writeBigUInt64LE(8000n * 999n, 6);
  const bytes = Buffer.concat([oggPage(0, id), oggPage(8000 * 3, fake)]);
  assert.deepEqual(sniffAudio(bytes, { size: bytes.length, readAt: readerOf(bytes) }), { mime: 'audio/ogg', seconds: 3 });
});

test('a length that rounds to 0 is no length, so a claimed one stays', async () => {
  // One MP3 frame at 320 kbit/s over a few bytes: under a millisecond.
  const frame = Buffer.from([0xff, 0xfb, 0xe0, 0x00]);
  assert.equal(sniffAudio(frame, { size: 4 })?.seconds ?? null, null);
  const vorbis = vorbisBytes({ rate: 22050, seconds: 0 });
  assert.equal(sniffAudio(vorbis, { size: vorbis.length, readAt: readerOf(vorbis) }).seconds, null);
  const { fileRefFromRow } = await import('./pipeline-files.mjs');
  assert.equal(fileRefFromRow({ path: 'a.mp3', seconds: 12 }, { id: 'f1', path: 'a.mp3', seconds: 0 }).seconds, 12);
  assert.equal(fileRefFromRow({ path: 'a.mp3', seconds: 12 }, { id: 'f1', path: 'a.mp3', seconds: 3.5 }).seconds, 3.5);
});
