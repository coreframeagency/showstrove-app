// Background music analysis queue: tempo, key, energy, intro/outro for every song (not audiobooks).
const fs = require('fs');
const path = require('path');

const VERSION = 1;
function createAnalyzer({ getStore, ffmpegPath, send, onBatch }) {
  let proc = null, busy = false, pending = new Map(), seq = 0, queue = [], total = 0, done = 0, paused = false, inline = false, crashes = 0;
  const store = () => getStore();
  const data = () => (store().data.audioAnalysis ||= {});

  function worker() {
    if (proc) return proc;
    if (inline) return inlineWorker();
    try {
      const { utilityProcess } = require('electron');
      proc = utilityProcess.fork(path.join(__dirname, 'analysis-proc.js'), [], { serviceName: 'Showtrove music analysis' });
      proc.on('message', m => { const r = pending.get(m.id); if (r) { pending.delete(m.id); r(m); } });
      proc.on('exit', () => { proc = null; for (const r of pending.values()) r({ ok: false, error: 'stopped' }); pending.clear(); });
      return proc;
    } catch {
      inline = true; // plain Node (tests), or the background process can't start
      return inlineWorker();
    }
  }
  function inlineWorker() {
    const { handle } = require('./analysis-proc');
    proc = { postMessage: m => handle(m).then(r => { const f = pending.get(r.id); if (f) { pending.delete(r.id); f(r); } }), kill() {} };
    return proc;
  }
  const run = file => new Promise(res => { const id = ++seq; pending.set(id, res); worker().postMessage({ id, file, ffmpeg: ffmpegPath }); });

  function needs(t) {
    const a = data()[t.path];
    return !a || a.v !== VERSION || a.mt !== t.mt;
  }
  function enqueueAll() {
    const tracks = Object.values(store().data.audio?.files || {}).filter(t => t.kind !== 'books' && needs(t));
    const have = new Set(queue);
    for (const t of tracks) if (!have.has(t.path)) queue.push(t.path);
    total = done + queue.length;
    pump();
  }
  async function pump() {
    if (busy || paused || !queue.length) return;
    busy = true;
    let since = 0;
    while (queue.length && !paused) {
      const file = queue.shift();
      const t = store().data.audio?.files?.[file];
      if (!t || !fs.existsSync(file)) { done++; continue; }
      const r = await run(file);
      if (!r.ok && r.error === 'stopped') {
        // the background process died: try again, and after twice fall back to this process
        if (++crashes >= 2) inline = true;
        queue.unshift(file); proc = null; continue;
      }
      data()[file] = r.ok ? { ...r.result, v: VERSION, mt: t.mt } : { v: VERSION, mt: t.mt, failed: true };
      done++; since++;
      send('analysis', { done, total });
      if (since >= 10) { since = 0; store().save(); onBatch?.(); }
    }
    store().save(); onBatch?.();
    busy = false;
    if (!queue.length) { done = 0; total = 0; send('analysis', { done: 0, total: 0 }); if (proc?.kill) { try { proc.kill(); } catch { /* gone */ } proc = null; } }
  }
  return {
    enqueueAll,
    pause: v => { paused = !!v; if (!paused) pump(); },
    status: () => ({ done, total, running: busy }),
    reanalyze: file => { delete data()[file]; queue.unshift(file); total++; pump(); }
  };
}
module.exports = { createAnalyzer, VERSION };
