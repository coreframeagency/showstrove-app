/* Music and audiobooks: library views, album and book pages, the floating now-playing bar and full-screen player. */
/* global $, $$, esc, icon, img, html, fmtTime, hueOf, ambientFrom, toast, api, S, go, render, bindCommon, Player, reduceMotion */

const A = {
  tracks: [], folders: [], bookProgress: {}, audioRecent: {}, loaded: false, scanning: null,
  musicTab: 'albums', album: null, artist: null, book: null,
  trHas: {}, trSec: {}, tr: {}, sttJobs: {}, trQ: ''
};

/* ================= Library model ================= */
const albumKey = t => `${(t.albumArtist || t.artist || 'Unknown artist').toLowerCase()}|${(t.album || 'Unknown album').toLowerCase()}`;
const byTrack = (a, b) => (a.disc || 1) - (b.disc || 1) || (a.track || 999) - (b.track || 999) || a.path.localeCompare(b.path);
let cache = null;
function model() {
  if (cache) return cache;
  const albums = new Map(), artists = new Map(), books = new Map();
  for (const t of A.tracks) {
    if (t.kind === 'books') {
      const single = /\.m4b$/i.test(t.path);
      const id = 'b:' + (single ? t.path : t.path.replace(/[\\/][^\\/]+$/, ''));
      const b = books.get(id) || { id, files: [], title: null, author: null, narrator: null, cover: null, duration: 0, addedAt: 0 };
      b.files.push(t);
      b.title ||= t.album || (single ? t.title : t.path.split(/[\\/]/).slice(-2, -1)[0]);
      b.author ||= t.albumArtist || t.artist;
      b.narrator ||= t.composer;
      b.cover ||= t.cover;
      b.duration += t.duration || 0;
      b.addedAt = Math.max(b.addedAt, t.addedAt || 0);
      books.set(id, b);
      continue;
    }
    const k = albumKey(t);
    const al = albums.get(k) || { key: k, title: t.album || 'Unknown album', artist: t.albumArtist || t.artist || 'Unknown artist', year: null, genre: null, cover: null, tracks: [], duration: 0, addedAt: 0 };
    al.tracks.push(t);
    al.year ||= t.year; al.genre ||= t.genre; al.cover ||= t.cover;
    al.duration += t.duration || 0;
    al.addedAt = Math.max(al.addedAt, t.addedAt || 0);
    albums.set(k, al);
  }
  for (const al of albums.values()) {
    al.tracks.sort(byTrack);
    const ar = artists.get(al.artist.toLowerCase()) || { name: al.artist, albums: [], cover: null, count: 0 };
    ar.albums.push(al); ar.cover ||= al.cover; ar.count += al.tracks.length;
    artists.set(al.artist.toLowerCase(), ar);
  }
  for (const b of books.values()) { b.files.sort(byTrack); b.cover ||= A.art?.books?.[b.id]?.cover || null; }
  // artwork found online for things that had none in their files
  for (const al of albums.values()) { al.cover ||= A.art?.albums?.[al.key]?.cover || null; if (al.cover) for (const t of al.tracks) t.cover ||= al.cover; }
  for (const ar of artists.values()) { const x = A.art?.artists?.[ar.name.toLowerCase()]; ar.photo = x?.photo || null; ar.backdrop = x?.backdrop || null; ar.logo = x?.logo || null; ar.cover = ar.photo || ar.cover || ar.albums.find(a => a.cover)?.cover || null; }
  const sortT = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
  cache = {
    albums: [...albums.values()].sort(sortT),
    artists: [...artists.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    books: [...books.values()].sort(sortT),
    songs: A.tracks.filter(t => t.kind !== 'books').sort((a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }))
  };
  return cache;
}
const findAlbum = k => model().albums.find(a => a.key === k);
const findBook = id => model().books.find(b => b.id === id);

/* ================= Small pieces ================= */
/* ---------- Likes ---------- */
const isLiked = p => !!A.likes?.[p];
const heartBtn = (p, cls = '') => `<span role="button" tabindex="0" class="heart ${cls} ${isLiked(p) ? 'on' : ''}" data-like="${esc(p)}" aria-label="${isLiked(p) ? 'Unlike' : 'Like'}" aria-pressed="${isLiked(p)}" title="${isLiked(p) ? 'Remove from Liked songs' : 'Add to Liked songs'}">${icon('heart')}</span>`;
async function toggleLike(p) {
  const on = !isLiked(p);
  A.likes ||= {}; if (on) A.likes[p] = Date.now(); else delete A.likes[p];
  $$(`[data-like="${CSS.escape(p)}"]`).forEach(b => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); b.classList.remove('pop'); void b.offsetWidth; if (on) b.classList.add('pop'); });
  toast(on ? 'Added to Liked songs' : 'Removed from Liked songs', on ? 'ok' : undefined);
  A.likes = await api.likeTrack(p, on);
  if (window.DJ?.playlist === 'likes') rerender();
}
document.addEventListener('click', e => { const b = e.target.closest('[data-like]'); if (!b) return; e.stopPropagation(); e.preventDefault(); toggleLike(b.dataset.like); }, true);
document.addEventListener('keydown', e => { const b = e.target.closest?.('[data-like]'); if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); toggleLike(b.dataset.like); } }, true);
/* ---------- Play next / Add to queue: the ⋯ button on a song, or right-click a song or album ---------- */
const moreBtn = (p, title) => `<span role="button" tabindex="0" class="s-more" data-smore="${esc(p)}" aria-label="More for ${esc(title || '')}" title="Play next, add to queue">${icon('more')}</span>`;
function queueMenu(x, y, tracks, label) {
  $('.q-menu')?.remove();
  if (!tracks.length) return;
  const m = html(`<div class="popover np-menu q-menu" role="menu">
    <button class="pm-item" role="menuitem" data-qm="next">${icon('playnext')}Play next</button>
    <button class="pm-item" role="menuitem" data-qm="end">${icon('queue')}Add to queue</button></div>`);
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(8, Math.min(innerWidth - r.width - 8, x))}px`;
  m.style.top = `${Math.max(8, Math.min(innerHeight - r.height - 8, y))}px`;
  m.querySelector('.pm-item').focus();
  const close = () => { m.remove(); removeEventListener('pointerdown', off, true); removeEventListener('keydown', esc_, true); };
  const off = e => { if (!m.contains(e.target)) close(); };
  const esc_ = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  m.onclick = e => { const b = e.target.closest('[data-qm]'); if (!b) return; close(); b.dataset.qm === 'next' ? AP.playNext(tracks, label) : AP.addToQueue(tracks, label); };
  setTimeout(() => { addEventListener('pointerdown', off, true); addEventListener('keydown', esc_, true); });
}
const trackOf = p => A.tracks.find(t => t.path === p);
function openQueueMenuFor(el, e) {
  const r = el.getBoundingClientRect();
  const x = e?.clientX ?? r.left, y = e?.clientY ?? r.bottom + 4;
  const al = el.closest('[data-album]')?.dataset.album ?? el.dataset.albummore;
  if (el.dataset.smore || el.dataset.song || el.dataset.djsong) { const t = trackOf(el.dataset.smore || el.dataset.song || el.dataset.djsong); if (t) queueMenu(x, y, [t]); return; }
  if (al) { const a = findAlbum(al); if (a) queueMenu(x, y, a.tracks, `“${a.title}”`); }
}
document.addEventListener('click', e => { const b = e.target.closest('[data-smore],[data-albummore]'); if (!b) return; e.stopPropagation(); e.preventDefault(); openQueueMenuFor(b); }, true);
document.addEventListener('keydown', e => { const b = e.target.closest?.('[data-smore]'); if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); openQueueMenuFor(b); } }, true);
document.addEventListener('contextmenu', e => {
  const b = e.target.closest('.song[data-song], .dj-song[data-djsong], .acard[data-album]'); if (!b) return;
  e.preventDefault(); openQueueMenuFor(b, e);
});
const fmtLen = s => { s = Math.round(s || 0); const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} hr${m ? ` ${m} min` : ''}` : `${Math.max(1, m)} min`; };
function artHtml(cover, seed, glyph = 'note') {
  return cover ? `<img src="${img(cover)}" alt="" loading="lazy" decoding="async">`
    : `<span class="art-fallback" style="--h:${hueOf(seed || '')}">${icon(glyph)}</span>`;
}
function albumCard(al, i) {
  return `<button class="acard" data-album="${esc(al.key)}" style="--i:${i}" aria-label="${esc(al.title)} by ${esc(al.artist)}">
    <span class="aart">${artHtml(al.cover, al.title)}<span class="aplay" data-aplay="${esc(al.key)}" role="button" aria-label="Play ${esc(al.title)}">${icon('play')}</span></span>
    <b>${esc(al.title)}</b><small>${esc(al.artist)}</small></button>`;
}
function bookCard(b, i) {
  const p = A.bookProgress[b.id];
  const frac = bookFrac(b);
  return `<button class="acard book" data-book="${esc(b.id)}" style="--i:${i}" aria-label="${esc(b.title)}">
    <span class="aart">${artHtml(b.cover, b.title, 'book')}<span class="aplay" data-bplay="${esc(b.id)}" role="button" aria-label="Listen to ${esc(b.title)}">${icon('play')}</span>
      ${p?.done ? `<span class="bdone">${icon('check')}</span>` : frac > 0.005 ? `<span class="progress"><i style="transform:scaleX(${frac})"></i></span>` : ''}</span>
    <b>${esc(b.title)}</b><small>${esc(b.author || 'Unknown author')}</small></button>`;
}
function bookFrac(b) {
  const p = A.bookProgress[b.id]; if (!p || !b.duration) return 0;
  if (p.done) return 1;
  let t = 0; for (const f of b.files) { if (f.path === p.file) { t += p.pos || 0; break; } t += f.duration || 0; }
  return Math.min(1, t / b.duration);
}
const row = (title, inner, extra = '') => `<section class="arow"><div class="row-head"><h2 class="row-title">${title}</h2>${extra}</div><div class="arow-track">${inner}</div></section>`;
function emptyAudio(kind) {
  const books = kind === 'books';
  return `<div class="audio-empty">
    <div class="ae-art">${icon(books ? 'book' : 'note')}</div>
    <h1>${books ? 'Your audiobooks, beautifully kept' : 'All your music in one place'}</h1>
    <p>${books ? 'Point Showtrove at the folder with your audiobooks. It remembers where you stopped in every book, with chapters, speed and a sleep timer.' : 'Point Showtrove at your music folder. Albums, artists and covers are read straight from your files, no account needed.'}</p>
    <button class="btn primary" data-aadd="${books ? 'books' : 'music'}">${icon('folder')}Add ${books ? 'audiobooks' : 'music'} folder</button>
  </div>`;
}

