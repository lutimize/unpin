/*
 * Unpin metadata engine: reads and removes hidden data in photo files, entirely in memory.
 * No network, no dependencies. Works as a classic browser script (window.UnpinMeta)
 * and as a CommonJS module (for the Node tests).
 *
 * Formats:
 *   JPEG  read + clean (EXIF, GPS, embedded preview, XMP, IPTC, comments, maker segments,
 *         data after the end of the image). Pixels are copied byte for byte (no re-encode);
 *         the orientation tag is written back so the photo is not shown sideways.
 *   PNG   read + clean (eXIf, tEXt, iTXt, zTXt, tIME and unknown ancillary chunks).
 *   WebP  read + clean (EXIF and XMP chunks).
 *   HEIC  read only (EXIF is found and shown; cleaning is not supported).
 */
(function (root) {
  'use strict';

  const MAX_BYTES = 60 * 1024 * 1024;

  class MetaError extends Error {}

  // ---------- small helpers ----------
  function ascii(b, o, n) {
    let s = '';
    for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  function startsWith(b, o, str) {
    if (o + str.length > b.length) return false;
    for (let i = 0; i < str.length; i++) if (b[o + i] !== str.charCodeAt(i)) return false;
    return true;
  }
  function indexOfBytes(b, needle, from, to) {
    const end = Math.min(to === undefined ? b.length : to, b.length) - needle.length;
    outer: for (let i = from || 0; i <= end; i++) {
      for (let j = 0; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }
  const bytesOf = (s) => Array.from(s, (c) => c.charCodeAt(0));
  function utf8(b) {
    try { return new TextDecoder('utf-8', { fatal: false }).decode(b); } catch (e) { return ascii(b, 0, b.length); }
  }
  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  const u32be = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  const u32le = (b, o) => (b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0)) >>> 0;
  function kb(n) { return n < 1024 ? n + ' bytes' : (n / 1024 < 1024 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'); }

  function detectFormat(b) {
    if (b.length >= 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (b.length >= 8 && startsWith(b, 0, '\x89PNG\r\n\x1a\n')) return 'png';
    if (b.length >= 12 && startsWith(b, 0, 'RIFF') && startsWith(b, 8, 'WEBP')) return 'webp';
    if (b.length >= 12 && startsWith(b, 4, 'ftyp')) {
      const brand = ascii(b, 8, 4);
      if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(brand)) return 'heic';
      if (/^avi[fs]$/.test(brand)) return 'avif';
      return 'other';
    }
    if (startsWith(b, 0, 'GIF8')) return 'gif';
    return 'other';
  }

  // ---------- TIFF / EXIF ----------
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

  function parseTiff(b, start, end) {
    const r = { ifd0: {}, exif: {}, gps: {}, ifd1: {}, thumbnail: null, warnings: [] };
    if (end - start < 8) throw new MetaError('The EXIF block is too short to read.');
    let le;
    if (startsWith(b, start, 'II')) le = true;
    else if (startsWith(b, start, 'MM')) le = false;
    else throw new MetaError('The EXIF block is damaged (no byte order mark).');
    const inRange = (o, n) => o >= start && o + n <= end;
    const u16 = (o) => {
      if (!inRange(o, 2)) throw new MetaError('The EXIF block points outside itself.');
      return le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
    };
    const u32 = (o) => {
      if (!inRange(o, 4)) throw new MetaError('The EXIF block points outside itself.');
      return le ? u32le(b, o) : u32be(b, o);
    };
    const s32 = (o) => u32(o) | 0;
    if (u16(start + 2) !== 42) throw new MetaError('The EXIF block is damaged (bad header).');

    function readValue(type, count, o) {
      const vals = [];
      const n = Math.min(count, 4096);
      switch (type) {
        case 2: {
          let s = ascii(b, o, count);
          const z = s.indexOf('\0');
          if (z >= 0) s = s.slice(0, z);
          return s.trim();
        }
        case 1: case 6: case 7: return b.slice(o, o + count);
        case 3: case 8: for (let i = 0; i < n; i++) { const v = u16(o + i * 2); vals.push(type === 8 && v > 32767 ? v - 65536 : v); } break;
        case 4: case 9: for (let i = 0; i < n; i++) vals.push(type === 9 ? s32(o + i * 4) : u32(o + i * 4)); break;
        case 5: case 10: for (let i = 0; i < n; i++) {
          const num = type === 10 ? s32(o + i * 8) : u32(o + i * 8);
          const den = type === 10 ? s32(o + i * 8 + 4) : u32(o + i * 8 + 4);
          vals.push(den === 0 ? NaN : num / den);
        } break;
        default: return null;
      }
      return vals.length === 1 ? vals[0] : vals;
    }

    const visited = new Set();
    function readIfd(off, target, name) {
      const abs = start + off;
      if (visited.has(abs)) { r.warnings.push('A directory in the EXIF block repeats itself; it was read once.'); return 0; }
      visited.add(abs);
      const n = u16(abs);
      if (n > 1000) throw new MetaError('The EXIF block is damaged (too many entries).');
      for (let i = 0; i < n; i++) {
        const e = abs + 2 + i * 12;
        const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
        const size = TYPE_SIZE[type];
        if (!size) continue;
        const total = size * count;
        if (total > 4 * 1024 * 1024) { r.warnings.push(name + ' entry 0x' + tag.toString(16) + ' is too large and was skipped.'); continue; }
        const vo = total <= 4 ? e + 8 : start + u32(e + 8);
        if (!inRange(vo, total)) { r.warnings.push(name + ' entry 0x' + tag.toString(16) + ' points outside the EXIF block.'); continue; }
        target[tag] = readValue(type, count, vo);
      }
      return u32(abs + 2 + n * 12);
    }

    const next = readIfd(u32(start + 4), r.ifd0, 'Main');
    const sub = (ptr, target, name) => {
      if (typeof ptr !== 'number' || ptr <= 0) return;
      try { readIfd(ptr, target, name); } catch (e) { r.warnings.push(name + ' data could not be read: ' + e.message); }
    };
    sub(r.ifd0[0x8769], r.exif, 'Camera');
    sub(r.ifd0[0x8825], r.gps, 'Location');
    if (next > 0) {
      try { readIfd(next, r.ifd1, 'Preview'); } catch (e) { r.warnings.push('Preview data could not be read: ' + e.message); }
      const to = r.ifd1[0x0201], tl = r.ifd1[0x0202];
      if (typeof to === 'number' && typeof tl === 'number' && tl > 0 && inRange(start + to, tl)) {
        r.thumbnail = b.slice(start + to, start + to + tl);
      }
    }
    return r;
  }

  function dms(v) {
    if (typeof v === 'number') return v;
    if (!Array.isArray(v) || v.length < 1) return NaN;
    return (v[0] || 0) + (v[1] || 0) / 60 + (v[2] || 0) / 3600;
  }

  function gpsFrom(gps) {
    if (!gps || (gps[2] === undefined && gps[4] === undefined)) return null;
    let lat = dms(gps[2]), lon = dms(gps[4]);
    if (gps[1] === 'S') lat = -lat;
    if (gps[3] === 'W') lon = -lon;
    const valid = Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
    const out = { lat, lon, valid };
    if (typeof gps[6] === 'number' && Number.isFinite(gps[6])) out.altitude = gps[5] && gps[5][0] === 1 ? -gps[6] : gps[6];
    if (typeof gps[0x1F] === 'number' && Number.isFinite(gps[0x1F])) out.accuracy = gps[0x1F];
    if (typeof gps[0x11] === 'number' && Number.isFinite(gps[0x11])) out.direction = gps[0x11];
    return out;
  }

  function parseExifDate(s) {
    const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s || '');
    if (!m || m[1] === '0000') return null;
    return { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0) };
  }
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function describeDate(p) {
    // The EXIF clock is the camera's local time; read it as written, with no time-zone conversion.
    const wd = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
    const h12 = ((p.h + 11) % 12) + 1;
    return DAYS[wd] + ', ' + p.d + ' ' + MONTHS[p.mo - 1] + ' ' + p.y + ', ' + h12 + ':' + String(p.mi).padStart(2, '0') + (p.h < 12 ? ' AM' : ' PM');
  }

  // ---------- XMP / IPTC ----------
  const XMP_KEYS = [
    ['exif:GPSLatitude', 'GPS latitude', 'place'], ['exif:GPSLongitude', 'GPS longitude', 'place'],
    ['photoshop:City', 'city', 'place'], ['photoshop:State', 'state or province', 'place'], ['photoshop:Country', 'country', 'place'],
    ['Iptc4xmpCore:Location', 'location name', 'place'], ['Iptc4xmpExt:LocationShown', 'location shown', 'place'],
    ['exif:DateTimeOriginal', 'capture time', 'time'], ['xmp:CreateDate', 'creation time', 'time'], ['photoshop:DateCreated', 'creation date', 'time'],
    ['dc:creator', 'creator name', 'person'], ['photoshop:AuthorsPosition', 'author position', 'person'], ['xmpRights:Owner', 'owner', 'person'],
    ['aux:SerialNumber', 'camera serial number', 'device'], ['exifEX:BodySerialNumber', 'camera serial number', 'device'],
    ['tiff:Make', 'camera maker', 'device'], ['tiff:Model', 'camera model', 'device'],
    ['xmp:CreatorTool', 'editing software', 'software'], ['xmpMM:History', 'editing history', 'software'],
    ['GCamera:MotionPhoto', 'motion photo flag', 'extra'], ['GCamera:MicroVideo', 'motion photo flag', 'extra'], ['Container:Directory', 'list of extra embedded files', 'extra'],
  ];
  function analyzeXmp(text) {
    const found = [];
    const seen = new Set();
    for (const [key, label, kind] of XMP_KEYS) {
      if (text.indexOf(key) >= 0 && !seen.has(label)) { seen.add(label); found.push({ key, label, kind }); }
    }
    return { size: text.length, found };
  }

  const IPTC_FIELDS = {
    5: ['title', 'text'], 25: ['keywords', 'text'], 55: ['date created', 'time'], 60: ['time created', 'time'],
    80: ['author', 'person'], 90: ['city', 'place'], 92: ['sublocation', 'place'], 95: ['state or province', 'place'],
    101: ['country', 'place'], 116: ['copyright notice', 'person'], 118: ['contact', 'person'], 120: ['caption', 'text'],
  };
  function analyzeIptc(b, start, end) {
    // Photoshop image resource blocks ("8BIM"), resource 0x0404 holds IPTC records.
    const fields = [];
    let o = start;
    while (o + 12 <= end && startsWith(b, o, '8BIM')) {
      const id = (b[o + 4] << 8) | b[o + 5];
      const nameLen = b[o + 6];
      let p = o + 7 + nameLen;
      if ((nameLen + 1) % 2) p++;
      if (p + 4 > end) break;
      const size = u32be(b, p);
      const ds = p + 4, de = Math.min(ds + size, end);
      if (id === 0x0404) {
        let q = ds;
        while (q + 5 <= de && b[q] === 0x1C) {
          const rec = b[q + 1], set = b[q + 2], len = (b[q + 3] << 8) | b[q + 4];
          if (len & 0x8000) break; // extended length: not used for these fields
          const vs = q + 5, ve = Math.min(vs + len, de);
          if (rec === 2 && IPTC_FIELDS[set]) {
            const [label, kind] = IPTC_FIELDS[set];
            fields.push({ label, kind, value: utf8(b.slice(vs, ve)).slice(0, 200) });
          }
          q = vs + len;
        }
      }
      o = ds + size + (size % 2);
    }
    return fields;
  }

  function trailingHint(t) {
    if (indexOfBytes(t, bytesOf('ftyp'), 0, 64) >= 0 || indexOfBytes(t, bytesOf('ftypmp4'), 0) >= 0 || indexOfBytes(t, bytesOf('ftypisom'), 0) >= 0) {
      return 'It looks like a short video clip (a "motion photo" or "live" photo). Clips like this can include a few seconds of video and sound.';
    }
    if (indexOfBytes(t, [0xFF, 0xD8, 0xFF], 0) >= 0) return 'It contains at least one more image (phones store depth maps, previews or bursts this way).';
    if (indexOfBytes(t, bytesOf('SEF'), 0) >= 0) return 'It looks like phone-maker data (for example edit or capture settings).';
    return 'Its contents could not be identified.';
  }

  // ---------- JPEG ----------
  function scanJpeg(b) {
    const segs = [];
    let o = 2, eoi = -1;
    while (o < b.length) {
      if (b[o] !== 0xFF) throw new MetaError('The JPEG structure is damaged.');
      const m = b[o + 1];
      if (m === undefined) break;
      if (m === 0xFF) { o++; continue; }
      if (m === 0xD9) { eoi = o + 2; break; }
      if ((m >= 0xD0 && m <= 0xD7) || m === 0x01) { segs.push({ marker: m, start: o, end: o + 2 }); o += 2; continue; }
      if (o + 4 > b.length) throw new MetaError('The JPEG file is cut off.');
      const len = (b[o + 2] << 8) | b[o + 3];
      if (len < 2) throw new MetaError('The JPEG structure is damaged.');
      const end = o + 2 + len;
      if (end > b.length) throw new MetaError('The JPEG file is cut off.');
      const seg = { marker: m, start: o, dataStart: o + 4, end };
      segs.push(seg);
      o = end;
      if (m === 0xDA) {
        // Entropy-coded image data: skip to the next real marker.
        let p = end;
        while (p < b.length - 1) {
          if (b[p] === 0xFF) {
            const n = b[p + 1];
            if (n === 0x00 || (n >= 0xD0 && n <= 0xD7)) { p += 2; continue; }
            if (n === 0xFF) { p += 1; continue; }
            break;
          }
          p++;
        }
        if (p >= b.length - 1) throw new MetaError('The JPEG image data is cut off (no end marker).');
        seg.end = p;
        o = p;
      }
    }
    if (eoi < 0) throw new MetaError('The JPEG file is cut off (no end marker).');
    for (const s of segs) s.kind = classifyJpegSeg(b, s);
    return { segs, eoi };
  }

  function classifyJpegSeg(b, s) {
    const m = s.marker, d = s.dataStart;
    if (m === 0xE0) return startsWith(b, d, 'JFIF\0') ? 'jfif' : (startsWith(b, d, 'JFXX\0') ? 'jfxx' : 'app');
    if (m === 0xE1) {
      if (startsWith(b, d, 'Exif\0')) return 'exif';
      if (startsWith(b, d, 'http://ns.adobe.com/xap/1.0/\0') || startsWith(b, d, 'http://ns.adobe.com/xmp/extension/\0')) return 'xmp';
      return 'app';
    }
    if (m === 0xE2) return startsWith(b, d, 'ICC_PROFILE\0') ? 'icc' : (startsWith(b, d, 'MPF\0') ? 'mpf' : 'app');
    if (m === 0xED) return startsWith(b, d, 'Photoshop 3.0\0') ? 'iptc' : 'app';
    if (m === 0xEE) return startsWith(b, d, 'Adobe') ? 'adobe' : 'app';
    if (m >= 0xE0 && m <= 0xEF) return 'app';
    if (m === 0xFE) return 'comment';
    return 'image';
  }

  // Segments kept in a cleaned JPEG: everything needed to decode and colour the picture.
  const JPEG_KEEP = new Set(['image', 'jfif', 'icc', 'adobe']);

  function analyzeJpeg(b, rep) {
    const { segs, eoi } = scanJpeg(b);
    for (const s of segs) {
      if (s.kind === 'exif') {
        try { rep.exif = parseTiff(b, s.dataStart + 6, s.end); } catch (e) { rep.warnings.push('Hidden camera data (EXIF) is present but damaged: ' + e.message); rep.exifDamaged = true; }
      } else if (s.kind === 'xmp') {
        const x = analyzeXmp(ascii(b, s.dataStart, s.end - s.dataStart));
        rep.xmp = rep.xmp || { size: 0, found: [] };
        rep.xmp.size += x.size;
        for (const f of x.found) if (!rep.xmp.found.some((g) => g.label === f.label)) rep.xmp.found.push(f);
      } else if (s.kind === 'iptc') {
        rep.iptc = (rep.iptc || []).concat(analyzeIptc(b, s.dataStart + 14, s.end));
      } else if (s.kind === 'comment') {
        rep.comments.push(utf8(b.slice(s.dataStart, s.end)).replace(/\0+$/, '').slice(0, 300));
      } else if (s.kind === 'app' || s.kind === 'mpf' || s.kind === 'jfxx') {
        rep.otherBlocks.push({ name: s.kind === 'mpf' ? 'multi-picture index' : (s.kind === 'jfxx' ? 'JFIF preview' : 'maker block APP' + (s.marker - 0xE0)), size: s.end - s.start });
      }
    }
    if (eoi < b.length) {
      const t = b.slice(eoi);
      // Some writers pad the end with zero bytes; that is not hidden content.
      if (t.some((x) => x !== 0)) rep.trailing = { size: t.length, hint: trailingHint(t) };
    }
    rep.canClean = true;
  }

  function minimalOrientationExif(o) {
    return new Uint8Array([
      0xFF, 0xE1, 0x00, 0x22, // APP1, length 34
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00, // TIFF little endian, IFD0 at 8
      0x01, 0x00, // 1 entry
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, o & 0xFF, 0x00, 0x00, 0x00, // Orientation SHORT 1 = o
      0x00, 0x00, 0x00, 0x00, // no next IFD
    ]);
  }

  function cleanJpeg(b) {
    const { segs, eoi } = scanJpeg(b);
    let orientation = 1;
    for (const s of segs) {
      if (s.kind === 'exif') {
        try { const t = parseTiff(b, s.dataStart + 6, s.end); if (Number.isInteger(t.ifd0[0x0112])) orientation = t.ifd0[0x0112]; } catch (e) { /* damaged EXIF: drop it, keep default orientation */ }
      }
    }
    const parts = [new Uint8Array([0xFF, 0xD8])];
    let inserted = false;
    const insertOrientation = () => {
      if (!inserted && orientation >= 2 && orientation <= 8) parts.push(minimalOrientationExif(orientation));
      inserted = true;
    };
    for (const s of segs) {
      if (s.kind !== 'jfif') insertOrientation();
      if (JPEG_KEEP.has(s.kind)) parts.push(b.subarray(s.start, s.end));
      if (s.kind === 'jfif') {
        // A JFIF block can carry its own small thumbnail; write it back without one.
        const d = s.dataStart;
        const hasThumb = s.end - d >= 14 && (b[d + 12] || b[d + 13]);
        if (hasThumb) {
          const copy = b.slice(s.start, d + 14);
          copy[2] = 0x00; copy[3] = 0x10; copy[16] = 0; copy[17] = 0;
          parts[parts.length - 1] = copy;
        }
        insertOrientation();
      }
    }
    insertOrientation();
    parts.push(new Uint8Array([0xFF, 0xD9]));
    return { bytes: concat(parts), orientation, colourProfile: segs.some((s) => s.kind === 'icc') };
  }

  // ---------- PNG ----------
  const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'acTL', 'fcTL', 'fdAT']);
  function scanPng(b) {
    const chunks = [];
    let o = 8;
    while (o + 12 <= b.length) {
      const len = u32be(b, o), type = ascii(b, o + 4, 4);
      const end = o + 12 + len;
      if (end > b.length || !/^[A-Za-z]{4}$/.test(type)) throw new MetaError('The PNG file is damaged or cut off.');
      chunks.push({ type, start: o, dataStart: o + 8, dataEnd: o + 8 + len, end });
      o = end;
      if (type === 'IEND') break;
    }
    if (!chunks.length || chunks[chunks.length - 1].type !== 'IEND') throw new MetaError('The PNG file is cut off (no end chunk).');
    return { chunks, end: o };
  }
  function analyzePng(b, rep) {
    const { chunks, end } = scanPng(b);
    for (const c of chunks) {
      if (c.type === 'eXIf') {
        try { rep.exif = parseTiff(b, c.dataStart, c.dataEnd); } catch (e) { rep.warnings.push('Hidden camera data (EXIF) is present but damaged: ' + e.message); rep.exifDamaged = true; }
      } else if (c.type === 'tEXt' || c.type === 'iTXt' || c.type === 'zTXt') {
        const data = b.slice(c.dataStart, c.dataEnd);
        const z = data.indexOf(0);
        const key = ascii(data, 0, z < 0 ? Math.min(79, data.length) : z);
        let value = '';
        if (c.type === 'tEXt' && z >= 0) value = ascii(data, z + 1, data.length - z - 1);
        else if (c.type === 'iTXt' && z >= 0 && data[z + 1] === 0) {
          let p = z + 3;
          const lz = data.indexOf(0, p); p = lz + 1;
          const tz = data.indexOf(0, p); p = tz + 1;
          if (lz > 0 && tz > 0) value = utf8(data.slice(p));
        } else value = '(compressed text)';
        if (key === 'XML:com.adobe.xmp') {
          const x = analyzeXmp(value);
          rep.xmp = { size: x.size, found: x.found };
        } else rep.pngText.push({ key, value: value.slice(0, 300) });
      } else if (c.type === 'tIME') {
        const d = b.slice(c.dataStart, c.dataEnd);
        if (d.length === 7) rep.pngText.push({ key: 'last modified', value: ((d[0] << 8) | d[1]) + '-' + String(d[2]).padStart(2, '0') + '-' + String(d[3]).padStart(2, '0') + ' ' + String(d[4]).padStart(2, '0') + ':' + String(d[5]).padStart(2, '0') + ' UTC' });
      } else if (!PNG_KEEP.has(c.type) && c.type[0] === c.type[0].toLowerCase()) {
        rep.otherBlocks.push({ name: 'extra block "' + c.type + '"', size: c.end - c.start });
      }
    }
    if (end < b.length) {
      const t = b.slice(end);
      if (t.some((x) => x !== 0)) rep.trailing = { size: t.length, hint: trailingHint(t) };
    }
    rep.canClean = true;
  }
  function cleanPng(b) {
    const { chunks } = scanPng(b);
    const parts = [b.subarray(0, 8)];
    for (const c of chunks) {
      const critical = c.type[0] === c.type[0].toUpperCase();
      if (PNG_KEEP.has(c.type) || critical) parts.push(b.subarray(c.start, c.end));
    }
    return { bytes: concat(parts), orientation: 1 };
  }

  // ---------- WebP ----------
  function scanWebp(b) {
    const chunks = [];
    const riffEnd = Math.min(8 + u32le(b, 4), b.length);
    let o = 12;
    while (o + 8 <= riffEnd) {
      const type = ascii(b, o, 4), size = u32le(b, o + 4);
      const end = o + 8 + size + (size % 2);
      if (o + 8 + size > b.length) throw new MetaError('The WebP file is damaged or cut off.');
      chunks.push({ type, start: o, dataStart: o + 8, dataEnd: o + 8 + size, end: Math.min(end, b.length) });
      o = end;
    }
    return { chunks, riffEnd };
  }
  function analyzeWebp(b, rep) {
    const { chunks, riffEnd } = scanWebp(b);
    for (const c of chunks) {
      if (c.type === 'EXIF') {
        let s = c.dataStart;
        if (startsWith(b, s, 'Exif\0\0')) s += 6;
        try { rep.exif = parseTiff(b, s, c.dataEnd); } catch (e) { rep.warnings.push('Hidden camera data (EXIF) is present but damaged: ' + e.message); rep.exifDamaged = true; }
      } else if (c.type === 'XMP ') {
        rep.xmp = analyzeXmp(ascii(b, c.dataStart, c.dataEnd - c.dataStart));
      }
    }
    if (riffEnd < b.length) {
      const t = b.slice(riffEnd);
      if (t.some((x) => x !== 0)) rep.trailing = { size: t.length, hint: trailingHint(t) };
    }
    rep.canClean = true;
  }
  function cleanWebp(b) {
    const { chunks } = scanWebp(b);
    const parts = [b.slice(0, 12)];
    for (const c of chunks) {
      if (c.type === 'EXIF' || c.type === 'XMP ') continue;
      const piece = b.slice(c.start, c.end);
      if (c.type === 'VP8X' && piece.length > 8) piece[8] &= ~(0x08 | 0x04); // clear EXIF and XMP flags
      parts.push(piece);
    }
    const out = concat(parts);
    const size = out.length - 8;
    out[4] = size & 0xFF; out[5] = (size >> 8) & 0xFF; out[6] = (size >> 16) & 0xFF; out[7] = (size >>> 24) & 0xFF;
    return { bytes: out, orientation: 1 };
  }

  // ---------- HEIC (read only) ----------
  function analyzeHeic(b, rep) {
    const marker = bytesOf('Exif\0\0');
    let from = 0;
    while (true) {
      const i = indexOfBytes(b, marker, from);
      if (i < 0) break;
      const t = i + 6;
      if (startsWith(b, t, 'II*\0') || startsWith(b, t, 'MM\0*')) {
        try { rep.exif = parseTiff(b, t, b.length); } catch (e) { rep.warnings.push('Hidden camera data (EXIF) is present but damaged: ' + e.message); rep.exifDamaged = true; }
        break;
      }
      from = i + 1;
    }
    const xs = indexOfBytes(b, bytesOf('<x:xmpmeta'));
    if (xs >= 0) {
      const xe = indexOfBytes(b, bytesOf('</x:xmpmeta>'), xs);
      rep.xmp = analyzeXmp(ascii(b, xs, (xe > 0 ? xe : Math.min(b.length, xs + 65536)) - xs));
    }
    rep.canClean = false;
    rep.cannotCleanReason = 'Unpin can read HEIC photos but cannot clean them yet. On iPhone, turn off Location in the share sheet "Options" before sending, or export the photo as JPEG and check it here.';
  }

  // ---------- report + plain-language findings ----------
  const DATE_IN_NAME = /(19|20)\d{2}[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])/;

  function analyze(input, fileName) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    const rep = {
      fileName: fileName || '', size: b.length, format: detectFormat(b), canClean: false, cannotCleanReason: '',
      exif: null, exifDamaged: false, xmp: null, iptc: null, comments: [], pngText: [], otherBlocks: [], trailing: null,
      warnings: [], error: null, findings: [],
    };
    if (b.length > MAX_BYTES) {
      rep.error = 'This file is larger than ' + kb(MAX_BYTES) + '. Unpin checks photos up to that size.';
      return rep;
    }
    try {
      if (rep.format === 'jpeg') analyzeJpeg(b, rep);
      else if (rep.format === 'png') analyzePng(b, rep);
      else if (rep.format === 'webp') analyzeWebp(b, rep);
      else if (rep.format === 'heic') analyzeHeic(b, rep);
      else {
        rep.error = rep.format === 'gif' || rep.format === 'avif'
          ? 'Unpin does not support ' + rep.format.toUpperCase() + ' files yet. It works with JPEG, PNG and WebP photos.'
          : 'This does not look like a JPEG, PNG, WebP or HEIC photo, so Unpin did not change it.';
        return rep;
      }
    } catch (e) {
      if (!(e instanceof MetaError)) throw e;
      rep.error = e.message + ' Unpin did not change it. Try exporting the photo again from your gallery app.';
      rep.canClean = false;
      return rep;
    }
    rep.findings = buildFindings(rep);
    return rep;
  }

  function buildFindings(rep) {
    const f = [];
    const x = rep.exif;
    if (x) {
      const g = gpsFrom(x.gps);
      if (g && g.valid) {
        let detail = 'Anyone who gets the original file can open these coordinates on a map. If the photo was taken at home, school or work, that place is now attached to it.';
        if (g.accuracy !== undefined) detail += ' The phone recorded an accuracy of about ' + Math.round(g.accuracy) + ' m.';
        f.push({ id: 'gps', level: 'high', title: 'The exact place it was taken', value: g.lat.toFixed(5) + ', ' + g.lon.toFixed(5), detail, gps: g });
      } else if (g) {
        f.push({ id: 'gps-empty', level: 'low', title: 'Empty location fields', value: 'no usable coordinates', detail: 'The file has location fields, but they hold no real position.' });
      }
      const dt = parseExifDate(x.exif[0x9003]) || parseExifDate(x.exif[0x9004]) || parseExifDate(x.ifd0[0x0132]);
      if (dt) {
        f.push({ id: 'time', level: 'medium', title: 'When it was taken', value: describeDate(dt), detail: 'One date says little. Several photos with dates and times can show a routine: when you leave, when you are home, when you are away.' });
      }
      const owner = x.exif[0xA430] || x.ifd0[0x013B];
      if (owner) f.push({ id: 'owner', level: 'high', title: 'A person\'s name', value: String(owner), detail: 'The camera or an app wrote an owner or artist name into the file.' });
      const serial = x.exif[0xA431] || x.exif[0xA435];
      if (serial) f.push({ id: 'serial', level: 'medium', title: 'Camera serial number', value: String(serial), detail: 'A serial number can link this photo to other photos from the same camera, even ones posted under another name.' });
      if (x.thumbnail && x.thumbnail.length) {
        f.push({ id: 'thumb', level: 'high', title: 'A hidden preview image', value: kb(x.thumbnail.length), detail: 'Some editing apps crop or blur the photo but leave the old preview inside the file. Check the preview below for anything you meant to cut out.', thumbnail: x.thumbnail });
      }
      const make = x.ifd0[0x010F], model = x.ifd0[0x0110];
      if (make || model) {
        const dev = model && make && String(model).toLowerCase().indexOf(String(make).toLowerCase()) === 0 ? String(model) : [make, model].filter(Boolean).join(' ');
        f.push({ id: 'device', level: 'low', title: 'The phone or camera', value: dev, detail: 'Usually harmless on its own, but it narrows down who could have taken the photo.' });
      }
      if (x.ifd0[0x0131]) f.push({ id: 'software', level: 'low', title: 'Software used', value: String(x.ifd0[0x0131]), detail: 'The app or firmware that last saved the photo.' });
      if (x.exif[0xA420]) f.push({ id: 'uid', level: 'low', title: 'A unique photo ID', value: String(x.exif[0xA420]).slice(0, 40), detail: 'An ID that can match copies of the same photo.' });
    } else if (rep.exifDamaged) {
      f.push({ id: 'exif-damaged', level: 'medium', title: 'Damaged camera data', value: 'could not be read', detail: 'The file carries a camera data block that Unpin could not read. Removing it is still safe.' });
    }
    if (rep.trailing) {
      f.push({ id: 'trailing', level: 'high', title: 'Extra data after the picture', value: kb(rep.trailing.size), detail: rep.trailing.hint + ' Most image viewers never show it, but it travels with the file.' });
    }
    if (rep.xmp) {
      const place = rep.xmp.found.filter((k) => k.kind === 'place');
      const list = rep.xmp.found.map((k) => k.label);
      f.push({
        id: 'xmp', level: place.length ? 'high' : 'medium', title: 'Editing and description data (XMP)',
        value: list.length ? list.slice(0, 6).join(', ') : kb(rep.xmp.size),
        detail: place.length ? 'This block repeats location details in a second place, so removing only the camera data would not be enough.' : 'Apps use this block for edit history, titles and descriptions.',
      });
    }
    if (rep.iptc && rep.iptc.length) {
      const place = rep.iptc.some((k) => k.kind === 'place' || k.kind === 'person');
      f.push({ id: 'iptc', level: place ? 'high' : 'medium', title: 'Caption and credit fields (IPTC)', value: rep.iptc.slice(0, 4).map((k) => k.label + ': ' + k.value).join('; '), detail: 'Photo apps and newsrooms use these fields for captions, places and names.' });
    }
    for (const c of rep.comments) {
      if (c.trim()) f.push({ id: 'comment', level: 'medium', title: 'A text comment', value: c.slice(0, 120), detail: 'Free text stored inside the file.' });
    }
    for (const t of rep.pngText) {
      f.push({ id: 'pngtext', level: 'medium', title: 'Text stored in the image', value: t.key + (t.value ? ': ' + t.value.slice(0, 100) : ''), detail: 'Screenshot and editing tools sometimes write text such as the software name, a comment or a time here.' });
    }
    if (rep.otherBlocks.length) {
      const total = rep.otherBlocks.reduce((s, o) => s + o.size, 0);
      f.push({ id: 'other', level: 'low', title: 'Other hidden blocks', value: rep.otherBlocks.length + ' block' + (rep.otherBlocks.length > 1 ? 's' : '') + ', ' + kb(total), detail: 'Vendor-specific data that Unpin cannot read in detail. It is not needed to show the picture.' });
    }
    const m = DATE_IN_NAME.exec(rep.fileName || '');
    if (m) {
      f.push({ id: 'filename', level: 'low', title: 'A date in the file name', value: rep.fileName, detail: 'The name itself can say when the photo was taken. Unpin gives the cleaned copy a neutral name.' });
    }
    const order = { high: 0, medium: 1, low: 2 };
    return f.sort((a, b2) => order[a.level] - order[b2.level]);
  }

  // Finding ids that live inside the file (the file name is not part of the file).
  function hiddenFindings(rep) { return rep.findings.filter((x) => x.id !== 'filename'); }

  function clean(input) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    const fmt = detectFormat(b);
    if (fmt === 'jpeg') return cleanJpeg(b);
    if (fmt === 'png') return cleanPng(b);
    if (fmt === 'webp') return cleanWebp(b);
    throw new MetaError('Unpin cannot clean this file type.');
  }

  // The bytes that make up the picture itself, used to prove a cleaned copy has the same picture.
  function pictureFingerprint(input) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    const fmt = detectFormat(b);
    let pieces = [];
    if (fmt === 'jpeg') {
      const { segs } = scanJpeg(b);
      pieces = segs.filter((s) => s.kind === 'image').map((s) => b.subarray(s.start, s.end));
    } else if (fmt === 'png') {
      pieces = scanPng(b).chunks.filter((c) => c.type === 'IHDR' || c.type === 'PLTE' || c.type === 'IDAT' || c.type === 'tRNS').map((c) => b.subarray(c.start, c.end));
    } else if (fmt === 'webp') {
      pieces = scanWebp(b).chunks.filter((c) => /^(VP8 |VP8L|ALPH|ANIM|ANMF)$/.test(c.type)).map((c) => b.subarray(c.start, c.end));
    } else return null;
    let h = 0x811c9dc5, n = 0;
    for (const p of pieces) {
      for (let i = 0; i < p.length; i++) { h ^= p[i]; h = Math.imul(h, 0x01000193) >>> 0; }
      n += p.length;
    }
    return { length: n, hash: h.toString(16).padStart(8, '0') };
  }

  function cleanName(index, format) {
    const ext = { jpeg: 'jpg', png: 'png', webp: 'webp' }[format] || 'bin';
    return 'photo-' + index + '-unpinned.' + ext;
  }

  const api = { analyze, clean, cleanName, hiddenFindings, pictureFingerprint, detectFormat, parseTiff, gpsFrom, describeDate, parseExifDate, kb, MetaError, MAX_BYTES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.UnpinMeta = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
