/* DJ tools: folder playlists, tempo / key / energy for every song, suggested sets that flow,
   an auto-mixer that beat-matches and blends, and a tracklist you can save once you approve a mix. */
/* global $, $$, esc, icon, img, html, fmtTime, hueOf, toast, api, S, A, AP, Player, findAlbum, rerender, artHtml, shuffleArr */

const DJ = { tab: 'playlists', playlist: null, set: null, draft: null, swapAt: null, analysis: { done: 0, total: 0 } };

/* ================= Song facts ================= */
const ROLE = t => (/\b(intro)\b/i.test(t.title || '') ? 'intro' : /\b(outro)\b/i.test(t.title || '') ? 'outro' : null);
let factsCache = null;
function facts() {
  if (factsCache) return factsCache;
  const an = A.analysis || {}, list = A.tracks.filter(t => t.kind !== 'books');
  const ok = list.map(t => ({ t, a: an[t.path] })).filter(x => x.a && x.a.bpm && !x.a.failed && !x.a.short);
  // energy 1-10: loudness and busyness, ranked against your own library
  const z = (arr, k) => { const v = arr.map(x => x.a[k]); const m = v.reduce((s, x) => s + x, 0) / (v.length || 1); const sd = Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / (v.length || 1)) || 1; return x => (x.a[k] - m) / sd; };
  const zl = z(ok, 'loud'), zd = z(ok, 'density');
  const raw = ok.map(x => ({ x, s: 0.6 * zl(x) + 0.4 * zd(x) })).sort((p, q) => p.s - q.s);
  const map = new Map();
  raw.forEach((r, i) => map.set(r.x.t.path, Math.max(1, Math.min(10, Math.round(1 + 9 * (raw.length > 1 ? i / (raw.length - 1) : 0.5))))));
  factsCache = new Map(list.map(t => {
    const a = an[t.path];
    return [t.path, a && a.bpm ? { ...a, energy: map.get(t.path) || 5, stars: A.ratings?.[t.path] || 0, role: ROLE(t),
      hasIntro: a.introEnd >= 8, hasOutro: a.dur - a.outroStart >= 8 } : { pending: !a, failed: !!a?.failed, stars: A.ratings?.[t.path] || 0, role: ROLE(t) }];
  }));
  return factsCache;
}
const F = t => facts().get(t.path) || {};
function resetFacts() { factsCache = null; }

/* Camelot wheel: how well two keys sit together */
function camelot(c) { const m = /^(\d{1,2})([AB])$/.exec(c || ''); return m ? { n: +m[1], l: m[2] } : null; }
function keyMatch(a, b) {
  const x = camelot(a), y = camelot(b); if (!x || !y) return { score: 0.3, label: '' };
  const d = ((y.n - x.n) % 12 + 12) % 12;
  if (x.n === y.n && x.l === y.l) return { score: 1, label: 'Same key' };
  if (x.l === y.l && (d === 1 || d === 11)) return { score: 0.92, label: 'Harmonic' };
  if (x.n === y.n) return { score: 0.85, label: x.l === 'A' ? 'Major lift' : 'Minor shift' };
  if (x.l === y.l && d === 2) return { score: 0.55, label: 'Energy boost' };
  if (x.l === y.l && d === 7) return { score: 0.5, label: 'Key lift' };
  return { score: 0.12, label: 'Key clash' };
}
const keyHue = c => { const k = camelot(c); return k ? (k.n * 30 + (k.l === 'A' ? 0 : 12)) % 360 : 0; };
const keyChip = c => c ? `<span class="kchip ${camelot(c)?.l === 'B' ? 'maj' : ''}" style="--kh:${keyHue(c)}" title="Key ${esc(c)}">${esc(c)}</span>` : '';
const energyDots = e => e ? `<span class="edots" title="Energy ${e}/10">${[2, 4, 6, 8, 10].map(v => `<i class="${e >= v - 1 ? 'on' : ''}"></i>`).join('')}</span>` : '';
const stars = (path, n) => `<span class="stars" data-rate="${esc(path)}">${[1, 2, 3, 4, 5].map(i => `<button data-star="${i}" class="${i <= n ? 'on' : ''}" aria-label="${i} star${i > 1 ? 's' : ''}">★</button>`).join('')}</span>`;