/* ================= Views ================= */
function musicHtml() {
  const m = model();
  if (A.album) return albumPageHtml(findAlbum(A.album));
  if (DJ.playlist || DJ.set) return `<div class="page audio-page">${djHtml(DJ.tab)}</div>`;
  if (!m.albums.length) return scanningNote() + emptyAudio('music');
  const tabs = [['albums', 'Albums'], ['artists', 'Artists'], ['songs', 'Songs'], ['playlists', 'Playlists'], ['sets', 'DJ sets']];
  const head = `<div class="page-head"><h1>Music</h1><span class="count">${m.albums.length} albums · ${m.songs.length} songs</span>
    <span class="ph-actions"><button class="btn primary sm" data-ashuffle>${icon('shuffle')}Shuffle all</button></span></div>
    <div class="toolbar"><div class="chips" role="tablist">${tabs.map(([k, l]) => `<button class="chip" data-mtab="${k}" aria-pressed="${A.musicTab === k}">${l}</button>`).join('')}</div>
    ${A.artist ? `<button class="chip" data-artist-clear aria-pressed="true">${icon('x')}${esc(A.artist)}</button>` : ''}</div>`;
  let body = '';
  const ar = A.artist && m.artists.find(x => x.name === A.artist);
  if (ar) body += `<div class="artist-hero" style="${ar.backdrop ? `--ahbg:url('${img(ar.backdrop)}')` : ''}">
      <div class="ah-bg"></div>
      <span class="ah-photo">${artHtml(ar.photo || ar.cover, ar.name, 'mic')}</span>
      <div class="ah-info"><small class="kicker">Artist</small>${ar.logo ? `<img class="ah-logo" src="${img(ar.logo)}" alt="${esc(ar.name)}">` : `<h2>${esc(ar.name)}</h2>`}
        <p>${ar.albums.length} album${ar.albums.length > 1 ? 's' : ''} · ${ar.count} songs</p>
        <div class="album-actions"><button class="btn primary sm" data-artplay="${esc(ar.name)}">${icon('play')}Play</button><button class="btn ghost sm" data-artshuffle="${esc(ar.name)}">${icon('shuffle')}Shuffle</button></div></div></div>`;
  if (A.musicTab === 'albums') {
    const list = A.artist ? m.albums.filter(a => a.artist === A.artist) : m.albums;
    if (!A.artist) {
      const recent = m.albums.filter(a => A.audioRecent[a.key]).sort((a, b) => A.audioRecent[b.key] - A.audioRecent[a.key]).slice(0, 14);
      const fresh = [...m.albums].sort((a, b) => b.addedAt - a.addedAt).slice(0, 14);
      if (recent.length) body += row('Recently played', recent.map(albumCard).join(''));
      if (m.albums.length > 8) body += row('Recently added', fresh.map(albumCard).join(''));
      body += `<h2 class="row-title grid-title">All albums</h2>`;
    }
    body += `<div class="agrid">${list.map(albumCard).join('')}</div>`;
  } else if (A.musicTab === 'artists') {
    body = `<div class="agrid artists">${m.artists.map((ar, i) => `<button class="arcard" data-artist="${esc(ar.name)}" style="--i:${i}">
      <span class="arart">${artHtml(ar.cover, ar.name, 'mic')}</span><b>${esc(ar.name)}</b><small>${ar.albums.length} album${ar.albums.length > 1 ? 's' : ''} · ${ar.count} songs</small></button>`).join('')}</div>`;
  } else if (A.musicTab === 'playlists' || A.musicTab === 'sets') {
    DJ.tab = A.musicTab;
    body = djHtml(A.musicTab);
  } else {
    body = `<div class="songs">${songRows(m.songs.slice(0, 1500), true)}</div>`;
  }
  return `<div class="page audio-page">${scanningNote()}${head}${body}</div>`;
}
function songRows(list, showAlbum) {
  return list.map((t, i) => `<button class="song ${AP.current?.path === t.path ? 'on' : ''}" data-song="${esc(t.path)}" style="--i:${Math.min(i, 30)}">
    <span class="s-n num">${showAlbum ? `<span class="s-art">${t.cover ? `<img src="${img(t.cover)}" alt="" loading="lazy">` : ''}</span>` : (t.track || i + 1)}</span>
    <span class="s-t"><b>${esc(t.title)}</b>${(() => { const f = window.djFacts?.(t) || {}; const who = showAlbum || (t.artist && t.artist !== t.albumArtist) ? esc(t.artist || '') : ''; const bk = f.bpm ? `<span class="s-bk">${Math.round(f.bpm)} BPM · ${esc(f.camelot || '')}</span>` : ''; return who || bk ? `<small>${who}${who && bk ? ' · ' : ''}${bk}</small>` : ''; })()}</span>
    ${showAlbum ? `<span class="s-al">${esc(t.album || '')}</span>` : ''}
    <span class="s-eq" aria-hidden="true"><i></i><i></i><i></i></span>
    <span class="s-d num">${heartBtn(t.path)}${moreBtn(t.path, t.title)}${fmtTime(t.duration)}</span></button>`).join('');
}
function albumPageHtml(al) {
  if (!al) { A.album = null; return musicHtml(); }
  const more = model().albums.filter(a => a.artist === al.artist && a.key !== al.key);
  return `<div class="page audio-page album-page" style="--amb:${A.amb || 'oklch(0.4 0.05 260)'}">
    <div class="album-glow" aria-hidden="true"></div>
    <button class="btn quiet sm back" data-aback>${icon('left')}Music</button>
    <div class="album-hero">
      <div class="album-cover">${artHtml(al.cover, al.title)}</div>
      <div class="album-info">
        <small class="kicker">Album</small>
        <h1>${esc(al.title)}</h1>
        <button class="album-artist" data-artist="${esc(al.artist)}">${esc(al.artist)}</button>
        <p class="hint">${[al.genre, al.year, `${al.tracks.length} song${al.tracks.length > 1 ? 's' : ''}`, fmtLen(al.duration)].filter(Boolean).map(esc).join(' · ')}</p>
        <div class="album-actions"><button class="btn primary" data-aplay="${esc(al.key)}">${icon('play')}Play</button><button class="btn ghost" data-ashuffle="${esc(al.key)}">${icon('shuffle')}Shuffle</button><button class="icon-btn album-more" data-albummore="${esc(al.key)}" aria-label="Play next or add to queue" title="Play next, add to queue">${icon('more')}</button></div>
      </div>
    </div>
    <div class="songs album-songs">${songRows(al.tracks, false)}</div>
    ${more.length ? row(`More by ${esc(al.artist)}`, more.map(albumCard).join('')) : ''}
  </div>`;
}

