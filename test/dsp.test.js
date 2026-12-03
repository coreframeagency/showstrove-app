// Tempo / key / intro-outro detection on generated music with known answers.
const assert = require('assert');
const { analyze, SR } = require('../src/main/dsp');
function song(bpm, freqs, dur = 90, intro = 16, outro = 16) {
  const x = new Float32Array(Math.round(dur * SR)), P = 60 / bpm;
  for (let i = 0; i < x.length; i++) {
    const t = i / SR, ph = t % P, on = t >= intro && t <= dur - outro;
    let v = freqs.reduce((s, f) => s + 0.12 * Math.sin(2 * Math.PI * f * t), 0);
    if (on) v += 0.7 * Math.sin(2 * Math.PI * 58 * ph) * Math.exp(-14 * ph);
    x[i] = v;
  }
  return x;
}
const cases = [
  [124, [220, 261.63, 329.63], 124, '8A'],   // A minor
  [128, [261.63, 329.63, 392], 128, '8B'],   // C major
  [140, [196, 233.08, 293.66], 140, '6A'],   // G minor
  [174, [174.61, 207.65, 261.63], 174, '4A'] // F minor
];
let n = 0;
for (const [bpm, ch, wantBpm, wantKey] of cases) {
  const a = analyze(song(bpm, ch));
  assert.strictEqual(a.bpm, wantBpm, `tempo ${bpm}: got ${a.bpm}`);
  assert.strictEqual(a.camelot, wantKey, `key for ${bpm}: got ${a.camelot}`);
  const period = 60 / bpm, off = Math.min(a.beat0 % period, period - (a.beat0 % period));
  assert.ok(off < 0.02, `first beat for ${bpm} off by ${off.toFixed(3)}s`);
  assert.ok(Math.abs(a.introEnd - 16) < 2.5, `intro for ${bpm}: ${a.introEnd}`);
  assert.ok(Math.abs(a.outroStart - 74) < 2.5, `outro for ${bpm}: ${a.outroStart}`);
  n++;
}
console.log(`dsp: ${n} songs analysed correctly`);
