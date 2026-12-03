// Profiles, drive memory (unplugged drives), tidy files and storage report.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

/* ---------------- Profiles ----------------
 * Watch progress, "remove from Continue watching" and last played are per person.
 * The active profile's data lives in store.data.progress (as before), the others in profileData.
 */
const PROFILE_KEYS = ['progress', 'dismissed', 'lastPlayed', 'bookProgress', 'audioRecent', 'likes'];
function ensureProfiles(store) {
  const d = store.data;
  if (!Array.isArray(d.profiles) || !d.profiles.length) d.profiles = [{ id: 'main', name: 'Me', hue: 35, kids: false }];
  if (!d.profiles.find(p => p.id === d.activeProfile)) d.activeProfile = d.profiles[0].id;
  d.profileData ||= {};
}
function switchProfile(store, id) {
  ensureProfiles(store);
  const d = store.data;
  if (!d.profiles.find(p => p.id === id) || id === d.activeProfile) return;
  d.profileData[d.activeProfile] = Object.fromEntries(PROFILE_KEYS.map(k => [k, d[k] || {}]));
  const next = d.profileData[id] || {};
  for (const k of PROFILE_KEYS) d[k] = next[k] || {};
  delete d.profileData[id];
  d.activeProfile = id;
  store.save();
}
function saveProfile(store, p) {
  ensureProfiles(store);
  const d = store.data;
  const name = String(p.name || '').trim().slice(0, 24) || 'Profile';
  if (p.id && d.profiles.find(x => x.id === p.id)) {
    Object.assign(d.profiles.find(x => x.id === p.id), { name, hue: +p.hue || 0, kids: !!p.kids });
  } else {
    d.profiles.push({ id: 'p' + Date.now().toString(36), name, hue: +p.hue || 0, kids: !!p.kids });
  }
  store.save();
}
function removeProfile(store, id) {
  ensureProfiles(store);
  const d = store.data;
  if (d.profiles.length < 2) return;
  if (d.activeProfile === id) switchProfile(store, d.profiles.find(p => p.id !== id).id);
  d.profiles = d.profiles.filter(p => p.id !== id);
  delete d.profileData[id];
  store.save();
}

/* ---------------- Rewriting file paths everywhere (used by drive letter changes and tidy) ---------------- */
function remapFile(store, from, to) {
  const d = store.data;
  for (const it of Object.values(d.items)) {
    if (it.type === 'movie') it.files = it.files.map(f => f === from ? to : f);
    else for (const e of Object.values(it.episodes)) if (e.path === from) e.path = to;
  }
  const bags = [d.progress, ...Object.values(d.profileData || {}).map(p => p.progress || {})];
  for (const b of bags) if (b && b[from]) { b[to] = b[from]; delete b[from]; }
  if (d.subTried?.[from]) { d.subTried[to] = d.subTried[from]; delete d.subTried[from]; }
}
function remapPrefix(store, oldRoot, newRoot) {
  const d = store.data;
  const swap = p => p === oldRoot || p.startsWith(oldRoot + path.sep) || p.startsWith(oldRoot + '/') ? newRoot + p.slice(oldRoot.length) : p;
  d.folders = d.folders.map(swap);
  for (const it of Object.values(d.items)) {
    if (it.root) it.root = swap(it.root);
    if (it.type === 'movie') it.files = it.files.map(swap);
    else for (const e of Object.values(it.episodes)) e.path = swap(e.path);
  }
  const fix = bag => { if (!bag) return; for (const k of Object.keys(bag)) { const n = swap(k); if (n !== k) { bag[n] = bag[k]; delete bag[k]; } } };
  fix(d.progress); fix(d.subTried);
  for (const p of Object.values(d.profileData || {})) fix(p.progress);
  if (d.drives?.[oldRoot]) { d.drives[newRoot] = d.drives[oldRoot]; delete d.drives[oldRoot]; }
}

/* ---------------- Drives: remember which disk a folder is on ---------------- */
const driveOf = root => (/^[a-z]:/i.test(root) ? root.slice(0, 2).toUpperCase() : null);
function volInfo(letter) {
  return new Promise(res => {
    if (process.platform !== 'win32' || !letter) return res(null);
    execFile('cmd.exe', ['/d', '/c', 'vol', letter], { windowsHide: true, timeout: 4000 }, (err, out) => {
      if (err && !out) return res(null);
      const label = /Volume in drive \w+ is (.+)/i.exec(out)?.[1]?.trim() || null;
      const serial = /Serial Number is ([0-9A-F-]+)/i.exec(out)?.[1] || null;
      res(serial ? { label, serial } : null);
    });
  });
}
// Called on each scan: remember drive names for connected folders, and follow a drive whose letter changed.
async function syncDrives(store) {
  const d = store.data;
  d.drives ||= {};
  for (const root of [...d.folders]) {
    const letter = driveOf(root);
    if (!letter) continue;
    if (fs.existsSync(root)) {
      const info = await volInfo(letter);
      if (info) d.drives[root] = { ...info, letter, seen: Date.now() };
      continue;
    }
    // Missing: was this drive plugged in under a different letter?
    const known = d.drives[root];
    if (!known?.serial) continue;
    for (let c = 67; c <= 90; c++) {
      const L = String.fromCharCode(c) + ':';
      if (L === letter || !fs.existsSync(L + '\\')) continue;
      const info = await volInfo(L);
      const moved = L + root.slice(2);
      if (info?.serial === known.serial && fs.existsSync(moved) && !d.folders.includes(moved)) {
        remapPrefix(store, root, moved);
        d.drives[moved] = { ...info, letter: L, seen: Date.now() };
        break;
      }
    }
  }
  store.save();
}