function booksHtml() {
  const m = model();
  if (A.book) return bookPageHtml(findBook(A.book));
  if (!m.books.length) return scanningNote() + emptyAudio('books');
  const going = m.books.filter(b => A.bookProgress[b.id] && !A.bookProgress[b.id].done).sort((a, b) => A.bookProgress[b.id].at - A.bookProgress[a.id].at);
  const cont = going.slice(0, 6).map((b, i) => {
    const frac = bookFrac(b), left = b.duration * (1 - frac);
    return `<button class="bcont" data-bplay="${esc(b.id)}" style="--i:${i}">
      <span class="bc-art">${artHtml(b.cover, b.title, 'book')}</span>
      <span class="bc-t"><small>Continue listening</small><b>${esc(b.title)}</b><span>${esc(b.author || '')}</span>
        <span class="bc-bar"><i style="transform:scaleX(${frac})"></i></span><em>${fmtLen(left)} left</em></span>
      <span class="bc-play">${icon('play')}</span></button>`;
  }).join('');
  return `<div class="page audio-page">${scanningNote()}
    <div class="page-head"><h1>Audiobooks</h1><span class="count">${m.books.length} book${m.books.length > 1 ? 's' : ''}</span></div>
    ${cont ? `<div class="bcont-grid">${cont}</div>` : ''}
    <h2 class="row-title grid-title">Library</h2>
    <div class="agrid">${m.books.map(bookCard).join('')}</div></div>`;
}
function bookPageHtml(b) {
  if (!b) { A.book = null; return booksHtml(); }
  const p = A.bookProgress[b.id];
  const frac = bookFrac(b);
  const list = bookSections(b);
  const curFile = p?.file, curPos = p?.pos || 0;
  return `<div class="page audio-page album-page book-page" style="--amb:${A.amb || 'oklch(0.4 0.05 260)'}">
    <div class="album-glow" aria-hidden="true"></div>
    <button class="btn quiet sm back" data-aback>${icon('left')}Audiobooks</button>
    <div class="album-hero">
      <div class="album-cover book">${artHtml(b.cover, b.title, 'book')}</div>
      <div class="album-info">
        <small class="kicker">Audiobook</small>
        <h1>${esc(b.title)}</h1>
        <p class="by">${esc(b.author || 'Unknown author')}${b.narrator ? `<span> · Narrated by ${esc(b.narrator)}</span>` : ''}</p>
        <p class="hint">${fmtLen(b.duration)}${list ? ` · ${list.length} ${b.files.length > 1 ? 'parts' : 'chapters'}` : ''}</p>
        ${frac > 0.003 && !p?.done ? `<div class="book-prog"><span class="bc-bar"><i style="transform:scaleX(${frac})"></i></span><small>${Math.round(frac * 100)}% · ${fmtLen(b.duration * (1 - frac))} left</small></div>` : ''}
        <div class="album-actions"><button class="btn primary" data-bplay="${esc(b.id)}">${icon('play')}${p && !p.done && frac > 0.003 ? 'Resume' : p?.done ? 'Listen again' : 'Start listening'}</button>
          ${p ? `<button class="btn ghost" data-brestart="${esc(b.id)}">${icon('refresh')}From the start</button>` : ''}</div>
      </div>
    </div>
    ${transcriptBox(b)}
    ${list ? `<h2 class="row-title grid-title">${b.files.length > 1 ? 'Parts' : 'Chapters'}</h2><div class="songs chapters">${list.map((c, i) => {
      const on = c.file === curFile && curPos >= c.start && curPos < c.start + c.dur;
      return `<button class="song ${on ? 'on' : ''}" data-bch="${i}"><span class="s-n num">${i + 1}</span><span class="s-t"><b>${esc(c.title)}</b></span><span class="s-eq" aria-hidden="true"><i></i><i></i><i></i></span><span class="s-d num">${secStatus(b, i, c)}${fmtTime(c.dur)}</span></button>`;
    }).join('')}</div>` : ''}
  </div>`;
}
/* ---------- Transcripts, one section at a time ---------- */
// A book's sections: each file of a multi-file book, or each chapter of a single-file book.
function bookSections(b) {
  if (b.files.length > 1) return b.files.map((f, i) => ({ title: f.title || `Part ${i + 1}`, file: f.path, start: 0, dur: f.duration }));
  const chapters = A.chapters?.[b.id];
  return chapters?.length ? chapters.map(c => ({ title: c.title, file: b.files[0].path, start: c.start, dur: c.end - c.start })) : null;
}
const BUSY = ['queued', 'running', 'downloading'];
const bookOfJob = id => /^b:(.*?)(?:#s(\d+))?$/.exec(id || '') || [];
const secJob = (b, i) => A.sttJobs[`b:${b.id}#s${i}`];
const bookJobs = b => Object.values(A.sttJobs).filter(j => bookOfJob(j.id)[1] === b.id);
function secStatus(b, i, c) {
  const j = secJob(b, i);
  if (j && BUSY.includes(j.status)) return `<span role="button" tabindex="0" class="s-tr busy" data-trstop="${esc(j.id)}" title="Stop transcribing this ${b.files.length > 1 ? 'part' : 'chapter'}" data-trpct="${esc(j.id)}">${j.status === 'running' ? `${j.pct || 0}%` : j.status === 'downloading' ? 'Model…' : 'Queued'}</span>`;
  if (A.trSec[b.id]?.[i]) return `<span class="s-tr done" title="Transcribed">${icon('check')}</span>`;
  return `<span role="button" tabindex="0" class="s-tr make" data-trsec="${i}" title="Transcribe just this ${b.files.length > 1 ? 'part' : 'chapter'}" aria-label="Transcribe ${esc(c.title)}">${icon('sparkle')}</span>`;
}
function transcriptBox(b) {
  const secs = bookSections(b);
  const jobs = bookJobs(b), busy = jobs.filter(j => BUSY.includes(j.status));
  const err = jobs.find(j => j.status === 'error');
  const has = A.trHas[b.id];
  const left = secs ? secs.filter((_, i) => !A.trSec[b.id]?.[i] && !BUSY.includes(secJob(b, i)?.status)).length : (has ? 0 : 1);
  const run = busy.find(j => j.status === 'running' || j.status === 'downloading');
  const prog = busy.length ? `<div class="tr-prog"><span class="pl-spinner on"></span><div><b>${run?.status === 'downloading' ? 'Downloading the AI model (one time only)…' : `Transcribing ${busy.length > 1 ? `${busy.length} sections` : run ? esc((run.title || '').split(' · ').slice(1).join(' · ') || 'this book') : '1 section'}…`}</b>
      <span class="bc-bar"><i style="transform:scaleX(${(run?.pct || 0) / 100})"></i></span><small data-trall>${run ? `${run.pct || 0}% of this section` : 'Waiting to start'} · each section is ready as soon as it's done</small></div>
      <button class="btn quiet sm" data-trstopall="${esc(b.id)}">Stop</button></div>` : '';
  const errHtml = err ? `<p class="hint-s warn">${esc(err.error)}</p>` : '';
  const allBtn = left ? `<button class="btn ghost" data-trmake="${esc(b.id)}">${icon('sparkle')}${secs ? (has || busy.length ? `Transcribe the other ${left}` : 'Transcribe all sections') : 'Make transcript'}</button>` : '';
  if (has) return `<div class="tr-box">${prog}
      <label class="tr-search">${icon('search')}<input type="search" placeholder="Search inside this book" data-trq value="${esc(A.trQ)}" spellcheck="false"></label>
      <div class="tr-results" id="trRes">${A.trQ ? trResults(b, A.trQ) : `<p class="hint-s">${icon('sparkle')}Search the transcribed sections here, or open the player and tap <b>Text</b> to read along.${secs && left ? ` ${allBtn}` : ''}</p>`}</div>${errHtml}</div>`;
  if (busy.length) return `<div class="tr-box">${prog}${errHtml}</div>`;
  return `<div class="tr-box"><div class="tr-make">
      <span class="tr-ico">${icon('sparkle')}</span>
      <div><b>Read along and search inside this book</b><p class="hint-s">Showtrove turns the narration into text with AI that runs on this PC. ${secs ? `Each ${b.files.length > 1 ? 'part' : 'chapter'} is done on its own, so tap ${icon('sparkle')} next to one to do just that section, or do them all. The one you're listening to goes first.` : 'Long books take a while, so leave it running.'}</p>
      ${errHtml}</div>${allBtn}</div></div>`;
}
// Which sections are fully transcribed: a part file is done when its transcript is complete,
// a chapter is done when every step of audio that covers it is done.
function sectionsDone(b, has) {
  const secs = bookSections(b); if (!secs) return [];
  return secs.map((c, i) => {
    const h = has[b.files.length > 1 ? i : 0]; if (!h) return false;
    if (b.files.length > 1 || h.complete) return !!h.complete;
    const n = h.chunk || 300, dur = b.files[0].duration || 0;
    const total = dur ? Math.max(1, Math.ceil(dur / n)) : Infinity;
    const a = Math.floor(c.start / n), z = Math.min(total - 1, Math.max(a, Math.ceil((c.start + c.dur) / n) - 1));
    for (let k = a; k <= z; k++) if (!(h.chunks || []).includes(k)) return false;
    return true;
  });
}
async function transcribeSections(b, which, urgent = false) {
  const secs = bookSections(b);
  const list = secs ? which.map(i => ({ i, file: secs[i].file, start: secs[i].start, end: secs[i].start + (secs[i].dur || 0), title: secs[i].title })) : null;
  try {
    const st = list ? await api.sttStart({ kind: 'book', id: b.id, title: b.title, sections: list, urgent })
      : await api.sttStart({ kind: 'book', id: b.id, files: b.files.map(f => f.path), title: b.title });
    if (!st.available) return toast('The offline AI isn\'t included in this version');
    (st.jobs || []).forEach(j => { A.sttJobs[j.id] = j; });
    rerender();
  } catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
// The section being listened to (or the first not done) goes first, then the rest in order
function sectionOrder(b) {
  const secs = bookSections(b) || [];
  const p = A.bookProgress[b.id];
  let at = 0;
  if (p?.file && !p.done) { const k = secs.findIndex(c => c.file === p.file && (p.pos || 0) >= c.start && (p.pos || 0) < c.start + (c.dur || Infinity)); if (k > 0) at = k; }
  const idx = secs.map((_, i) => i);
  return [...idx.slice(at), ...idx.slice(0, at)].filter(i => !A.trSec[b.id]?.[i] && !BUSY.includes(secJob(b, i)?.status));
}
function trResults(b, q) {
  const t = A.tr[b.id]; if (!t) { loadTranscript(b).then(() => { const r = $('#trRes'); if (r && A.book === b.id) r.innerHTML = trResults(b, A.trQ); }); return '<p class="hint-s">Searching…</p>'; }
  const needle = q.toLowerCase(), out = [];
  b.files.forEach((f, fi) => (t[f.path] || []).forEach(s => { if (out.length < 60 && s.t.toLowerCase().includes(needle)) out.push({ f, fi, s }); }));
  if (!out.length) return `<p class="hint-s">No “${esc(q)}” in this book${b.files.some(f => !t[f.path]) ? ' yet' : ''}.</p>`;
  const mark = txt => esc(txt).replace(new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), m => `<mark>${m}</mark>`);
  return `<p class="hint-s">${out.length}${out.length === 60 ? '+' : ''} place${out.length === 1 ? '' : 's'}</p>` + out.map(x => `<button class="tr-hit" data-trjump="${x.fi}:${x.s.s}"><span class="num">${b.files.length > 1 ? `Part ${x.fi + 1} · ` : ''}${fmtTime(x.s.s)}</span><span>${mark(x.s.t)}</span></button>`).join('');
}
async function loadTranscript(b) {
  if (A.tr[b.id]) return A.tr[b.id];
  A.tr[b.id] = await api.sttTranscript(b.files.map(f => f.path)).catch(() => ({}));
  return A.tr[b.id];
}
async function checkTranscript(b) {
  const r = await api.sttHas(b.files.map(f => f.path)).catch(() => []);
  const before = JSON.stringify([A.trHas[b.id], A.trSec[b.id]]);
  A.trHas[b.id] = r.some(x => x && x.n);
  A.trSec[b.id] = sectionsDone(b, r);
  if (before !== JSON.stringify([A.trHas[b.id], A.trSec[b.id]]) && A.book === b.id) rerender();
}
api.onStt(m => {
  if (m.type !== 'job' || m.job.kind !== 'book') return;
  const prev = A.sttJobs[m.job.id]?.status;
  A.sttJobs[m.job.id] = m.job;
  const id = bookOfJob(m.job.id)[1]; if (!id) return;
  const b = findBook(id);
  if (m.job.status === 'cancelled') delete A.sttJobs[m.job.id];
  if (m.job.status === 'done') {
    delete A.tr[id]; A.trHas[id] = true; AP.refreshText?.(id);
    toast(`Transcript ready: ${m.job.title}`, 'ok');
    if (b) checkTranscript(b);
  }
  if (A.book !== id) return;
  // progress only: patch the numbers in place, rebuild on a status change
  if (prev === m.job.status && m.job.status === 'running') {
    const pct = $(`[data-trpct="${CSS.escape(m.job.id)}"]`); if (pct) pct.textContent = `${m.job.pct || 0}%`;
    const bar = $('.tr-prog'); if (bar) { $('.bc-bar i', bar).style.transform = `scaleX(${(m.job.pct || 0) / 100})`; const sm = $('[data-trall]', bar); if (sm) sm.textContent = `${m.job.pct || 0}% of this section · each section is ready as soon as it's done`; }
  } else rerender();
});
function scanningNote() {
  return A.scanning ? `<div class="scan-note"><span class="pl-spinner on"></span>Reading your files… ${A.scanning.done} of ${A.scanning.total}</div>` : '';
}