/* ================= Folder playlists ================= */
function folderPlaylists() {
  const roots = (A.folders || []).filter(f => f.kind !== 'books').map(f => f.path);
  const groups = new Map();
  for (const t of A.tracks) {
    if (t.kind === 'books') continue;
    const dir = t.path.replace(/[\\/][^\\/]+$/, '');
    const g = groups.get(dir) || { id: 'f:' + dir, dir, tracks: [] };
    g.tracks.push(t); groups.set(dir, g);
  }
  return [...groups.values()].map(g => {
    const root = roots.find(r => g.dir.startsWith(r)) || '';
    const rel = g.dir.slice(root.length).replace(/^[\\/]/, '') || g.dir.split(/[\\/]/).pop();
    g.name = rel.split(/[\\/]/).slice(-2).join(' / ');
    g.tracks.sort((a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 999) - (b.track || 999) || a.title.localeCompare(b.title));
    g.covers = [...new Set(g.tracks.map(t => t.cover).filter(Boolean))].slice(0, 4);
    g.duration = g.tracks.reduce((s, t) => s + (t.duration || 0), 0);
    return g;
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}
function likedPlaylist() {
  const tracks = Object.entries(A.likes || {}).sort((a, b) => b[1] - a[1]).map(([p]) => A.tracks.find(t => t.path === p)).filter(Boolean);
  return { id: 'likes', name: 'Liked songs', liked: true, tracks, covers: [...new Set(tracks.map(t => t.cover).filter(Boolean))].slice(0, 4), duration: tracks.reduce((s, t) => s + (t.duration || 0), 0) };
}
const findPlaylist = id => (id === 'likes' ? likedPlaylist() : folderPlaylists().find(p => p.id === id));
function mosaic(covers, seed) {
  if (!covers.length) return `<span class="art-fallback" style="--h:${hueOf(seed)}">${icon('note')}</span>`;
  if (covers.length < 4) return `<img src="${img(covers[0])}" alt="" loading="lazy">`;
  return `<span class="mosaic">${covers.map(c => `<img src="${img(c)}" alt="" loading="lazy">`).join('')}</span>`;
}
function bpmRange(list) {
  const b = list.map(t => F(t).bpm).filter(Boolean).sort((x, y) => x - y);
  if (!b.length) return '';
  const lo = Math.round(b[Math.floor(b.length * 0.1)]), hi = Math.round(b[Math.floor(b.length * 0.9)]);
  return lo === hi ? `${lo} BPM` : `${lo}–${hi} BPM`;
}

/* ================= Suggested sets ================= */
const VIBES = {
  build: { label: 'Warm-up to peak', curve: p => 3 + 6 * p },
  journey: { label: 'Journey (up, peak, down)', curve: p => (p < 0.7 ? 3 + 6 * (p / 0.7) : 9 - 4 * ((p - 0.7) / 0.3)) },
  peak: { label: 'Peak time', curve: () => 8.5 },
  steady: { label: 'Steady groove', curve: () => 6 },
  chill: { label: 'Chill', curve: () => 2.5 }
};
function buildSet({ pool, minutes, vibe, seedPath = null, jitter = 0.6 }) {
  const cand = pool.filter(t => { const f = F(t); return f.bpm && !f.failed; });
  if (cand.length < 2) return [];
  const curve = VIBES[vibe]?.curve || VIBES.build.curve;
  // the busiest tempo band in this pool keeps the set mixable
  const hist = new Map();
  for (const t of cand) { const k = Math.round(F(t).bpm / 2) * 2; hist.set(k, (hist.get(k) || 0) + 1); }
  const scoreBand = b => cand.filter(t => Math.abs(F(t).bpm / b - 1) <= 0.06).length;
  let band = [...hist.keys()].sort((a, b) => scoreBand(b) - scoreBand(a))[0];
  let first = seedPath ? cand.find(t => t.path === seedPath) : null;
  if (!first) {
    const inBand = cand.filter(t => Math.abs(F(t).bpm / band - 1) <= 0.06);
    const opener = inBand.find(t => F(t).role === 'intro');
    first = opener || [...inBand].sort((a, b) => Math.abs(F(a).energy - curve(0)) - Math.abs(F(b).energy - curve(0)) + (Math.random() - 0.5) * jitter)[0];
  }
  const out = [first], used = new Set([first.path]);
  const target = minutes * 60;
  const planned = () => planMix(out).total;
  while (planned() < target && out.length < cand.length) {
    const cur = out[out.length - 1], fc = F(cur), pos = Math.min(1, planned() / target);
    let best = null, bestS = -1e9;
    for (const t of cand) {
      if (used.has(t.path)) continue;
      const f = F(t);
      const dBpm = Math.abs(f.bpm / fc.bpm - 1) * 100;
      if (dBpm > 8) continue;
      let s = 3 * keyMatch(fc.camelot, f.camelot).score - dBpm / 2 - 0.5 * Math.abs(f.energy - curve(pos)) + ((f.stars || 3) - 3) * 0.45;
      const recent = out.slice(-2).map(x => (x.albumArtist || x.artist || '').toLowerCase());
      if (recent.includes((t.albumArtist || t.artist || '').toLowerCase())) s -= 1.6;
      if (f.role === 'intro') s -= 3;
      if (f.role === 'outro') s += pos > 0.85 ? 2 : -3;
      s += Math.random() * jitter;
      if (s > bestS) { bestS = s; best = t; }
    }
    if (!best) break;
    out.push(best); used.add(best.path);
    if (F(best).role === 'outro') break;
  }
  return polish(out, curve);
}
// Look at the whole set, not just the next song: swap songs while it makes the flow smoother
function setCost(list, curve) {
  let c = 0;
  for (let i = 0; i < list.length; i++) {
    const f = F(list[i]);
    c += 0.35 * Math.abs(f.energy - curve(list.length > 1 ? i / (list.length - 1) : 0));
    if (i) { const p = F(list[i - 1]); c += 3 * (1 - keyMatch(p.camelot, f.camelot).score) + Math.abs(f.bpm / p.bpm - 1) * 50; }
  }
  return c;
}
function polish(list, curve) {
  if (list.length < 4) return list;
  const fixedFirst = F(list[0]).role === 'intro' ? 1 : 0;
  const fixedLast = F(list[list.length - 1]).role === 'outro' ? 1 : 0;
  let best = list.slice(), bestC = setCost(best, curve), improved = true, rounds = 0;
  while (improved && rounds++ < 30) {
    improved = false;
    const lo = fixedFirst, hi = best.length - fixedLast;
    const tryIt = t => { const c = setCost(t, curve); if (c < bestC - 1e-6) { best = t; bestC = c; improved = true; } };
    for (let i = lo; i < hi; i++) {
      for (let j = i + 1; j < hi; j++) {
        let t = best.slice(); [t[i], t[j]] = [t[j], t[i]]; tryIt(t);                          // swap two songs
        t = best.slice(); t.splice(i, j - i + 1, ...best.slice(i, j + 1).reverse()); tryIt(t);  // play a run backwards
      }
      for (let j = lo; j < hi; j++) {                                                          // move one song elsewhere
        if (j === i) continue;
        const t = best.slice(); const [x] = t.splice(i, 1); t.splice(j, 0, x); tryIt(t);
      }
    }
  }
  return best;
}

/* ================= Mix plan: where each blend happens ================= */
function planMix(list) {
  const steps = [];
  let T = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i], f = F(t), nx = list[i + 1], fn = nx ? F(nx) : null;
    const dur = f.dur || t.duration || 0;
    const start = i === 0 ? 0 : (steps[i - 1].nextIn || 0);
    const rate = i === 0 ? 1 : steps[i - 1].rateB;
    let out = dur, len = 0, nextIn = 0, rateB = 1, beatmatch = false, kind = 'end';
    if (nx && f.bpm && fn?.bpm) {
      const r = f.bpm / fn.bpm;
      beatmatch = Math.abs(1 - r) <= 0.08;
      rateB = beatmatch ? r : 1;
      const bar = 240 / f.bpm;
      nextIn = fn.beat0 || 0;
      const outroLen = f.hasOutro ? dur - f.outroStart : 0;
      const introLen = fn.hasIntro ? (fn.introEnd - nextIn) / rateB : 0;
      if (beatmatch) {
        let bars = 16;
        if (outroLen) bars = Math.min(32, Math.max(8, Math.floor(outroLen / bar)));
        if (introLen) bars = Math.min(bars, Math.max(8, Math.floor(introLen / bar)));
        if (!outroLen && !introLen) bars = 8;
        len = bars * bar;
        out = f.hasOutro ? f.outroStart : dur - len - bar;
        // land the blend on a bar line of the outgoing song
        out = f.beat0 + Math.round((out - f.beat0) / bar) * bar;
        kind = 'blend';
      } else {
        len = Math.min(10, dur * 0.1);
        out = (f.hasOutro ? Math.min(f.outroStart + 8 * bar, dur - len) : dur - len - 2);
        kind = 'fade';
      }
      out = Math.max(start + 30, Math.min(out, dur - len));
    }
    steps.push({ t, i, at: T, start, rate, out, len, nextIn, rateB, beatmatch, kind, bpm: f.bpm, key: f.camelot });
    T += (out - start) / (rate || 1);
  }
  const last = steps[steps.length - 1];
  return { steps, total: last ? T - (last.out - last.start) / (last.rate || 1) + ((F(last.t).dur || last.t.duration || 0) - last.start) / (last.rate || 1) : 0 };
}
const clock = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`; };

/* ================= Tracklist text ================= */
function tracklistText(name, list, plan = planMix(list)) {
  const b = list.map(t => F(t).bpm).filter(Boolean);
  const date = new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  const head = [`${name}`, `Mixed in Showtrove · ${date}`, `${list.length} tracks · ${clock(plan.total)}${b.length ? ` · ${Math.round(Math.min(...b))}–${Math.round(Math.max(...b))} BPM` : ''}`, ''];
  const pad = String(list.length).length < 2 ? 2 : String(list.length).length;
  const rows = plan.steps.map((s, i) => {
    const t = s.t, f = F(t);
    const who = t.artist || t.albumArtist || 'Unknown artist';
    const tags = [f.bpm ? `${Math.round(f.bpm)} BPM` : '', f.camelot || ''].filter(Boolean).join(' · ');
    return `${String(i + 1).padStart(pad, '0')}. [${clock(s.at)}] ${who} – ${t.title}${tags ? `  (${tags})` : ''}`;
  });
  return head.concat(rows).join('\n') + '\n';
}
function m3uText(name, list) {
  return ['#EXTM3U', `#PLAYLIST:${name}`, ...list.flatMap(t => [`#EXTINF:${Math.round(t.duration || 0)},${t.artist || ''} - ${t.title}`, t.path])].join('\n') + '\n';
}

