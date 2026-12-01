// Unit tests for the metadata engine. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const M = require('../meta.js');

const S = (name) => new Uint8Array(fs.readFileSync(path.join(__dirname, '..', 'samples', name)));
const MOTION = 'PXL_20261117_074215123.MP.jpg';
const ids = (rep) => rep.findings.map((f) => f.id);
const enc = (s) => new Uint8Array(Array.from(s, (c) => c.charCodeAt(0)));
const cat = (...parts) => { const n = parts.reduce((s, p) => s + p.length, 0); const o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
const be32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const le32 = (n) => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);

function exifTiffOf(jpeg) {
  // The TIFF block inside the first EXIF APP1 segment of a JPEG.
  for (let i = 2; i < jpeg.length - 10; i++) {
    if (jpeg[i] === 0xFF && jpeg[i + 1] === 0xE1 && String.fromCharCode(...jpeg.slice(i + 4, i + 8)) === 'Exif') {
      const len = (jpeg[i + 2] << 8) | jpeg[i + 3];
      return jpeg.slice(i + 10, i + 2 + len);
    }
  }
  throw new Error('no EXIF');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(b) { let c = 0xFFFFFFFF; for (const x of b) c = CRC_TABLE[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function pngChunk(type, data) { const td = cat(enc(type), data); return cat(be32(data.length), td, be32(crc32(td))); }

test('motion photo sample: every hidden detail is found and explained', () => {
  const rep = M.analyze(S(MOTION), MOTION);
  assert.equal(rep.error, null);
  for (const id of ['gps', 'time', 'owner', 'serial', 'thumb', 'trailing', 'xmp', 'device', 'filename']) assert.ok(ids(rep).includes(id), id);
  const gps = rep.findings.find((f) => f.id === 'gps').gps;
  assert.ok(Math.abs(gps.lat - 35.16856) < 1e-5 && Math.abs(gps.lon - 129.05771) < 1e-5);
  assert.equal(gps.accuracy, 8);
  assert.equal(rep.findings.find((f) => f.id === 'time').value, 'Tuesday, 17 Nov 2026, 7:42 AM');
  assert.match(rep.findings.find((f) => f.id === 'trailing').detail, /video clip/);
  assert.equal(rep.findings[0].level, 'high', 'high-risk details are listed first');
});

test('motion photo sample: the clean copy has nothing hidden, the same picture, and stays upright', () => {
  const src = S(MOTION);
  const out = M.clean(src);
  const after = M.analyze(out.bytes, M.cleanName(1, 'jpeg'));
  assert.deepEqual(M.hiddenFindings(after), []);
  assert.equal(after.trailing, null, 'the motion clip after the picture is gone');
  assert.equal(out.orientation, 6);
  assert.equal(after.exif.ifd0[0x0112], 6, 'orientation is written back');
  assert.deepEqual(Object.keys(after.exif.ifd0), ['274'], 'orientation is the only tag left');
  assert.deepEqual(M.pictureFingerprint(out.bytes), M.pictureFingerprint(src));
  assert.equal(out.bytes[0], 0xFF); assert.equal(out.bytes[1], 0xD8);
  assert.equal(out.bytes[out.bytes.length - 2], 0xFF); assert.equal(out.bytes[out.bytes.length - 1], 0xD9);
  assert.ok(out.bytes.length < src.length);
});

test('cropped photo with location off: the hidden uncropped preview is found and removed', () => {
  const src = S('desk-lamp-listing.jpg');
  const rep = M.analyze(src, 'desk-lamp-listing.jpg');
  assert.ok(!ids(rep).includes('gps'));
  const thumb = rep.findings.find((f) => f.id === 'thumb');
  assert.ok(thumb && thumb.level === 'high');
  assert.equal(thumb.thumbnail[0], 0xFF); assert.equal(thumb.thumbnail[1], 0xD8);
  const after = M.analyze(M.clean(src).bytes, 'x.jpg');
  assert.deepEqual(M.hiddenFindings(after), []);
  assert.equal(after.exif, null, 'no EXIF at all when the orientation is normal');
});

test('screenshot with nothing hidden: no findings, cleaning changes nothing', () => {
  const src = S('bus-times-screenshot.png');
  const rep = M.analyze(src, 'bus-times-screenshot.png');
  assert.deepEqual(rep.findings, []);
  assert.deepEqual(Array.from(M.clean(src).bytes), Array.from(src));
});

test('damaged download: refused with a plain message, never cleaned', () => {
  const src = S('damaged-download.jpg');
  const rep = M.analyze(src, 'damaged-download.jpg');
  assert.equal(rep.canClean, false);
  assert.match(rep.error, /cut off/);
  assert.match(rep.error, /did not change it/);
  assert.throws(() => M.clean(src), M.MetaError);
});

test('PNG: eXIf location and text chunks are found and removed', () => {
  const tiff = exifTiffOf(S(MOTION));
  const ihdr = pngChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]));
  const idat = pngChunk('IDAT', new Uint8Array([0x78, 0x9C, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00]));
  const png = cat(enc('\x89PNG\r\n\x1a\n'), ihdr, pngChunk('tEXt', enc('Comment\0meet at the back door')), pngChunk('eXIf', tiff), pngChunk('tIME', new Uint8Array([7, 234, 11, 17, 7, 42, 0])), idat, pngChunk('IEND', new Uint8Array(0)));
  const rep = M.analyze(png, 'a.png');
  assert.ok(ids(rep).includes('gps'));
  assert.ok(rep.findings.some((f) => f.id === 'pngtext' && /back door/.test(f.value)));
  const out = M.clean(png);
  const after = M.analyze(out.bytes, 'b.png');
  assert.deepEqual(M.hiddenFindings(after), []);
  assert.deepEqual(Array.from(out.bytes), Array.from(cat(enc('\x89PNG\r\n\x1a\n'), ihdr, idat, pngChunk('IEND', new Uint8Array(0)))));
});

