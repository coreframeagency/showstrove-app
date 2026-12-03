// Runs in its own background process: decodes a song with ffmpeg and measures it (see dsp.js).
const { spawn } = require('child_process');
const os = require('os');
const { analyze, SR } = require('./dsp');
try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* fine */ }

function decode(ffmpeg, file) {
  return new Promise((res, rej) => {
    // up to 15 minutes is plenty for a song
    const p = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-t', '900', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { windowsHide: true });
    const chunks = []; let n = 0;
    p.stdout.on('data', c => { chunks.push(c); n += c.length; });
    p.on('error', rej);
    p.on('close', code => {
      if (code !== 0 && !n) return rej(new Error('Could not read this file'));
      const buf = Buffer.concat(chunks, n - (n % 4));
      res(new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4));
    });
  });
}
async function handle(msg) {
  try { const x = await decode(msg.ffmpeg, msg.file); return { id: msg.id, ok: true, result: analyze(x) }; }
  catch (e) { return { id: msg.id, ok: false, error: e.message }; }
}
if (process.parentPort) process.parentPort.on('message', async e => process.parentPort.postMessage(await handle(e.data)));
module.exports = { handle };