/* ================= Views ================= */
function djHtml(tab) {
  const note = DJ.analysis.total ? `<div class="scan-note"><span class="pl-spinner on"></span>Finding tempo and key… ${DJ.analysis.done} of ${DJ.analysis.total}</div>` : '';
  if (DJ.set) return note + setPageHtml();
  if (DJ.playlist) return note + playlistPageHtml(findPlaylist(DJ.playlist));
  if (tab === 'playlists') {
    const pls = folderPlaylists();
    const saved = A.sets || [];
    return `${note}
      ${saved.length ? `<h2 class="row-title grid-title" style="margin-top:6px">Your sets</h2><div class="agrid">${saved.map((s, i) => {
        const tr = s.tracks.map(p => A.tracks.find(t => t.path === p)).filter(Boolean);
        return `<button class="acard" data-openset="${esc(s.id)}" style="--i:${i}"><span class="aart">${mosaic([...new Set(tr.map(t => t.cover).filter(Boolean))].slice(0, 4), s.name)}${s.approved ? `<span class="set-ok">${icon('check')}Approved</span>` : ''}</span><b>${esc(s.name)}</b><small>${tr.length} tracks · ${clock(planMix(tr).total)}</small></button>`;
      }).join('')}</div>` : ''}
      <h2 class="row-title grid-title" ${saved.length ? '' : 'style="margin-top:6px"'}>Playlists</h2>
      <div class="agrid" style="margin-bottom:8px">${(() => { const l = likedPlaylist(); return `<button class="acard" data-pl="likes"><span class="aart likes-art">${icon('heart')}</span><b>Liked songs</b><small>${l.tracks.length} song${l.tracks.length === 1 ? '' : 's'}${l.tracks.length ? ' · ' + fmtLen(l.duration) : ' · tap ♥ on any song'}</small></button>`; })()}</div>
      <h2 class="row-title grid-title">From your folders</h2>
      <div class="agrid">${pls.map((p, i) => `<button class="acard" data-pl="${esc(p.id)}" style="--i:${i}"><span class="aart">${mosaic(p.covers, p.name)}</span><b>${esc(p.name)}</b><small>${p.tracks.length} songs${bpmRange(p.tracks) ? ' · ' + bpmRange(p.tracks) : ''}</small></button>`).join('')}</div>`;
  }
  // set builder
  const pls = folderPlaylists();
  const d = DJ.form ||= { source: 'all', minutes: 60, vibe: 'build' };
  const analysed = A.tracks.filter(t => t.kind !== 'books' && F(t).bpm).length;
  return `${note}<div class="dj-builder">
    <div class="djb-hero"><span class="djb-ico">${icon('sparkle')}</span><div><h2>Build a set</h2><p class="hint">Showtrove orders your songs so they flow: matching keys, close tempos and the energy you want. Then it can mix them for you.</p></div></div>
    ${analysed < 2 ? `<p class="hint">Showtrove is still measuring your songs. Sets appear as soon as a few are done.</p>` : `
    <div class="djb-grid">
      <label class="field"><span>Songs from</span><select class="input" id="djSrc"><option value="all">All my music (${A.tracks.filter(t => t.kind !== 'books').length})</option>${pls.map(p => `<option value="${esc(p.id)}" ${d.source === p.id ? 'selected' : ''}>${esc(p.name)} (${p.tracks.length})</option>`).join('')}</select></label>
      <label class="field"><span>Length</span><select class="input" id="djLen">${[20, 30, 45, 60, 90, 120].map(m => `<option value="${m}" ${d.minutes === m ? 'selected' : ''}>${m < 60 ? m + ' minutes' : m / 60 + (m === 60 ? ' hour' : ' hours')}</option>`).join('')}</select></label>
    </div>
    <div class="field"><span>Vibe</span><div class="chip-wrap">${Object.entries(VIBES).map(([k, v]) => `<button class="chip" data-vibe="${k}" aria-pressed="${d.vibe === k}">${v.label}</button>`).join('')}</div></div>
    <div><button class="btn primary" id="djGo">${icon('sparkle')}Build my set</button></div>`}
  </div>`;
}
function songRow(t, i, extra = '') {
  const f = F(t);
  return `<div class="dj-song ${AP.current?.path === t.path ? 'on' : ''}" data-djsong="${esc(t.path)}">
    <span class="s-n num">${i + 1}</span>
    <span class="s-art">${t.cover ? `<img src="${img(t.cover)}" alt="" loading="lazy">` : ''}</span>
    <span class="s-t"><b>${esc(t.title)}</b><small>${esc(t.artist || t.albumArtist || '')}</small></span>
    <span class="dj-tags">${f.bpm ? `<span class="bpm num">${Math.round(f.bpm)}<small>BPM</small></span>` : f.pending ? '<span class="hint-s">measuring…</span>' : ''}${keyChip(f.camelot)}${energyDots(f.energy)}
      ${f.role ? `<span class="role">${f.role === 'intro' ? 'Intro track' : 'Outro track'}</span>` : ''}${f.hasIntro ? `<span class="io" title="Intro until ${fmtTime(f.introEnd)}">IN ${fmtTime(f.introEnd)}</span>` : ''}${f.hasOutro ? `<span class="io" title="Outro from ${fmtTime(f.outroStart)}">OUT ${fmtTime(f.outroStart)}</span>` : ''}</span>
    ${stars(t.path, f.stars)}
    <span class="s-d num">${heartBtn(t.path)}${fmtTime(t.duration)}</span>${extra}</div>`;
}
function playlistPageHtml(p) {
  if (!p) { DJ.playlist = null; return djHtml(DJ.tab); }
  return `<div class="album-page dj-page"><button class="btn quiet sm back" data-djback>${icon('left')}Playlists</button>
    <div class="album-hero"><div class="album-cover ${p.liked ? 'likes-art' : ''}">${p.liked ? icon('heart') : mosaic(p.covers, p.name)}</div>
      <div class="album-info"><small class="kicker">${p.liked ? 'Your likes' : 'Folder playlist'}</small><h1>${esc(p.name)}</h1>
        <p class="hint">${[`${p.tracks.length} songs`, fmtLen(p.duration), bpmRange(p.tracks)].filter(Boolean).join(' · ')}</p>
        <div class="album-actions"><button class="btn primary" data-plplay>${icon('play')}Play</button><button class="btn ghost" data-plmix>${icon('shuffle')}Auto-mix</button><button class="btn ghost" data-plset>${icon('sparkle')}Make a set from this</button>${p.liked ? `<button class="btn ghost" data-copylikes>${icon('folder')}Copy to a folder</button>` : ''}</div></div></div>
    ${p.liked && !p.tracks.length ? `<div class="empty-sm">${icon('heart')}<b>No liked songs yet</b><p class="hint">Tap the heart on any song, or on the player while it plays.</p></div>` : ''}
    <div class="dj-list">${p.tracks.map((t, i) => songRow(t, i)).join('')}</div></div>`;
}
function setPageHtml() {
  const s = DJ.draft; if (!s) { DJ.set = null; return djHtml(DJ.tab); }
  const list = s.tracks.map(p => A.tracks.find(t => t.path === p)).filter(Boolean);
  const plan = planMix(list);
  const rows = plan.steps.map((st, i) => {
    const t = st.t, nx = list[i + 1];
    let link = '';
    if (nx) {
      const km = keyMatch(F(t).camelot, F(nx).camelot);
      const bars = st.kind === 'blend' ? Math.round(st.len / (240 / F(t).bpm)) : 0;
      link = `<div class="dj-link ${km.score >= 0.85 ? 'good' : km.score >= 0.5 ? 'ok' : 'bad'}"><i></i><span>${F(t).camelot || '?'} → ${F(nx).camelot || '?'} · ${esc(km.label)} · ${Math.round(F(t).bpm)} → ${Math.round(F(nx).bpm)} BPM · ${st.kind === 'blend' ? `${bars}-bar blend` : 'quick fade'} at ${fmtTime(st.out)}</span></div>`;
    }
    const tools = `<span class="dj-tools"><button class="icon-btn" data-up="${i}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>${icon('up')}</button><button class="icon-btn" data-down="${i}" aria-label="Move down" ${i === list.length - 1 ? 'disabled' : ''}>${icon('down')}</button><button class="icon-btn" data-swap="${i}" aria-label="Swap for another song" title="Swap">${icon('refresh')}</button><button class="icon-btn" data-rm="${i}" aria-label="Remove">${icon('x')}</button></span>`;
    return `<div class="dj-step"><span class="dj-at num">${clock(st.at)}</span>${songRow(t, i, tools)}${DJ.swapAt === i ? swapHtml(list, i) : ''}${link}</div>`;
  }).join('');
  const b = list.map(t => F(t).bpm).filter(Boolean);
  return `<div class="album-page dj-page"><button class="btn quiet sm back" data-djback>${icon('left')}${s.saved ? 'Playlists' : 'Build a set'}</button>
    <div class="set-head"><div><small class="kicker">${s.approved ? 'Approved set' : 'Suggested set'} · ${esc(VIBES[s.vibe]?.label || '')}</small>
      <input class="set-name" id="setName" value="${esc(s.name)}" aria-label="Set name" spellcheck="false">
      <p class="hint">${list.length} tracks · ${clock(plan.total)}${b.length ? ` · ${Math.round(Math.min(...b))}–${Math.round(Math.max(...b))} BPM` : ''}</p></div>
      <div class="album-actions">
        <button class="btn primary" data-setmix>${icon('play')}Play the mix</button>
        ${s.saved ? '' : `<button class="btn ghost" data-reroll>${icon('shuffle')}Try another</button>`}
        <button class="btn ghost" data-approve>${icon('check')}${s.approved ? 'Save tracklist' : 'Approve and save tracklist'}</button>
        ${s.saved ? `<button class="btn quiet danger" data-delset>Delete</button>` : ''}
      </div></div>
    <div class="energy-graph">${energyGraph(plan)}</div>
    <div class="dj-set">${rows}</div></div>`;
}
function swapHtml(list, i) {
  const prev = list[i - 1], next = list[i + 1], cur = list[i];
  const pool = A.tracks.filter(t => t.kind !== 'books' && F(t).bpm && !list.includes(t));
  const ref = F(prev || cur);
  const sc = t => { const f = F(t); let s = 0; if (prev) s += 3 * keyMatch(F(prev).camelot, f.camelot).score - Math.abs(f.bpm / F(prev).bpm - 1) * 50; if (next) s += 3 * keyMatch(f.camelot, F(next).camelot).score - Math.abs(F(next).bpm / f.bpm - 1) * 50; s -= Math.abs(f.energy - F(cur).energy) * 0.4; return s; };
  const alts = pool.filter(t => Math.abs(F(t).bpm / ref.bpm - 1) < 0.1).sort((a, b) => sc(b) - sc(a)).slice(0, 6);
  return `<div class="dj-swap"><small>Songs that fit here</small>${alts.map(t => `<button class="dj-alt" data-pick="${esc(t.path)}" data-at="${i}">${t.cover ? `<img src="${img(t.cover)}" alt="">` : ''}<span><b>${esc(t.title)}</b><small>${esc(t.artist || '')} · ${Math.round(F(t).bpm)} BPM · ${F(t).camelot}</small></span></button>`).join('') || '<p class="hint-s">Nothing else fits well here.</p>'}</div>`;
}
function energyGraph(plan) {
  if (!plan.total) return '';
  const W = 1000, H = 64;
  const pts = plan.steps.map(s => [Math.round((s.at + (s.out - s.start) / 2) / plan.total * W), Math.round(H - (F(s.t).energy || 5) / 10 * (H - 8) - 4)]);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p.join(' ')).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Energy across the set"><path d="${d} L${W} ${pts.at(-1)?.[1] ?? H} L${W} ${H} L0 ${H} L0 ${pts[0]?.[1] ?? H}Z" class="eg-fill"/><path d="${d}" class="eg-line"/>${pts.map(p => `<circle cx="${p[0]}" cy="${p[1]}" r="3"/>`).join('')}</svg><span class="eg-label">Energy</span>`;
}

