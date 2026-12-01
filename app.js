/* Unpin page logic. All work happens in this tab; nothing is sent anywhere. */
(function () {
  'use strict';
  const M = window.UnpinMeta;
  const $ = (id) => document.getElementById(id);
  const resultsEl = $('results');
  const headEl = $('resultsHead');
  const announce = $('announce');
  const urls = new Set();
  let counter = 0;

  const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' };
  const LEVEL_LABEL = { high: 'High', medium: 'Check', low: 'Minor' };

  function blobUrl(bytes, type) {
    const u = URL.createObjectURL(new Blob([bytes], { type }));
    urls.add(u);
    return u;
  }
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function tag(level, text) { return el('span', 'tag tag-' + level, text); }

  // ---------- samples ----------
  function b64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  const SAMPLE_LABELS = {
    'PXL_20261117_074215123.MP.jpg': ['Sneakers for sale', 'motion photo from a phone'],
    'desk-lamp-listing.jpg': ['Cropped desk photo', 'location turned off'],
    'bus-times-screenshot.png': ['Screenshot', 'nothing hidden'],
    'damaged-download.jpg': ['Damaged download', 'file cut off'],
  };
  (window.UNPIN_SAMPLES || []).forEach((s) => {
    const btn = el('button', 'sample-btn');
    btn.type = 'button';
    const [title, sub] = SAMPLE_LABELS[s.name] || [s.name, ''];
    btn.append(document.createTextNode(title), el('small', '', sub));
    btn.title = s.note;
    btn.dataset.sample = s.name;
    btn.addEventListener('click', () => processFile(b64ToBytes(s.b64), s.name, true));
    $('sampleRow').append(btn);
  });

  // ---------- file input + drag and drop ----------
  $('file').addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });
  const drop = $('drop');
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('is-over')));
  drop.addEventListener('drop', (e) => { e.preventDefault(); handleFiles(e.dataTransfer.files); });
  // A photo dropped elsewhere on the page should not make the browser navigate away to it.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); if (!drop.contains(e.target)) handleFiles(e.dataTransfer.files); });

  async function handleFiles(list) {
    const files = Array.from(list || []);
    for (const f of files) {
      if (f.size > M.MAX_BYTES) { processFile(new Uint8Array(0), f.name, false, 'This file is larger than ' + M.kb(M.MAX_BYTES) + '. Unpin checks photos up to that size.'); continue; }
      try {
        const buf = await f.arrayBuffer();
        processFile(new Uint8Array(buf), f.name, false);
      } catch (e) {
        processFile(new Uint8Array(0), f.name, false, 'The browser could not read this file.');
      }
    }
  }

  $('clearAll').addEventListener('click', () => {
    resultsEl.replaceChildren();
    for (const u of urls) URL.revokeObjectURL(u);
    urls.clear();
    headEl.hidden = true;
    announce.textContent = 'All photos cleared from the page.';
    $('chooseLabel').focus();
  });

  // ---------- one card per file ----------
  function processFile(bytes, name, isSample, readError) {
    const rep = readError ? { fileName: name, size: 0, format: 'other', findings: [], error: readError } : M.analyze(bytes, name);
    const card = $('cardTpl').content.firstElementChild.cloneNode(true);
    const index = ++counter;
    card.querySelector('.card-name').textContent = name;
    const fmt = rep.format === 'other' ? 'Unknown type' : rep.format.toUpperCase();
    card.querySelector('.card-meta').textContent = fmt + ' · ' + M.kb(rep.size) + (isSample ? ' · synthetic sample' : '');

    const status = card.querySelector('.card-status');
    const hidden = rep.error ? [] : M.hiddenFindings(rep);
    const highs = hidden.filter((f) => f.level === 'high').length;
    if (rep.error) setStatus(status, 'high', 'Not changed');
    else if (!rep.canClean) setStatus(status, 'info', 'Check only');
    else if (highs) setStatus(status, 'high', highs + ' high-risk ' + (highs > 1 ? 'details' : 'detail'));
    else if (hidden.length) setStatus(status, 'medium', hidden.length + ' to check');
    else setStatus(status, 'ok', 'Nothing hidden');

    // preview
    const fig = card.querySelector('.preview');
    const img = fig.querySelector('img');
    const cap = fig.querySelector('figcaption');
    if (!rep.error && rep.size) {
      img.alt = 'Preview of ' + name;
      img.addEventListener('error', () => { img.remove(); cap.textContent = 'This browser cannot display this file type, so there is no preview.'; }, { once: true });
      img.src = blobUrl(bytes, MIME[rep.format] || 'application/octet-stream');
      cap.textContent = 'The picture as anyone will see it.';
    } else {
      img.remove();
      cap.textContent = 'No preview.';
    }

    const list = card.querySelector('.findings');
    const main = card.querySelector('.card-main');
    const actions = card.querySelector('.actions');
    if (rep.error) {
      card.querySelector('.find-title').textContent = 'Could not check this file';
      list.replaceWith(el('p', 'error-note', rep.error));
    } else {
      if (!rep.findings.length) {
        list.replaceWith(el('p', 'empty-note', 'No hidden details found in this file. It can still show things in the picture itself, so check it against the list further down.'));
      } else {
        rep.findings.forEach((f) => list.append(renderFinding(f)));
        if (!hidden.length) list.before(el('p', 'empty-note', 'No hidden details found inside the file.'));
      }
      if (rep.warnings && rep.warnings.length) main.insertBefore(el('p', 'info-note', 'Some data was damaged and skipped: ' + rep.warnings.join(' ')), actions);
      if (!rep.canClean) {
        actions.append(el('p', 'info-note', rep.cannotCleanReason));
      } else if (rep.findings.length) {
        const btn = el('button', 'btn btn-primary', hidden.length ? 'Remove hidden details' : 'Save a copy with a neutral name');
        btn.type = 'button';
        btn.addEventListener('click', () => cleanAndVerify(card, bytes, rep, index, btn, status));
        actions.append(btn);
      }
    }

    resultsEl.prepend(card);
    headEl.hidden = false;
    const summary = rep.error ? 'could not be checked.' : (hidden.length ? hidden.length + ' hidden ' + (hidden.length > 1 ? 'details' : 'detail') + ' found.' : 'no hidden details found.');
    announce.textContent = 'Checked ' + name + ': ' + summary;
    card.scrollIntoView({ block: 'nearest' });
  }

  function setStatus(node, level, text) {
    node.className = 'tag card-status tag-' + level;
    node.textContent = text;
  }

  function renderFinding(f) {
    const li = el('li', 'finding');
    li.dataset.id = f.id;
    li.append(tag(f.level, LEVEL_LABEL[f.level]));
    const body = el('div');
    body.append(el('p', 'f-title', f.title), el('p', 'f-value', f.value), el('p', 'f-detail', f.detail));
    li.append(body);
    if (f.gps) {
      const extra = el('div', 'f-extra');
      const a = el('a', '', 'Show this spot on OpenStreetMap');
      a.href = 'https://www.openstreetmap.org/?mlat=' + f.gps.lat.toFixed(5) + '&mlon=' + f.gps.lon.toFixed(5) + '#map=17/' + f.gps.lat.toFixed(5) + '/' + f.gps.lon.toFixed(5);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      extra.append(a, el('small', '', 'Optional. Opens openstreetmap.org in a new tab, which sends these coordinates to that site. Unpin itself sends nothing.'));
      li.append(extra);
    }
    if (f.thumbnail) {
      const extra = el('figure', 'f-extra thumb-box');
      const t = document.createElement('img');
      t.alt = 'The hidden preview image stored inside the file';
      t.addEventListener('error', () => { t.remove(); }, { once: true });
      t.src = blobUrl(f.thumbnail, 'image/jpeg');
      extra.append(t, el('figcaption', '', 'Hidden preview stored in the file. Compare it with the picture on the left.'));
      li.append(extra);
    }
    return li;
  }

  function cleanAndVerify(card, bytes, rep, index, btn, status) {
    const box = card.querySelector('.verify');
    box.replaceChildren();
    box.classList.remove('bad');
    box.hidden = false;
    let out, after, same;
    try {
      out = M.clean(bytes);
      after = M.analyze(out.bytes, M.cleanName(index, rep.format));
      const a = M.pictureFingerprint(bytes), b = M.pictureFingerprint(out.bytes);
      same = a && b && a.hash === b.hash && a.length === b.length;
    } catch (e) {
      box.classList.add('bad');
      box.append(el('h5', '', 'Cleaning failed'), el('p', '', 'Unpin could not make a clean copy (' + e.message + '). Your original file was not changed.'));
      return;
    }
    const before = M.hiddenFindings(rep);
    const left = after.error ? [{ title: 'the clean copy could not be read back' }] : M.hiddenFindings(after);
    if (left.length || !same) {
      box.classList.add('bad');
      box.append(el('h5', '', 'Do not share this copy'));
      const ul = el('ul');
      left.forEach((f) => ul.append(el('li', '', 'Still present: ' + f.title)));
      if (!same) ul.append(el('li', '', 'The picture data changed during cleaning, which should not happen.'));
      box.append(ul);
      return;
    }

    const h = el('h5');
    h.append(tag('ok', 'Checked'), document.createTextNode(' The clean copy was read again from scratch: 0 of ' + before.length + ' hidden ' + (before.length === 1 ? 'detail' : 'details') + ' left.'));
    box.append(h);
    if (before.length) {
      const ul = el('ul');
      before.forEach((f) => ul.append(el('li', '', 'Removed: ' + f.title.charAt(0).toLowerCase() + f.title.slice(1))));
      box.append(ul);
    }
    const kept = ['the picture itself, byte for byte (same ' + M.kb(M.pictureFingerprint(out.bytes).length) + ' of image data)'];
    if (out.orientation > 1) kept.push('the rotation flag, so the photo stays upright');
    if (out.colourProfile) kept.push('the colour profile');
    const keptP = el('p', '', 'Kept: ' + kept.join('; ') + '.');
    keptP.className = 'f-detail';
    box.append(keptP);
    box.append(el('p', 'sizes', M.kb(rep.size) + ' → ' + M.kb(out.bytes.length) + '   ·   new name: ' + M.cleanName(index, rep.format)));

    const a = el('a', 'btn btn-primary', 'Download clean copy');
    a.href = blobUrl(out.bytes, MIME[rep.format]);
    a.download = M.cleanName(index, rep.format);
    box.append(a);
    btn.remove();
    setStatus(status, 'ok', 'Cleaned');
    announce.textContent = 'Clean copy ready for ' + rep.fileName + '. 0 hidden details left.';
    a.focus();
  }
})();