test('WebP: EXIF and XMP chunks are removed and the header stays consistent', () => {
  const tiff = exifTiffOf(S(MOTION));
  const chunk = (t, d) => cat(enc(t), le32(d.length), d, d.length % 2 ? new Uint8Array(1) : new Uint8Array(0));
  const vp8x = chunk('VP8X', new Uint8Array([0x08 | 0x04 | 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  const img = chunk('VP8L', new Uint8Array([0x2F, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88]));
  const body = cat(enc('WEBP'), vp8x, img, chunk('EXIF', tiff), chunk('XMP ', enc('<x:xmpmeta>exif:GPSLatitude</x:xmpmeta>')));
  const webp = cat(enc('RIFF'), le32(body.length), body);
  const rep = M.analyze(webp, 'a.webp');
  assert.ok(ids(rep).includes('gps'));
  assert.equal(rep.findings.find((f) => f.id === 'xmp').level, 'high', 'location repeated in XMP is high risk');
  const out = M.clean(webp).bytes;
  const after = M.analyze(out, 'b.webp');
  assert.deepEqual(M.hiddenFindings(after), []);
  assert.equal(out[20] & 0x0C, 0, 'EXIF and XMP flags cleared');
  assert.equal(out[20] & 0x10, 0x10, 'other flags kept');
  assert.equal(out[4] | (out[5] << 8) | (out[6] << 16) | (out[7] << 24), out.length - 8, 'RIFF size matches');
  assert.deepEqual(M.pictureFingerprint(out), M.pictureFingerprint(webp));
});

test('HEIC: hidden details are shown, cleaning is refused with guidance', () => {
  const tiff = exifTiffOf(S(MOTION));
  const heic = cat(be32(24), enc('ftypheic'), new Uint8Array(4), enc('mif1heic'), enc('....mdat'), new Uint8Array([0, 0, 0, 6]), enc('Exif\0\0'), tiff);
  const rep = M.analyze(heic, 'IMG_0001.HEIC');
  assert.equal(rep.format, 'heic');
  assert.ok(ids(rep).includes('gps'));
  assert.equal(rep.canClean, false);
  assert.match(rep.cannotCleanReason, /cannot clean/);
  assert.throws(() => M.clean(heic), M.MetaError);
});

test('JPEG: IPTC place fields, comments, JFIF thumbnails and maker blocks are handled', () => {
  const base = S('desk-lamp-listing.jpg');
  const iptcRec = (set, text) => cat(new Uint8Array([0x1C, 2, set, 0, text.length]), enc(text));
  const iptc = cat(iptcRec(90, 'Busan'), iptcRec(80, 'Dana Seo'));
  const irb = cat(enc('8BIM'), new Uint8Array([0x04, 0x04, 0, 0]), be32(iptc.length), iptc, iptc.length % 2 ? new Uint8Array(1) : new Uint8Array(0));
  const seg = (m, d) => cat(new Uint8Array([0xFF, m, ((d.length + 2) >> 8) & 255, (d.length + 2) & 255]), d);
  // JFIF APP0 with a 1x1 thumbnail (3 bytes RGB)
  const jfif = seg(0xE0, cat(enc('JFIF\0'), new Uint8Array([1, 2, 0, 0, 1, 0, 1, 1, 1, 9, 9, 9])));
  const jpeg = cat(base.slice(0, 2), jfif, seg(0xED, cat(enc('Photoshop 3.0\0'), irb)), seg(0xFE, enc('taken at grandma\'s house')), seg(0xEA, enc('VENDOR')), base.slice(2));
  const rep = M.analyze(jpeg, 'x.jpg');
  const ip = rep.findings.find((f) => f.id === 'iptc');
  assert.ok(ip && ip.level === 'high' && /city: Busan/.test(ip.value));
  assert.ok(rep.findings.some((f) => f.id === 'comment' && /grandma/.test(f.value)));
  assert.ok(ids(rep).includes('other'));
  const out = M.clean(jpeg).bytes;
  const after = M.analyze(out, 'y.jpg');
  assert.deepEqual(M.hiddenFindings(after), []);
  // JFIF block kept, but without its thumbnail
  assert.deepEqual(Array.from(out.slice(2, 20)), [0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1, 2, 0, 0, 1, 0, 1, 0, 0]);
});

test('GPS south and west are negative; empty coordinates are not reported as a place', () => {
  assert.deepEqual(M.gpsFrom({ 1: 'S', 2: [33, 52, 4.2], 3: 'W', 4: [151, 12, 0] }).valid, true);
  const g = M.gpsFrom({ 1: 'S', 2: [33, 30, 0], 3: 'W', 4: [70, 30, 0] });
  assert.equal(g.lat, -33.5); assert.equal(g.lon, -70.5);
  assert.equal(M.gpsFrom({ 1: 'N', 2: [0, 0, 0], 3: 'E', 4: [0, 0, 0] }).valid, false);
});

test('a looping or out-of-range EXIF directory does not hang or crash', () => {
  // TIFF with IFD0 whose next-IFD pointer points back to itself, and one entry pointing far outside.
  const t = cat(enc('II*\0'), le32(8), new Uint8Array([1, 0]), new Uint8Array([0x0F, 0x01, 2, 0]), le32(40), le32(99999), le32(8));
  const r = M.parseTiff(t, 0, t.length);
  assert.ok(r.warnings.length >= 2);
  assert.equal(r.ifd0[0x010F], undefined);
});

test('fuzz: 400 corrupted copies of the samples never throw and are never cleaned silently', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const sources = [S(MOTION), S('desk-lamp-listing.jpg'), S('bus-times-screenshot.png')];
  for (let i = 0; i < 400; i++) {
    const src = sources[i % sources.length];
    const b = src.slice(0, Math.max(4, Math.floor(src.length * (0.2 + rnd() * 0.8))));
    const flips = 1 + Math.floor(rnd() * 20);
    for (let k = 0; k < flips; k++) b[Math.floor(rnd() * Math.min(b.length, 4000))] = Math.floor(rnd() * 256);
    const rep = M.analyze(b, 'f.jpg');
    if (rep.error) { assert.equal(rep.findings.length, 0); continue; }
    if (rep.canClean) {
      const out = M.clean(b).bytes;
      const after = M.analyze(out, 'g.jpg');
      assert.ok(after.error || M.hiddenFindings(after).length === 0, 'clean copy of fuzz case ' + i + ' still has hidden data');
    }
  }
});

test('file names: dates are flagged, clean copies get neutral names, unsupported types are refused', () => {
  assert.ok(ids(M.analyze(S('bus-times-screenshot.png'), 'Screenshot_2026-11-20-21-03.png')).includes('filename'));
  assert.equal(M.cleanName(3, 'jpeg'), 'photo-3-unpinned.jpg');
  assert.match(M.analyze(enc('GIF89a........'), 'a.gif').error, /does not support GIF/);
  assert.match(M.analyze(enc('hello world, not an image'), 'a.txt').error, /did not change it/);
});

test('progressive JPEGs and JPEGs with restart markers are cleaned without touching the picture', () => {
  for (const f of ['progressive-restart.jpg', 'baseline-restart.jpg']) {
    const src = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', f)));
    const rep = M.analyze(src, f);
    assert.equal(rep.error, null, f);
    assert.ok(ids(rep).includes('gps'), f);
    const out = M.clean(src).bytes;
    assert.deepEqual(M.hiddenFindings(M.analyze(out, 'x.jpg')), [], f);
    assert.deepEqual(M.pictureFingerprint(out), M.pictureFingerprint(src), f);
  }
});