/* ================= Binding ================= */
function bindDJ(main) {
  $$('[data-pl]', main).forEach(b => b.onclick = () => { DJ.playlist = b.dataset.pl; DJ.set = null; rerender(true); });
  $$('[data-openset]', main).forEach(b => b.onclick = () => { const s = (A.sets || []).find(x => x.id === b.dataset.openset); if (!s) return; DJ.draft = { ...s, saved: true }; DJ.set = s.id; DJ.swapAt = null; rerender(true); });
  $$('[data-djback]', main).forEach(b => b.onclick = () => { DJ.playlist = null; DJ.set = null; DJ.swapAt = null; rerender(true); });
  $$('[data-vibe]', main).forEach(b => b.onclick = () => { DJ.form.vibe = b.dataset.vibe; $$('[data-vibe]', main).forEach(x => x.setAttribute('aria-pressed', String(x === b))); });
  const src = $('#djSrc', main); if (src) src.onchange = () => { DJ.form.source = src.value; };
  const len = $('#djLen', main); if (len) len.onchange = () => { DJ.form.minutes = +len.value; };
  const go = $('#djGo', main); if (go) go.onclick = () => makeSet();
  const p = DJ.playlist && findPlaylist(DJ.playlist);
  $$('[data-plplay]', main).forEach(b => b.onclick = () => { if (p.tracks.length) AP.playList(p.tracks, 0); });
  $$('[data-copylikes]', main).forEach(b => b.onclick = async () => {
    b.disabled = true;
    const r = await api.copyLikes(); b.disabled = false;
    if (!r) return;
    if (!r.copied && !r.skipped) return toast('Like some songs first');
    toastAction(`Copied ${r.copied} song${r.copied === 1 ? '' : 's'} to “Showtrove Likes”${r.skipped ? ` (${r.skipped} already there)` : ''}`, 'Open', () => api.showInFolder(r.dir));
  });
  $$('[data-plmix]', main).forEach(b => b.onclick = () => { const set = buildSet({ pool: p.tracks, minutes: 600, vibe: 'journey' }); if (set.length < 2) return toast('Not enough measured songs in this folder yet'); MIX.start(set, p.name); });
  $$('[data-plset]', main).forEach(b => b.onclick = () => { DJ.form = { ...(DJ.form || { minutes: 60, vibe: 'build' }), source: p.id }; DJ.tab = 'sets'; A.musicTab = 'sets'; DJ.playlist = null; makeSet(); });
  // songs: tap plays, stars rate
  $$('[data-djsong]', main).forEach(r => r.onclick = e => {
    if (e.target.closest('.stars, .dj-tools, .dj-swap')) return;
    const all = $$('[data-djsong]', main).map(x => A.tracks.find(t => t.path === x.dataset.djsong)).filter(Boolean);
    AP.playList(all, all.findIndex(t => t.path === r.dataset.djsong));
  });
  $$('[data-rate]', main).forEach(s => s.onclick = async e => {
    const b = e.target.closest('[data-star]'); if (!b) return;
    const path = s.dataset.rate, cur = A.ratings?.[path] || 0, n = +b.dataset.star === cur ? 0 : +b.dataset.star;
    A.ratings ||= {}; if (n) A.ratings[path] = n; else delete A.ratings[path];
    resetFacts(); $$('button', s).forEach((x, i) => x.classList.toggle('on', i < n));
    api.rateTrack(path, n);
  });
  // set editing
  const edit = fn => { const l = DJ.draft.tracks.slice(); fn(l); DJ.draft.tracks = l; DJ.draft.approved = false; rerender(); };
  $$('[data-up]', main).forEach(b => b.onclick = () => edit(l => { const i = +b.dataset.up; [l[i - 1], l[i]] = [l[i], l[i - 1]]; }));
  $$('[data-down]', main).forEach(b => b.onclick = () => edit(l => { const i = +b.dataset.down; [l[i + 1], l[i]] = [l[i], l[i + 1]]; }));
  $$('[data-rm]', main).forEach(b => b.onclick = () => edit(l => l.splice(+b.dataset.rm, 1)));
  $$('[data-swap]', main).forEach(b => b.onclick = () => { DJ.swapAt = DJ.swapAt === +b.dataset.swap ? null : +b.dataset.swap; rerender(); });
  $$('[data-pick]', main).forEach(b => b.onclick = () => { DJ.swapAt = null; edit(l => { l[+b.dataset.at] = b.dataset.pick; }); });
  const nm = $('#setName', main); if (nm) nm.onchange = () => { DJ.draft.name = nm.value.trim() || DJ.draft.name; if (DJ.draft.saved) api.saveSet(DJ.draft).then(s => { A.sets = s; }); };
  $$('[data-reroll]', main).forEach(b => b.onclick = () => makeSet());
  $$('[data-setmix]', main).forEach(b => b.onclick = () => { const list = DJ.draft.tracks.map(p => A.tracks.find(t => t.path === p)).filter(Boolean); MIX.start(list, DJ.draft.name); });
  $$('[data-approve]', main).forEach(b => b.onclick = () => approve());
  $$('[data-delset]', main).forEach(b => b.onclick = async () => {
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to delete'; return; }
    A.sets = await api.deleteSet(DJ.draft.id); DJ.set = null; DJ.draft = null; rerender(true); toast('Set deleted. Your songs are untouched.');
  });
}
function makeSet() {
  const f = DJ.form || { source: 'all', minutes: 60, vibe: 'build' };
  const pool = f.source === 'all' ? A.tracks.filter(t => t.kind !== 'books') : (findPlaylist(f.source)?.tracks || []);
  const list = buildSet({ pool, minutes: f.minutes, vibe: f.vibe });
  if (list.length < 2) return toast('Not enough measured songs yet. Give Showtrove a minute.');
  const name = `${VIBES[f.vibe]?.label || 'My'} set · ${new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
  DJ.draft = { id: 's' + Date.now().toString(36), name, vibe: f.vibe, tracks: list.map(t => t.path), approved: false, saved: false };
  DJ.set = DJ.draft.id; DJ.swapAt = null; rerender(true);
}
async function approve() {
  const s = DJ.draft;
  const list = s.tracks.map(p => A.tracks.find(t => t.path === p)).filter(Boolean);
  s.approved = true;
  A.sets = await api.saveSet(s);
  s.saved = true;
  const r = await api.saveTracklist({ name: s.name, text: tracklistText(s.name, list), m3u: m3uText(s.name, list) });
  rerender();
  if (r) toastAction(`Tracklist saved: ${r.file.split(/[\\/]/).pop()}`, 'Show', () => api.showInFolder(r.file));
  else toast('Set approved and saved. Tracklist not saved.');
}

/* ================= Auto-mixer (two decks, beat-matched blends) ================= */
const MIX = (() => {
  let ctx = null, master = null, decks = [], list = [], plan = null, idx = 0, active = 0, name = '', loop = 0, phase = 'idle', startedNext = false, barEl = null, mixT0 = 0, glide = null;
  const src = p => `cv://media/${btoa(unescape(encodeURIComponent(p))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  function deck() {
    const el = new Audio(); el.crossOrigin = 'anonymous'; el.preload = 'auto'; el.preservesPitch = true;
    const s = ctx.createMediaElementSource(el);
    const low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 180;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 10;
    const g = ctx.createGain();
    s.connect(low).connect(hp).connect(g).connect(master);
    return { el, low, hp, g };
  }
  function setup() {
    if (ctx) return;
    ctx = new AudioContext();
    master = ctx.createGain(); master.connect(ctx.destination);
    try { master.gain.value = +(localStorage.getItem('st-avol') ?? 0.9); } catch { master.gain.value = 0.9; }
    decks = [deck(), deck()];
    for (const d of decks) d.el.addEventListener('error', () => { if (phase !== 'idle' && d === decks[active]) { toast('A song could not be played. Skipping.'); next(true); } });
  }
  async function start(tracks, title) {
    if (!tracks.length) return;
    setup(); await ctx.resume();
    AP.stop?.(); if (Player.isOpen?.()) Player.close();
    stopDecks();
    list = tracks; plan = planMix(list); idx = 0; active = 0; name = title || 'Auto-mix'; startedNext = false; glide = null;
    const d = decks[0];
    d.el.src = src(list[0].path); d.el.currentTime = 0; d.el.playbackRate = 1; d.g.gain.value = 1; d.low.gain.value = 0; d.hp.frequency.value = 10;
    await d.el.play().catch(() => {});
    phase = 'play'; mixT0 = performance.now();
    clearInterval(loop); loop = setInterval(tick, 40);
    bar(); toast(`Mixing “${name}”`, 'ok');
  }
  function stopDecks() { for (const d of decks) { d.el.pause(); d.el.removeAttribute('src'); d.el.load(); } }
  function stop() { clearInterval(loop); phase = 'idle'; stopDecks(); barEl?.remove(); barEl = null; document.body.classList.remove('has-np', 'mixing'); }
  const A_ = () => decks[active], B_ = () => decks[1 - active];
  function tick() {
    if (phase === 'idle') return;
    const st = plan.steps[idx], a = A_(), b = B_();
    const t = a.el.currentTime;
    // tempo glides back to normal after a blend
    if (glide && phase === 'play') {
      const k = Math.min(1, (t - glide.from) / glide.len);
      a.el.playbackRate = glide.r0 + (1 - glide.r0) * k;
      if (k >= 1) glide = null;
    }
    const nx = list[idx + 1];
    if (nx && phase === 'play') {
      if (!startedNext && t >= st.out - 8) { // get the next song ready
        startedNext = true;
        b.el.src = src(nx.path); b.el.currentTime = st.nextIn; b.g.gain.value = 0; b.low.gain.value = st.beatmatch ? -26 : 0; b.hp.frequency.value = 10;
        b.el.playbackRate = st.beatmatch ? st.rateB * a.el.playbackRate : 1;
      }
      const left = (st.out - t) / (a.el.playbackRate || 1);
      if (startedNext && left <= 0.045) { phase = 'blend'; b.el.play().catch(() => {}); }
    }
    if (phase === 'blend') {
      const p = Math.max(0, Math.min(1, (t - st.out) / st.len));
      const now = ctx.currentTime;
      a.g.gain.setTargetAtTime(Math.cos(p * Math.PI / 2), now, 0.05);
      b.g.gain.setTargetAtTime(Math.sin(p * Math.PI / 2), now, 0.05);
      if (st.beatmatch) {
        // bass swap halfway, like a DJ on the EQ
        a.low.gain.setTargetAtTime(p < 0.5 ? 0 : -26, now, 0.08);
        b.low.gain.setTargetAtTime(p < 0.5 ? -26 : 0, now, 0.08);
        // keep the beats locked: nudge the incoming song if it drifts
        const expected = st.nextIn + (t - st.out) * (st.rateB);
        const err = b.el.currentTime - expected;
        const base = st.rateB * a.el.playbackRate;
        b.el.playbackRate = Math.abs(err) > 1 ? base : base * (1 - Math.max(-0.03, Math.min(0.03, err * 0.9)));
        if (Math.abs(err) > 1) b.el.currentTime = expected;
      } else {
        a.hp.frequency.setTargetAtTime(10 + 2000 * p * p, now, 0.1); // filter the old song away
      }
      if (p >= 1 || a.el.ended) handover();
    }
    if (a.el.ended && phase === 'play') { if (nx) handover(true); else { stop(); toast('Mix finished'); } }
    paint();
  }
  function handover(cut = false) {
    const a = A_(), b = B_(), st = plan.steps[idx];
    a.el.pause(); a.g.gain.value = 0;
    if (cut) { b.el.src = b.el.src || src(list[idx + 1].path); b.g.gain.value = 1; b.el.play().catch(() => {}); }
    b.g.gain.value = 1; b.low.gain.value = 0;
    const r0 = b.el.playbackRate;
    active = 1 - active; idx++; startedNext = false; phase = 'play';
    // tempo eases back to the song's own speed over 16 bars
    const f = F(list[idx]); glide = Math.abs(r0 - 1) > 0.002 && f.bpm ? { from: b.el.currentTime, len: 16 * 240 / f.bpm, r0 } : null;
    bar();
  }
  function next(skipping) {
    if (idx + 1 >= list.length) { stop(); return; }
    const st = plan.steps[idx];
    const a = A_(); const f = F(list[idx]);
    // mix out at the next bar line from here
    if (f.bpm) { const barLen = 240 / f.bpm; const at = f.beat0 + Math.ceil((a.el.currentTime + 2 - f.beat0) / barLen) * barLen; st.out = at; st.len = Math.min(st.len || 8 * barLen, 8 * barLen); }
    else st.out = a.el.currentTime + 1;
    if (skipping) { startedNext = false; }
  }
  function toggle() {
    if (phase === 'idle') return;
    const playing = !A_().el.paused;
    for (const d of decks) if (d.el.src) { if (playing) d.el.pause(); else if (d === A_() || phase === 'blend') d.el.play().catch(() => {}); }
    paint(true);
  }
  function paint(force) {
    if (!barEl) return;
    const a = A_(), t = list[idx], st = plan.steps[idx], f = F(t);
    const nx = list[idx + 1];
    const d = a.el.duration || t.duration || 1;
    $('[data-mx-fill]', barEl).style.transform = `scaleX(${a.el.currentTime / d})`;
    $('[data-mx-t]', barEl).textContent = fmtTime(a.el.currentTime);
    const left = nx ? Math.max(0, (st.out - a.el.currentTime) / (a.el.playbackRate || 1)) : 0;
    $('[data-mx-next]', barEl).textContent = phase === 'blend' ? `Mixing into ${nx?.title || ''}` : nx ? `Next: ${nx.title} in ${fmtTime(left)}` : 'Last song';
    $('[data-mx-bpm]', barEl).textContent = f.bpm ? `${(f.bpm * a.el.playbackRate).toFixed(1)} BPM · ${f.camelot || ''}` : '';
    if (force) $('[data-mx="toggle"] use', barEl).setAttribute('href', a.el.paused ? '#i-play' : '#i-pause');
  }
  function bar() {
    document.body.classList.add('has-np', 'mixing');
    const t = list[idx];
    const inner = `<button class="np-art" data-mx="list">${t.cover ? `<img src="${img(t.cover)}" alt="">` : `<span class="art-fallback" style="--h:${hueOf(t.title)}">${icon('note')}</span>`}</button>
      <div class="np-text"><b>${esc(t.title)}</b><small>${esc(t.artist || '')} · <span data-mx-bpm></span></small></div>
      <div class="np-center"><div class="np-ctrls"><button class="np-play" data-mx="toggle" aria-label="Play or pause">${icon('pause')}</button><button class="icon-btn" data-mx="next" aria-label="Mix into the next song now" title="Mix now">${icon('next')}</button></div>
        <div class="np-seek"><span class="num" data-mx-t>0:00</span><div class="np-rail"><i data-mx-fill></i></div><span class="num mx-next" data-mx-next></span></div></div>
      <div class="np-right"><span class="mx-badge">${icon('shuffle')}Auto-mix · ${idx + 1}/${list.length}</span><button class="icon-btn" data-mx="stop" aria-label="Stop the mix" title="Stop">${icon('x')}</button></div>`;
    if (!barEl) {
      barEl = html('<div class="np-bar mix-bar" role="region" aria-label="Auto-mix"></div>');
      document.body.append(barEl);
      barEl.addEventListener('click', e => {
        const b = e.target.closest('[data-mx]'); if (!b) return;
        if (b.dataset.mx === 'toggle') toggle();
        else if (b.dataset.mx === 'next') { next(); toast('Mixing into the next song'); }
        else if (b.dataset.mx === 'stop') stop();
      });
    }
    barEl.innerHTML = inner;
    paint(true);
  }
  // music player and video take over: the mix stops
  const origOpen = Player.open;
  Player.open = (...a) => { if (phase !== 'idle') stop(); return origOpen(...a); };
  return { start, stop, get active() { return phase !== 'idle'; }, _seek: t => { A_().el.currentTime = t; }, _state: () => ({ phase, idx, active, t: decks[active]?.el.currentTime, gains: decks.map(d => d.g.gain.value), rates: decks.map(d => d.el.playbackRate) }) };
})();
api.onAnalysis(p => {
  DJ.analysis = p;
  const n = $('.scan-note');
  if (n && p.total && /tempo/.test(n.textContent)) n.lastChild.textContent = `Finding tempo and key… ${p.done} of ${p.total}`;
});
window.DJ = DJ; window.MIX = MIX; window.djHtml = djHtml; window.bindDJ = bindDJ; window.resetFacts = resetFacts;
window.makeSet = makeSet; window.planMix = planMix; window.buildSet = buildSet; window.tracklistText = tracklistText; window.djFacts = F;