/* ---------------- Storage ---------------- */
async function storageReport(store) {
  const d = store.data;
  const items = [];
  for (const it of Object.values(d.items)) {
    const files = it.type === 'movie' ? it.files : Object.values(it.episodes).map(e => e.path);
    let size = 0, online = true;
    for (const f of files) { try { size += (await fsp.stat(f)).size; } catch { online = false; } }
    items.push({ id: it.id, size, online, files: files.length });
  }
  const roots = [];
  for (const root of d.folders) {
    let free = null, total = null;
    try { const s = await fsp.statfs(root); free = s.bavail * s.bsize; total = s.blocks * s.bsize; } catch { /* offline or unsupported */ }
    roots.push({ root, free, total, online: fs.existsSync(root), drive: d.drives?.[root] || null,
      used: items.filter(i => d.items[i.id]?.root === root).reduce((n, i) => n + i.size, 0) });
  }
  return { at: Date.now(), roots, items };
}

/* ---------------- Tidy files: Title (Year)/Title (Year).ext and Show/Season 01/Show - S01E01.ext ---------------- */
const SUBS = /\.(srt|ass|ssa|vtt|sub|idx)$/i;
const clean = s => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim();
const pad = n => String(n).padStart(2, '0');
const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function tidyPlan(store, ids) {
  const d = store.data;
  const out = [];
  const taken = new Set();
  const list = ids?.length ? ids.map(id => d.items[id]).filter(Boolean) : Object.values(d.items);
  for (const it of list) {
    if (!it.root || !fs.existsSync(it.root)) continue;
    const title = clean(it.meta?.title || it.title);
    if (!title) continue;
    if (it.type === 'movie') {
      const y = it.meta?.year || it.year;
      const name = y ? `${title} (${y})` : title;
      it.files.forEach((f, i) => {
        const ext = path.extname(f);
        const to = path.join(it.root, name, (it.files.length > 1 ? `${name} - part ${i + 1}` : name) + ext);
        if (!same(f, to)) out.push({ id: it.id, from: f, to });
      });
    } else {
      for (const e of Object.values(it.episodes)) {
        const ext = path.extname(e.path);
        const code = `S${pad(e.season)}E${pad(e.episode)}${e.episodeEnd ? '-E' + pad(e.episodeEnd) : ''}`;
        const epTitle = clean(it.meta?.seasons?.[e.season]?.episodes?.[e.episode]?.title || '');
        const to = path.join(it.root, title, e.season ? `Season ${pad(e.season)}` : 'Specials', `${title} - ${code}${epTitle ? ' - ' + epTitle : ''}${ext}`);
        if (!same(e.path, to)) out.push({ id: it.id, from: e.path, to });
      }
    }
  }
  // Never overwrite: drop anything whose target already exists or is planned twice
  return out.filter(m => {
    const k = m.to.toLowerCase();
    if (taken.has(k) || fs.existsSync(m.to)) return false;
    taken.add(k);
    return fs.existsSync(m.from);
  });
}

async function moveOne(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await fsp.rename(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(from, to); await fsp.unlink(from);
  }
}
async function removeIfEmpty(dir, stopAt) {
  while (dir && !same(dir, stopAt) && dir.length > stopAt.length) {
    try { if ((await fsp.readdir(dir)).length) return; await fsp.rmdir(dir); } catch { return; }
    dir = path.dirname(dir);
  }
}
async function tidyApply(store, moves) {
  const done = [], failed = [];
  for (const m of moves) {
    if (!fs.existsSync(m.from) || fs.existsSync(m.to)) { failed.push({ ...m, error: 'Changed since the preview' }); continue; }
    try {
      await moveOne(m.from, m.to);
      const log = { from: m.from, to: m.to, extra: [] };
      // Subtitle files next to the video travel with it (Movie.srt, Movie.en.srt …)
      const base = path.parse(m.from).name, dir = path.dirname(m.from), nb = path.parse(m.to).name;
      for (const f of await fsp.readdir(dir).catch(() => [])) {
        if (!SUBS.test(f) || !f.startsWith(base)) continue;
        const src = path.join(dir, f), dst = path.join(path.dirname(m.to), nb + f.slice(base.length));
        if (!fs.existsSync(dst)) { await moveOne(src, dst).catch(() => {}); log.extra.push({ from: src, to: dst }); }
      }
      remapFile(store, m.from, m.to);
      done.push(log);
      const root = store.data.items[m.id]?.root;
      if (root) await removeIfEmpty(dir, root);
    } catch (e) { failed.push({ ...m, error: e.code === 'EBUSY' || e.code === 'EPERM' ? 'File is open in another program' : e.message }); }
  }
  if (done.length) store.data.tidyLog = { at: Date.now(), moves: done };
  store.save();
  return { done: done.length, failed };
}
async function tidyUndo(store) {
  const log = store.data.tidyLog;
  if (!log) return { done: 0 };
  let n = 0;
  for (const m of [...log.moves].reverse()) {
    try {
      if (fs.existsSync(m.to) && !fs.existsSync(m.from)) { await moveOne(m.to, m.from); remapFile(store, m.to, m.from); n++; }
      for (const x of m.extra) if (fs.existsSync(x.to) && !fs.existsSync(x.from)) await moveOne(x.to, x.from).catch(() => {});
      const root = store.data.folders.find(r => m.to.startsWith(r));
      if (root) await removeIfEmpty(path.dirname(m.to), root);
    } catch { /* leave it where it is */ }
  }
  delete store.data.tidyLog;
  store.save();
  return { done: n };
}

module.exports = { ensureProfiles, switchProfile, saveProfile, removeProfile, syncDrives, storageReport, tidyPlan, tidyApply, tidyUndo, remapPrefix, remapFile };
