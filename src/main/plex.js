// "Switch from Plex in 2 minutes": sign in with Plex, read what you've watched, mark the same titles watched here.

const crypto = require('crypto');

const PRODUCT = 'Showtrove';
function clientId(store) { return (store.data.plexClientId ||= crypto.randomUUID()); }
const hdr = (store, token) => ({ Accept: 'application/json', 'X-Plex-Product': PRODUCT, 'X-Plex-Client-Identifier': clientId(store), ...(token ? { 'X-Plex-Token': token } : {}) });

async function getJson(url, headers, ms = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal });
    if (!r.ok) throw new Error(`Plex said ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// Step 1: a PIN the person approves in their browser
async function startLogin(store) {
  const r = await fetch('https://plex.tv/api/v2/pins?strong=true', { method: 'POST', headers: hdr(store) });
  if (!r.ok) throw new Error('Couldn\'t reach Plex. Check your internet.');
  const pin = await r.json();
  const url = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(clientId(store))}&code=${encodeURIComponent(pin.code)}&context%5Bdevice%5D%5Bproduct%5D=${PRODUCT}`;
  return { id: pin.id, url };
}
// Step 2: wait until they've approved it (the token stays only in memory)
async function waitLogin(store, id, { tries = 90 } = {}) {
  for (let i = 0; i < tries; i++) {
    const p = await getJson(`https://plex.tv/api/v2/pins/${id}`, hdr(store)).catch(() => null);
    if (p?.authToken) return p.authToken;
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error('Plex sign-in timed out. Try again.');
}

// Step 3: find the person's servers and a connection that answers
async function servers(store, token) {
  const list = await getJson('https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1', hdr(store, token));
  return list.filter(r => /server/.test(r.provides)).map(r => ({
    name: r.name, owned: r.owned, token: r.accessToken || token,
    uris: [...(r.connections || [])].sort((a, b) => (b.local - a.local) || (a.relay - b.relay)).map(c => c.uri)
  }));
}
async function reach(store, srv) {
  for (const uri of ['http://127.0.0.1:32400', ...srv.uris]) {
    try { await getJson(`${uri}/identity`, hdr(store, srv.token), 3500); return uri; } catch { /* next */ }
  }
  throw new Error(`Couldn't connect to "${srv.name}". Is Plex running?`);
}

const norm = s => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
const base = f => String(f || '').split(/[\\/]/).pop().toLowerCase();

// Step 4: read watched state and copy it over
async function importWatched(store, srv, onProgress) {
  const uri = await reach(store, srv);
  const H = hdr(store, srv.token);
  const secs = (await getJson(`${uri}/library/sections`, H)).MediaContainer?.Directory || [];
  const plexMovies = [], plexEps = [];
  for (const s of secs) {
    if (s.type === 'movie') plexMovies.push(...((await getJson(`${uri}/library/sections/${s.key}/all?includeGuids=1`, H, 30000)).MediaContainer?.Metadata || []));
    if (s.type === 'show') plexEps.push(...((await getJson(`${uri}/library/sections/${s.key}/all?type=4&includeGuids=1`, H, 60000)).MediaContainer?.Metadata || []));
    onProgress?.({ step: `Reading ${s.title}…` });
  }
  const items = Object.values(store.data.items);
  const byTmdb = new Map(), byImdb = new Map(), byTitle = new Map(), byFile = new Map(), shows = new Map();
  for (const it of items) {
    if (it.type === 'movie') {
      if (it.meta?.tmdbId) byTmdb.set(String(it.meta.tmdbId), it);
      if (it.meta?.imdbId) byImdb.set(it.meta.imdbId, it);
      byTitle.set(norm(it.meta?.title || it.title) + '|' + (it.meta?.year || it.year || ''), it);
      for (const f of it.files) byFile.set(base(f), { it, file: f });
    } else {
      shows.set(norm(it.meta?.title || it.title), it);
      shows.set(norm(it.title), it);
      for (const e of Object.values(it.episodes)) byFile.set(base(e.path), { it, file: e.path });
    }
  }
  const progress = store.data.progress ||= {};
  let movies = 0, episodes = 0, partial = 0, unmatched = 0;
  const apply = (file, m) => {
    const dur = (m.duration || 0) / 1000;
    const prev = progress[file];
    const plexAt = (m.lastViewedAt || 0) * 1000;
    if (prev && prev.at > plexAt) return false; // you watched it here more recently
    if (m.viewCount > 0 && !m.viewOffset) { progress[file] = { pos: dur || 1, dur: dur || 1, watched: true, at: plexAt || Date.now() }; return 'done'; }
    if (m.viewOffset > 0 && dur) { progress[file] = { pos: m.viewOffset / 1000, dur, at: plexAt || Date.now() }; return 'part'; }
    return false;
  };
  for (const m of plexMovies) {
    if (!(m.viewCount > 0 || m.viewOffset > 0)) continue;
    const ids = (m.Guid || []).map(g => g.id);
    const tmdb = ids.find(x => x.startsWith('tmdb://'))?.slice(7), imdb = ids.find(x => x.startsWith('imdb://'))?.slice(7);
    const part = m.Media?.[0]?.Part?.[0]?.file;
    let it = (tmdb && byTmdb.get(tmdb)) || (imdb && byImdb.get(imdb)) || byTitle.get(norm(m.title) + '|' + (m.year || '')) || byFile.get(base(part))?.it;
    if (!it) { unmatched++; continue; }
    const r = apply(it.files[0], m);
    if (r === 'done') movies++; else if (r === 'part') partial++;
  }
  for (const m of plexEps) {
    if (!(m.viewCount > 0 || m.viewOffset > 0)) continue;
    const part = m.Media?.[0]?.Part?.[0]?.file;
    let file = byFile.get(base(part))?.file;
    if (!file) {
      const show = shows.get(norm(m.grandparentTitle));
      file = show?.episodes?.[`${m.parentIndex}x${m.index}`]?.path;
    }
    if (!file) { unmatched++; continue; }
    const r = apply(file, m);
    if (r === 'done') episodes++; else if (r === 'part') partial++;
  }
  store.save();
  return { movies, episodes, partial, unmatched, server: srv.name };
}

module.exports = { startLogin, waitLogin, servers, importWatched };