/* ================= Binding ================= */
function audioView() {
  if (!A.loaded) { loadAudio(); return `<div class="page audio-page"></div>`; }
  return S.view === 'books' ? booksHtml() : musicHtml();
}
function bindAudio(main) {
  bindDJ(main);
  $$('[data-aadd]', main).forEach(b => b.onclick = async () => { setAudio(await api.addAudioFolder(b.dataset.aadd)); });
  $$('[data-mtab]', main).forEach(b => b.onclick = () => { A.musicTab = b.dataset.mtab; DJ.playlist = null; DJ.set = null; if (A.musicTab !== 'albums') A.artist = null; rerender(); });
  $$('[data-artist-clear]', main).forEach(b => b.onclick = () => { A.artist = null; rerender(); });
  $$('[data-artist]', main).forEach(b => b.onclick = () => { A.artist = b.dataset.artist; A.album = null; A.musicTab = 'albums'; rerender(true); });
  $$('[data-album]', main).forEach(b => b.onclick = e => { if (e.target.closest('[data-aplay]')) return; openAlbum(b.dataset.album); });
  $$('[data-book]', main).forEach(b => b.onclick = e => { if (e.target.closest('[data-bplay]')) return; openBook(b.dataset.book); });
  $$('[data-aplay]', main).forEach(b => b.onclick = e => { e.stopPropagation(); const al = findAlbum(b.dataset.aplay); if (al) AP.playList(al.tracks, 0, { albumKey: al.key, shuffle: false }); });
  $$('[data-ashuffle]', main).forEach(b => b.onclick = () => {
    const al = b.dataset.ashuffle ? findAlbum(b.dataset.ashuffle) : null;
    const list = al ? al.tracks : model().songs;
    if (list.length) AP.playList(list, Math.floor(Math.random() * list.length), { albumKey: al?.key, shuffle: true });
  });
  $$('[data-bplay]', main).forEach(b => b.onclick = e => { e.stopPropagation(); const bk = findBook(b.dataset.bplay); if (bk) AP.playBook(bk); });
  $$('[data-brestart]', main).forEach(b => b.onclick = () => { const bk = findBook(b.dataset.brestart); if (bk) AP.playBook(bk, { file: bk.files[0].path, pos: 0 }); });
  $$('[data-bch]', main).forEach(b => b.onclick = () => {
    const bk = findBook(A.book); const i = +b.dataset.bch;
    if (bk.files.length > 1) AP.playBook(bk, { file: bk.files[i].path, pos: 0 });
    else AP.playBook(bk, { file: bk.files[0].path, pos: A.chapters[bk.id][i].start });
  });
  $$('[data-trmake]', main).forEach(b => b.onclick = () => {
    const bk = findBook(b.dataset.trmake); if (!bk) return;
    transcribeSections(bk, bookSections(bk) ? sectionOrder(bk) : []);
  });
  $$('[data-trsec]', main).forEach(b => {
    const go = e => { e.stopPropagation(); e.preventDefault(); const bk = findBook(A.book); if (bk) transcribeSections(bk, [+b.dataset.trsec], true); };
    b.onclick = go; b.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') go(e); };
  });
  $$('[data-trstopall]', main).forEach(b => b.onclick = async () => {
    const bk = findBook(b.dataset.trstopall); if (!bk) return;
    for (const j of bookJobs(bk).filter(j => BUSY.includes(j.status))) { await api.sttCancel(j.id).catch(() => {}); delete A.sttJobs[j.id]; }
    rerender();
  });
  $$('[data-artplay],[data-artshuffle]', main).forEach(b => b.onclick = () => {
    const ar = model().artists.find(x => x.name === (b.dataset.artplay || b.dataset.artshuffle)); if (!ar) return;
    const list = ar.albums.flatMap(a => a.tracks);
    if (b.dataset.artshuffle) AP.playList(list, Math.floor(Math.random() * list.length), { shuffle: true });
    else AP.playList(list, 0, { shuffle: false });
  });
  $$('[data-trstop]', main).forEach(b => {
    const go = async e => { e.stopPropagation(); e.preventDefault(); await api.sttCancel(b.dataset.trstop); delete A.sttJobs[b.dataset.trstop]; rerender(); };
    b.onclick = go; if (b.tagName !== 'BUTTON') b.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') go(e); };
  });
  const trq = $('[data-trq]', main);
  if (trq) trq.oninput = () => { A.trQ = trq.value.trim(); const bk = findBook(A.book); $('#trRes').innerHTML = A.trQ ? trResults(bk, A.trQ) : ''; };
  main.onclick = e => {
    const h = e.target.closest('[data-trjump]'); if (!h) return;
    const bk = findBook(A.book); const [fi, s] = h.dataset.trjump.split(':');
    AP.playBook(bk, { file: bk.files[+fi].path, pos: Math.max(0, +s - 1) });
  };
  $$('[data-aback]', main).forEach(b => b.onclick = () => { A.album = null; A.book = null; rerender(true); });
  const songs = $$('[data-song]', main);
  songs.forEach(b => b.onclick = () => {
    const list = songs.map(x => A.tracks.find(t => t.path === x.dataset.song)).filter(Boolean);
    AP.playList(list, songs.indexOf(b), { albumKey: A.album });
  });
}
function rerender(top = false) {
  const main = $('#main');
  if (S.view !== 'music' && S.view !== 'books') return;
  const y = scrollY;
  main.innerHTML = audioView();
  bindAudio(main); bindCommon?.(main);
  window.scrollTo(0, top ? 0 : y);
}
async function openAlbum(key) {
  A.album = key; A.amb = null; rerender(true);
  const al = findAlbum(key);
  if (al?.cover) { const c = await ambientFrom(al.cover).catch(() => null); if (c && A.album === key) { $('.album-page')?.style.setProperty('--amb', c); A.amb = c; } }
}
async function openBook(id) {
  A.book = id; A.amb = null; A.trQ = ''; rerender(true);
  const b = findBook(id);
  if (b) { checkTranscript(b); api.sttState?.().then(st => { (st?.jobs || []).forEach(j => { if (j.kind === 'book') A.sttJobs[j.id] = j; }); if (A.book === id && bookJobs(b).length) rerender(); }).catch(() => {}); }
  if (b?.cover) ambientFrom(b.cover).then(c => { if (c && A.book === id) { $('.album-page')?.style.setProperty('--amb', c); A.amb = c; } }).catch(() => {});
  if (b && b.files.length === 1 && !(A.chapters ||= {})[id]) {
    A.chapters[id] = await api.chapters(b.files[0].path).catch(() => []);
    if (A.book === id && A.chapters[id].length) { rerender(); checkTranscript(b); }
  }
}
const shuffleArr = a => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };

function setAudio(st) {
  if (!st) return;
  Object.assign(A, { tracks: st.tracks, folders: st.folders, bookProgress: st.bookProgress || {}, audioRecent: st.audioRecent || {}, art: st.art || { albums: {}, artists: {}, books: {} }, analysis: st.analysis || {}, ratings: st.ratings || {}, likes: st.likes || {}, sets: st.sets || [], loaded: true });
  window.resetFacts?.();
  cache = null;
  rerender();
}
let loading = null;
function loadAudio() { loading ||= api.audioState().then(setAudio).finally(() => { loading = null; }); }
api.onAudio(st => { A.scanning = null; setAudio(st); });
api.onAudioProgress(p => {
  A.scanning = p.done < p.total ? p : null;
  const n = $('.scan-note'); if (n) n.lastChild.textContent = `Reading your files… ${p.done} of ${p.total}`; else if (A.scanning && A.loaded) rerender();
});

/* ================= Audio engine ================= */
const AP = (() => {
  const el = new Audio();
  el.preload = 'auto';
  let queue = [], idx = -1, ctx = {}, repeat = 'off', saveT = 0, sleepT = 0, sleepEnd = 0, sleepChapter = false;
  // Shuffle is a mode that stays on until you turn it off. `orig` keeps the unshuffled order so turning it off goes back to it.
  let shuffleOn = false, orig = null;
  try { shuffleOn = localStorage.getItem('st-shuffle') === '1'; } catch { /* ignore */ }
  const saveShuffle = () => { try { localStorage.setItem('st-shuffle', shuffleOn ? '1' : '0'); } catch { /* ignore */ } };
  const src = p => `cv://media/${btoa(unescape(encodeURIComponent(p))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  try { el.volume = +(localStorage.getItem('st-avol') ?? 0.9); } catch { /* ignore */ }

  function load(i, at = 0, play = true) {
    idx = i;
    const t = queue[idx]; if (!t) return;
    el.src = src(t.path);
    el.playbackRate = ctx.book ? (ctx.speed || 1) : 1;
    el.defaultPlaybackRate = el.playbackRate;
    const seek = () => { if (at > 0) el.currentTime = at; el.removeEventListener('loadedmetadata', seek); };
    el.addEventListener('loadedmetadata', seek);
    if (play) el.play().catch(() => {});
    session(); bar(); highlight();
  }
  function playList(list, start = 0, opts = {}) {
    if (!list.length) return;
    if (window.MIX?.active) MIX.stop();
    if (Player.isOpen?.() && !Player.isMini?.()) Player.close();
    if (ctx.book) saveBook(true);
    if (opts.shuffle !== undefined) { shuffleOn = !!opts.shuffle; saveShuffle(); }
    start = Math.max(0, Math.min(list.length - 1, start));
    const first = list[start];
    ctx = { albumKey: opts.albumKey || null };
    if (shuffleOn) { orig = list.slice(); queue = [first, ...shuffleArr(list.filter((_, i) => i !== start))]; start = 0; }
    else { orig = null; queue = list.slice(); }
    load(start);
    const key = opts.albumKey || albumKey(first);
    api.audioPlayed(key); A.audioRecent[key] = Date.now();
  }
  function playBook(b, from = null) {
    if (window.MIX?.active) MIX.stop();
    if (Player.isOpen?.() && !Player.isMini?.()) Player.close();
    const p = from || A.bookProgress[b.id];
    queue = b.files.slice(); orig = null;
    let speed = 1; try { speed = +(localStorage.getItem('st-bspeed') || 1); } catch { /* ignore */ }
    ctx = { book: b.id, title: b.title, author: b.author, cover: b.cover, speed: A.bookProgress[b.id]?.speed || speed };
    let i = p?.file ? Math.max(0, queue.findIndex(f => f.path === p.file)) : 0;
    let at = p && !p.done ? Math.max(0, (p.pos || 0) - (from ? 0 : 5)) : 0; // a few seconds back so you know where you are
    if (p?.done && !from) { i = 0; at = 0; }
    load(i, at);
    if (b.files.length === 1 && !(A.chapters ||= {})[b.id]) api.chapters(b.files[0].path).then(c => { A.chapters[b.id] = c; bar(); }).catch(() => {});
    loadText();
  }
  /* read-along text for audiobooks that have a transcript */
  let trSegs = null, npTab = 'chapters', userScrollT = 0, lastTx = -1;
  async function loadText() {
    trSegs = null; lastTx = -1;
    const b = ctx.book && findBook(ctx.book); if (!b) return;
    const has = await api.sttHas(b.files.map(f => f.path)).catch(() => []);
    if (!has.some(x => x && x.n)) return;
    const t = await loadTranscript(b);
    if (ctx.book !== b.id) return;
    trSegs = t; if (full) paintFull(); if (pop) paintPop();
  }

  /* ---------- pop-out: a small window over your other apps, with the words as they're read ---------- */
  let pop = null, lastPopLine = -2;
  api.onCompact(m => {
    if (m.kind !== 'audio') return;
    document.body.classList.toggle('compact', m.on);
    document.body.classList.toggle('compact-audio', m.on);
    document.body.classList.toggle('glass', !!(m.on && m.glass));
    if (m.on) { if (!cur()) { api.setCompact(false, 'audio'); return; } closeFull(); buildPop(); }
    else { pop?.remove(); pop = null; }
  });
  function buildPop() {
    pop?.remove();
    pop = html('<div class="ap-pop" role="region" aria-label="Now playing"></div>');
    document.body.append(pop);
    pop.addEventListener('click', e => {
      if (e.target.closest('[data-ap="back"]')) return api.setCompact(false, 'audio');
      onBarClick(e);
    });
    pop.addEventListener('pointerdown', e => { const r = e.target.closest('[data-np="seek"]'); if (r) scrub(e, r); });
    // see-through until you point at it, then solid so it's easy to read
    pop.addEventListener('pointerenter', () => { pop.classList.add('over'); api.popHover?.(true); });
    pop.addEventListener('pointerleave', () => { pop?.classList.remove('over'); api.popHover?.(false); });
    paintPop();
  }
  function paintPop() {
    if (!pop) return;
    const t = cur(); if (!t) return;
    const book = !!ctx.book, cover = book ? ctx.cover : t.cover, ch = book ? currentChapter() : null;
    const title = book ? ctx.title : t.title;
    const sub = book ? (ch?.title || t.title) : [t.artist, t.album].filter(Boolean).join(' · ');
    const reading = book && trSegs && (trSegs[t.path] || []).length;
    pop.classList.toggle('reading', !!reading);
    pop.innerHTML = `
      <div class="ap-bg">${cover ? `<img src="${img(cover)}" alt="">` : ''}</div>
      <div class="ap-head">
        <button class="ap-chip" data-ap="back" aria-label="Back to Showtrove" title="Back to Showtrove (Esc)">${icon('left')}<span>Back</span></button>
        <span class="ap-grip" aria-hidden="true"></span>
        <button class="ap-chip ap-x" data-np="close" aria-label="Stop and close" title="Stop and close">${icon('x')}</button>
      </div>
      <div class="ap-top">
        <span class="ap-art">${cover ? `<img src="${img(cover)}" alt="">` : `<span class="art-fallback" style="--h:${hueOf(title)}">${icon(book ? 'book' : 'note')}</span>`}</span>
        <span class="ap-info"><b>${esc(title)}</b><small>${esc(sub)}</small></span>
      </div>
      ${reading ? '<div class="ap-read"><p class="ap-now"></p><p class="ap-next"></p></div>' : ''}
      <div class="np-seek"><span class="num" data-np-t>0:00</span><div class="np-rail" data-np="seek"><i data-np-fill></i><b data-np-knob></b></div><span class="num" data-np-d></span></div>
      <div class="ap-ctrls">
        ${book ? `<button class="icon-btn" data-np="b30" aria-label="Back 30 seconds">${icon('back30')}</button>` : `<button class="icon-btn ${shuffleOn ? 'on' : ''}" data-np="shuffle" aria-label="Shuffle ${shuffleOn ? 'on' : 'off'}" aria-pressed="${shuffleOn}" title="Shuffle ${shuffleOn ? 'on' : 'off'}">${icon('shuffle')}</button><button class="icon-btn" data-np="prev" aria-label="Previous">${icon('prevtrack')}</button>`}
        <button class="np-play" data-np="toggle" aria-label="Play or pause">${icon(el.paused ? 'play' : 'pause')}</button>
        ${book ? `<button class="icon-btn" data-np="f30" aria-label="Forward 30 seconds">${icon('fwd30')}</button>` : `<button class="icon-btn" data-np="next" aria-label="Next">${icon('next')}</button>`}
        ${book ? `<button class="np-pill" data-np="speed" title="Speed">${fmtSpeed(ctx.speed)}</button><button class="icon-btn ${sleepEnd || sleepChapter !== false ? 'on' : ''}" data-np="sleep" aria-label="Sleep timer" title="Sleep timer">${icon('moon')}</button>` : heartBtn(t.path, 'np')}
      </div>`;
    lastPopLine = -2;
    tick();
  }
  function followPop() {
    if (!pop || !trSegs) return;
    const segs = trSegs[cur()?.path] || []; if (!segs.length) return;
    const t = el.currentTime;
    let i = -1; for (let k = 0; k < segs.length; k++) { if (segs[k].s <= t + 0.15) i = k; else break; }
    if (i === lastPopLine) return;
    lastPopLine = i;
    const now = $('.ap-now', pop), nx = $('.ap-next', pop); if (!now) return;
    now.textContent = segs[i]?.t || '…'; nx.textContent = segs[i + 1]?.t || '';
    now.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 260, easing: 'ease-out' });
  }
  addEventListener('keydown', e => {
    if (!pop || e.target.tagName === 'INPUT') return;
    if (e.key === 'Escape') { e.preventDefault(); api.setCompact(false, 'audio'); }
    else if (e.key === ' ') { e.preventDefault(); el.paused ? el.play() : el.pause(); }
    else if (e.key === 'ArrowLeft') skip(ctx.book ? -30 : -10);
    else if (e.key === 'ArrowRight') skip(ctx.book ? 30 : 10);
  }, true);
  function refreshText(id) { if (ctx.book === id) { delete A.tr[id]; loadText(); } }
  const cur = () => queue[idx];
  function next(auto = false) {
    if (ctx.book) { if (idx + 1 < queue.length) load(idx + 1); else finishBook(); return; }
    if (auto && repeat === 'one') return load(idx);
    if (idx + 1 < queue.length) load(idx + 1);
    else if (repeat === 'all' || !auto) load(0, 0, repeat === 'all' || !auto);
    else { el.pause(); bar(); }
  }
  function prev() {
    if (el.currentTime > 4 || idx === 0) { el.currentTime = 0; return; }
    load(idx - 1);
  }
  function finishBook() {
    el.pause();
    api.bookProgress({ id: ctx.book, file: cur()?.path, pos: 0, speed: ctx.speed, done: true });
    A.bookProgress[ctx.book] = { done: true, at: Date.now() };
    toast(`Finished “${ctx.title}”`, 'ok');
    bar(); if (S.view === 'books') rerender();
  }
  function saveBook(force = false) {
    if (!ctx.book || !cur()) return;
    if (!force && saveT && Date.now() - saveT < 5000) return;
    saveT = Date.now();
    const o = { id: ctx.book, file: cur().path, pos: el.currentTime || 0, speed: ctx.speed };
    A.bookProgress[ctx.book] = { ...o, at: Date.now() };
    api.bookProgress(o);
  }
  el.addEventListener('timeupdate', () => { tick(); saveBook(); checkSleep(); });
  el.addEventListener('pause', () => { saveBook(true); bar(); });
  el.addEventListener('play', () => { bar(); });
  el.addEventListener('ended', () => next(true));
  el.addEventListener('error', () => { if (cur()) { toast(`Can't play “${cur().title}”. Skipping.`); setTimeout(() => next(true), 600); } });

  /* chapters of the current book (multi-file books: each file is a part) */
  function chapterList() {
    if (!ctx.book) return null;
    if (queue.length > 1) { let t = 0; return queue.map((f, i) => { const c = { i, title: f.title, file: f.path, start: 0, dur: f.duration, abs: t }; t += f.duration || 0; return c; }); }
    return (A.chapters?.[ctx.book] || []).map((c, i) => ({ i, title: c.title, file: queue[0].path, start: c.start, dur: c.end - c.start }));
  }
  function currentChapter() {
    const list = chapterList(); if (!list?.length) return null;
    if (queue.length > 1) return list[idx];
    const t = el.currentTime; return list.find(c => t >= c.start && t < c.start + c.dur) || list[list.length - 1];
  }

  /* sleep timer */
  function setSleep(min) {
    clearTimeout(sleepT); sleepEnd = 0; sleepChapter = false;
    if (min === 'chapter') { sleepChapter = currentChapter()?.i ?? null; toast('Stops at the end of this chapter'); }
    else if (min) { sleepEnd = Date.now() + min * 60000; sleepT = setTimeout(() => fadeOut(), min * 60000); toast(`Sleep timer: ${min} minutes`); }
    else toast('Sleep timer off');
    bar();
  }
  function checkSleep() {
    if (sleepChapter === false || sleepChapter === null) return;
    const c = currentChapter();
    if (c && c.i !== sleepChapter) { sleepChapter = false; fadeOut(); }
  }
  function fadeOut() {
    const v0 = el.volume; let n = 0;
    const t = setInterval(() => { n++; el.volume = Math.max(0, v0 * (1 - n / 20)); if (n >= 20) { clearInterval(t); el.pause(); el.volume = v0; sleepEnd = 0; bar(); } }, 150);
  }

  /* media keys + Windows media overlay */
  function session() {
    if (!('mediaSession' in navigator)) return;
    const t = cur(); if (!t) return;
    const cover = ctx.book ? ctx.cover : t.cover;
    const meta = art => {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: ctx.book ? (currentChapter()?.title || t.title) : t.title,
          artist: ctx.book ? (ctx.author || '') : (t.artist || ''),
          album: ctx.book ? ctx.title : (t.album || ''),
          artwork: art ? [{ src: art, sizes: '512x512' }] : []
        });
      } catch { /* ignore */ }
    };
    meta(null);
    // Windows' media overlay only takes http/blob images: hand it a blob copy of the cover
    if (cover) blobArt(cover).then(u => { if (cur() === t) meta(u); }).catch(() => {});
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => el.play());
    ms.setActionHandler('pause', () => el.pause());
    ms.setActionHandler('previoustrack', () => ctx.book ? skip(-30) : prev());
    ms.setActionHandler('nexttrack', () => ctx.book ? skip(30) : next());
    ms.setActionHandler('seekto', d => { el.currentTime = d.seekTime; });
  }
  const artUrls = new Map();
  const blobArt = c => artUrls.get(c) || (artUrls.set(c, fetch(img(c)).then(r => r.blob()).then(b => URL.createObjectURL(b))), artUrls.get(c));
  const skip = s => { el.currentTime = Math.max(0, Math.min((el.duration || 0) - 0.5, el.currentTime + s)); };

  /* ---------- the floating bar ---------- */
  let barEl = null;
  function bar() {
    const t = cur();
    if (!t) { barEl?.remove(); barEl = null; document.body.classList.remove('has-np'); return; }
    document.body.classList.add('has-np');
    const book = !!ctx.book;
    const cover = book ? ctx.cover : t.cover;
    const ch = book ? currentChapter() : null;
    const title = book ? ctx.title : t.title;
    const sub = book ? (ch?.title || t.title) : [t.artist, t.album].filter(Boolean).join(' · ');
    const inner = `
      <button class="np-art" data-np="full" aria-label="Open now playing">${cover ? `<img src="${img(cover)}" alt="">` : `<span class="art-fallback" style="--h:${hueOf(title)}">${icon(book ? 'book' : 'note')}</span>`}</button>
      <button class="np-text" data-np="full"><b>${esc(title)}</b><small>${esc(sub)}</small></button>
      <div class="np-center">
        <div class="np-ctrls">
          ${book ? `<button class="icon-btn" data-np="b30" aria-label="Back 30 seconds">${icon('back30')}</button>` : `<button class="icon-btn" data-np="prev" aria-label="Previous">${icon('prevtrack')}</button>`}
          <button class="np-play" data-np="toggle" aria-label="${el.paused ? 'Play' : 'Pause'}">${icon(el.paused ? 'play' : 'pause')}</button>
          ${book ? `<button class="icon-btn" data-np="f30" aria-label="Forward 30 seconds">${icon('fwd30')}</button>` : `<button class="icon-btn" data-np="next" aria-label="Next">${icon('next')}</button>`}
        </div>
        <div class="np-seek"><span class="num" data-np-t>0:00</span><div class="np-rail" data-np="seek"><i data-np-fill></i><b data-np-knob></b></div><span class="num" data-np-d>${fmtTime(t.duration)}</span></div>
      </div>
      <div class="np-right">
        ${book ? '' : heartBtn(t.path, 'np')}
        ${book ? `<button class="np-pill" data-np="speed" title="Speed">${fmtSpeed(ctx.speed)}</button>
          <button class="icon-btn ${sleepEnd || sleepChapter !== false ? 'on' : ''}" data-np="sleep" aria-label="Sleep timer" title="Sleep timer">${icon('moon')}</button>`
        : `<button class="icon-btn ${shuffleOn ? 'on' : ''}" data-np="shuffle" aria-label="Shuffle ${shuffleOn ? 'on' : 'off'}" aria-pressed="${shuffleOn}" title="Shuffle ${shuffleOn ? 'on' : 'off'}">${icon('shuffle')}</button>
          <button class="icon-btn ${repeat !== 'off' ? 'on' : ''}" data-np="repeat" aria-label="Repeat: ${repeat}" title="Repeat: ${repeat}">${icon(repeat === 'one' ? 'repeat1' : 'repeat')}</button>`}
        <div class="np-vol"><button class="icon-btn" data-np="mute" aria-label="Mute">${icon(el.muted || !el.volume ? 'mute' : 'vol')}</button><input type="range" min="0" max="1" step="0.02" value="${el.volume}" aria-label="Volume" data-np-vol></div>
        <button class="icon-btn" data-np="pop" aria-label="Pop out" title="Pop out: keep listening in a small window over your other apps">${icon('popout')}</button>
        <button class="icon-btn" data-np="close" aria-label="Stop and close" title="Stop">${icon('x')}</button>
      </div>`;
    if (!barEl) {
      barEl = html(`<div class="np-bar" role="region" aria-label="Now playing"></div>`);
      document.body.append(barEl);
      barEl.addEventListener('click', onBarClick);
      barEl.addEventListener('input', e => { if (e.target.matches('[data-np-vol]')) { el.volume = +e.target.value; el.muted = false; try { localStorage.setItem('st-avol', el.volume); } catch { /* ignore */ } } });
      barEl.addEventListener('pointerdown', e => { const r = e.target.closest('[data-np="seek"]'); if (r) scrub(e, r); });
    }
    barEl.innerHTML = inner;
    barEl.classList.toggle('playing', !el.paused);
    tick();
    if (full) paintFull();
    if (pop) paintPop();
  }
  function scrub(e, rail) {
    const go = ev => { const r = rail.getBoundingClientRect(); const f = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)); if (el.duration) el.currentTime = f * el.duration; tick(); };
    go(e);
    const up = () => { removeEventListener('pointermove', go); removeEventListener('pointerup', up); };
    addEventListener('pointermove', go); addEventListener('pointerup', up);
  }
  const fmtSpeed = s => `${(+s || 1).toFixed(s % 1 ? (s * 100 % 10 ? 2 : 1) : 1).replace(/\.0$/, '')}×`;
  function onBarClick(e) {
    const b = e.target.closest('[data-np]'); if (!b) return;
    const k = b.dataset.np;
    if (k === 'toggle') el.paused ? el.play() : el.pause();
    else if (k === 'next') next();
    else if (k === 'prev') prev();
    else if (k === 'b30') skip(-30);
    else if (k === 'f30') skip(30);
    else if (k === 'mute') { el.muted = !el.muted; bar(); }
    else if (k === 'shuffle') toggleShuffle(); else if (k === 'repeat') { repeat = repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off'; bar(); }
    else if (k === 'speed') menuFor(b, [0.8, 1, 1.1, 1.2, 1.25, 1.5, 1.75, 2].map(v => [fmtSpeed(v), () => { ctx.speed = v; el.playbackRate = v; el.defaultPlaybackRate = v; try { localStorage.setItem('st-bspeed', v); } catch { /* ignore */ } saveBook(true); bar(); }, v === ctx.speed]));
    else if (k === 'sleep') menuFor(b, [['Off', () => setSleep(0), !sleepEnd && sleepChapter === false], ['15 minutes', () => setSleep(15)], ['30 minutes', () => setSleep(30)], ['45 minutes', () => setSleep(45)], ['1 hour', () => setSleep(60)], ['End of chapter', () => setSleep('chapter'), sleepChapter !== false]]);
    else if (k === 'close') stop();
    else if (k === 'full') openFull();
    else if (k === 'pop') { closeFull(); api.setCompact(true, 'audio'); }
  }
  function toggleShuffle() {
    if (ctx.book) return;
    shuffleOn = !shuffleOn; saveShuffle();
    const t = cur();
    if (t) {
      if (shuffleOn) { orig = queue.slice(); queue = [t, ...shuffleArr(queue.filter((_, i) => i !== idx))]; idx = 0; }
      else if (orig) { queue = orig; orig = null; idx = Math.max(0, queue.indexOf(t)); }
    }
    toast(shuffleOn ? 'Shuffle on' : 'Shuffle off');
    bar();
  }
  /* Play next / Add to queue */
  function enqueue(tracks, mode = 'end', label = '') {
    tracks = (tracks || []).filter(t => t && t.kind !== 'books');
    if (!tracks.length) return;
    const what = label || (tracks.length === 1 ? `“${tracks[0].title}”` : `${tracks.length} songs`);
    if (!cur() || ctx.book || window.MIX?.active) { playList(tracks, 0); toast(`Playing ${what}`); return; }
    if (mode === 'next') {
      queue.splice(idx + 1, 0, ...tracks);
      if (orig) { const o = orig.indexOf(cur()); orig.splice(o < 0 ? orig.length : o + 1, 0, ...tracks); }
      toast(`Playing next: ${what}`, 'ok');
    } else {
      queue.push(...tracks); orig?.push(...tracks);
      toast(`Added to queue: ${what}`, 'ok');
    }
    if (full) paintFull();
  }
  function menuFor(anchor, opts) {
    $('.np-menu')?.remove();
    const r = anchor.getBoundingClientRect();
    const m = html(`<div class="popover np-menu" role="menu">${opts.map(([l, , on], i) => `<button class="pm-item" data-i="${i}">${esc(l)}${on ? icon('check') : ''}</button>`).join('')}</div>`);
    document.body.append(m);
    m.style.left = `${Math.min(innerWidth - 200, r.left - 60)}px`; m.style.bottom = `${innerHeight - r.top + 10}px`; m.style.top = 'auto';
    m.onclick = e => { const b = e.target.closest('[data-i]'); if (b) { opts[+b.dataset.i][1](); m.remove(); } };
    const off = e => { if (!m.contains(e.target)) { m.remove(); removeEventListener('pointerdown', off, true); } };
    setTimeout(() => addEventListener('pointerdown', off, true));
  }
  function tick() {
    if (!barEl) return;
    const d = el.duration || cur()?.duration || 0, t = el.currentTime || 0, f = d ? t / d : 0;
    const set = (root) => {
      const tt = root.querySelector('[data-np-t]'); if (tt) tt.textContent = fmtTime(t);
      const dd = root.querySelector('[data-np-d]'); if (dd) dd.textContent = ctx.book ? '-' + fmtTime(Math.max(0, d - t)) : fmtTime(d);
      const fi = root.querySelector('[data-np-fill]'); if (fi) fi.style.transform = `scaleX(${f})`;
      const kn = root.querySelector('[data-np-knob]'); if (kn) kn.style.left = `${f * 100}%`;
    };
    set(barEl); if (full) { set(full); followText(); }
    if (pop) { set(pop); followPop(); }
    if (ctx.book) { const c = currentChapter(); if (c && c.i !== lastCh) { lastCh = c.i; bar(); session(); } }
  }
  let lastCh = null;
  function stop() {
    if (document.body.classList.contains('compact-audio')) api.setCompact(false, 'audio');
    saveBook(true); el.pause(); el.removeAttribute('src'); el.load();
    queue = []; idx = -1; ctx = {}; clearTimeout(sleepT); sleepEnd = 0; sleepChapter = false; closeFull(); bar(); highlight();
  }
  function highlight() {
    $$('.song.on').forEach(s => s.classList.remove('on'));
    const t = cur(); if (!t) return;
    $$(`.song[data-song="${CSS.escape(t.path)}"]`).forEach(s => s.classList.add('on'));
    document.body.classList.toggle('np-paused', el.paused);
  }
  el.addEventListener('play', highlight); el.addEventListener('pause', highlight);

  /* ---------- full-screen now playing ---------- */
  let full = null;
  function openFull() {
    if (full) return;
    full = html(`<div class="np-full" role="dialog" aria-label="Now playing"></div>`);
    document.body.append(full);
    full.addEventListener('click', e => {
      const b = e.target.closest('[data-np]'); if (b) return onBarClick(e);
      const q = e.target.closest('[data-q]'); if (q) { load(+q.dataset.q); return; }
      const tb = e.target.closest('[data-tab]'); if (tb) { npTab = tb.dataset.tab; userScrollT = 0; paintFull(); return; }
      const tx2 = e.target.closest('[data-tx]'); if (tx2) { el.currentTime = +tx2.dataset.tx; userScrollT = 0; el.play(); return; }
      const c = e.target.closest('[data-ch]'); if (c) { const ch = chapterList()[+c.dataset.ch]; if (queue.length > 1) load(ch.i); else el.currentTime = ch.start; }
      if (e.target.closest('[data-full-close]')) closeFull();
    });
    full.addEventListener('pointerdown', e => { const r = e.target.closest('[data-np="seek"]'); if (r) scrub(e, r); });
    addEventListener('keydown', fullKeys, true);
    paintFull();
  }
  function fullKeys(e) { if (e.key === 'Escape') { e.stopPropagation(); closeFull(); } else if (e.key === ' ' && e.target.tagName !== 'INPUT') { e.preventDefault(); el.paused ? el.play() : el.pause(); } }
  function closeFull() { if (!full) return; full.classList.add('out'); const f = full; full = null; removeEventListener('keydown', fullKeys, true); setTimeout(() => f.remove(), 300); }
  function paintFull() {
    if (!full) return;
    const t = cur(); if (!t) return closeFull();
    const book = !!ctx.book, cover = book ? ctx.cover : t.cover;
    const chs = book ? chapterList() : null, cc = book ? currentChapter() : null;
    const tabs = book && trSegs ? `<div class="npf-tabs"><button data-tab="chapters" class="${npTab !== 'text' ? 'on' : ''}">${queue.length > 1 ? 'Parts' : 'Chapters'}</button><button data-tab="text" class="${npTab === 'text' ? 'on' : ''}">${icon('sparkle')}Text</button></div>` : '';
    const side = book && trSegs && npTab === 'text'
      ? tabs + `<div class="np-list np-read" id="npText">${(trSegs[t.path] || []).map((s, i) => `<p class="tx" data-tx="${s.s}" data-i="${i}">${esc(s.t)}</p>`).join('') || '<p class="hint">No text for this part yet.</p>'}</div>`
      : tabs + (book
      ? (chs?.length ? `<h3>${queue.length > 1 ? 'Parts' : 'Chapters'}</h3><div class="np-list">${chs.map(c => `<button class="np-li ${cc?.i === c.i ? 'on' : ''}" data-ch="${c.i}"><span class="num">${c.i + 1}</span><b>${esc(c.title)}</b><small class="num">${fmtTime(c.dur)}</small></button>`).join('')}</div>` : '')
      : `<h3>Up next</h3><div class="np-list">${queue.slice(idx + 1, idx + 40).map((q, j) => `<button class="np-li" data-q="${idx + 1 + j}">${q.cover ? `<img src="${img(q.cover)}" alt="">` : '<span class="num">♪</span>'}<b>${esc(q.title)}<small>${esc(q.artist || '')}</small></b><small class="num">${fmtTime(q.duration)}</small></button>`).join('') || '<p class="hint">Nothing queued. It stops after this song.</p>'}</div>`);
    full.innerHTML = `
      <div class="npf-bg">${cover ? `<img src="${img(cover)}" alt="">` : ''}</div>
      <button class="icon-btn npf-close" data-full-close aria-label="Close">${icon('down')}</button>
      <button class="icon-btn npf-pop" data-np="pop" aria-label="Pop out" title="Pop out">${icon('popout')}</button>
      <div class="npf-main">
        <div class="npf-art ${el.paused ? 'paused' : ''}">${cover ? `<img src="${img(cover)}" alt="">` : `<span class="art-fallback" style="--h:${hueOf(t.title)}">${icon(book ? 'book' : 'note')}</span>`}</div>
        ${book ? '' : `<div class="npf-like">${heartBtn(t.path, 'big')}</div>`}
        <div class="npf-meta"><h2>${esc(book ? (cc?.title || t.title) : t.title)}</h2><p>${esc(book ? `${ctx.title}${ctx.author ? ' · ' + ctx.author : ''}` : [t.artist, t.album].filter(Boolean).join(' — '))}</p></div>
        <div class="np-seek big"><span class="num" data-np-t>0:00</span><div class="np-rail" data-np="seek"><i data-np-fill></i><b data-np-knob></b></div><span class="num" data-np-d></span></div>
        <div class="np-ctrls big">
          ${book ? `<button class="icon-btn" data-np="b30" aria-label="Back 30 seconds">${icon('back30')}</button>` : `<button class="icon-btn ${shuffleOn ? 'on' : ''}" data-np="shuffle" aria-label="Shuffle ${shuffleOn ? 'on' : 'off'}" aria-pressed="${shuffleOn}">${icon('shuffle')}</button><button class="icon-btn" data-np="prev" aria-label="Previous">${icon('prevtrack')}</button>`}
          <button class="np-play" data-np="toggle" aria-label="Play or pause">${icon(el.paused ? 'play' : 'pause')}</button>
          ${book ? `<button class="icon-btn" data-np="f30" aria-label="Forward 30 seconds">${icon('fwd30')}</button>` : `<button class="icon-btn" data-np="next" aria-label="Next">${icon('next')}</button><button class="icon-btn ${repeat !== 'off' ? 'on' : ''}" data-np="repeat" aria-label="Repeat">${icon(repeat === 'one' ? 'repeat1' : 'repeat')}</button>`}
        </div>
        ${book ? `<div class="npf-extra"><button class="np-pill" data-np="speed">${fmtSpeed(ctx.speed)}</button><button class="np-pill ${sleepEnd || sleepChapter !== false ? 'on' : ''}" data-np="sleep">${icon('moon')}${sleepEnd ? `${Math.ceil((sleepEnd - Date.now()) / 60000)} min` : sleepChapter !== false ? 'End of chapter' : 'Sleep'}</button></div>` : ''}
      </div>
      <aside class="npf-side">${side}</aside>`;
    lastTx = -1;
    tick();
    full.querySelector('.np-li.on')?.scrollIntoView({ block: 'center' });
    const nt = full.querySelector('#npText');
    if (nt) ['wheel', 'touchmove', 'pointerdown'].forEach(ev => nt.addEventListener(ev, () => { userScrollT = Date.now(); }, { passive: true }));
  }
  function followText() {
    if (!full || npTab !== 'text' || !trSegs) return;
    const segs = trSegs[cur()?.path] || []; const t = el.currentTime;
    let i = -1; for (let k = 0; k < segs.length; k++) { if (segs[k].s <= t + 0.15) i = k; else break; }
    if (i === lastTx) return;
    full.querySelector('.tx.on')?.classList.remove('on');
    const p = full.querySelector(`.tx[data-i="${i}"]`);
    if (p) { p.classList.add('on'); if (Date.now() - userScrollT > 4000) p.scrollIntoView({ block: 'center', behavior: lastTx < 0 ? 'auto' : 'smooth' }); }
    lastTx = i;
  }

  // Video takes over: music pauses
  const origOpen = Player.open;
  Player.open = (...a) => { if (!el.paused) { el.pause(); } return origOpen(...a); };

  function state() {
    const t = cur(); if (!t) return null;
    const ch = ctx.book ? currentChapter() : null;
    return { kind: ctx.book ? 'book' : 'music', title: ctx.book ? ctx.title : t.title, sub: ctx.book ? (ch?.title || t.title) : [t.artist, t.album].filter(Boolean).join(' · '),
      art: ctx.book ? ctx.cover : t.cover, pos: el.currentTime || 0, dur: el.duration || t.duration || 0, paused: el.paused, volume: el.volume, muted: el.muted, hasNext: !ctx.book && idx + 1 < queue.length };
  }
  function remote(c) {
    if (!cur()) return;
    if (c.cmd === 'toggle') el.paused ? el.play() : el.pause();
    else if (c.cmd === 'skip') skip(+c.by || 10);
    else if (c.cmd === 'seek') el.currentTime = +c.to || 0;
    else if (c.cmd === 'vol') { el.volume = Math.max(0, Math.min(1, +c.v)); el.muted = false; bar(); }
    else if (c.cmd === 'mute') { el.muted = !el.muted; bar(); }
    else if (c.cmd === 'next') ctx.book ? skip(30) : next();
    else if (c.cmd === 'prev') ctx.book ? skip(-30) : prev();
    else if (c.cmd === 'stop') stop();
  }
  return { refreshText, state, remote, playList, playBook, enqueue, playNext: (t, l) => enqueue(t, 'next', l), addToQueue: (t, l) => enqueue(t, 'end', l), get shuffle() { return shuffleOn; }, toggle: () => (el.paused ? el.play() : el.pause()), get current() { return cur(); }, get playing() { return !el.paused; }, stop };
})();
window.AP = AP;
window.audioView = audioView;
window.bindAudio = bindAudio;
loadAudio();
