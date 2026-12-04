'use strict';
/* レイアウト数値検証: public/app.js の computeSlots をそのまま取り出して評価し、
   人数2〜8で「スロットがテーブルからはみ出さない」「中央バスケットと重ならない」
   「スロット同士が重ならない」「自分が一番下」を数値で確認する。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const m = src.match(/const SLOT_W[\s\S]*?function computeSlots[\s\S]*?\n\}/);
if (!m) { console.error('computeSlots が見つかりません'); process.exit(1); }
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(m[0] + '\nthis.__out = { computeSlots, SLOT_W, SLOT_H, CENTER_W, CENTER_H };', sandbox);
const { computeSlots, SLOT_W, SLOT_H, CENTER_W, CENTER_H } = sandbox.__out;

let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  PASS: ${label}`);
  else { failures++; console.log(`  FAIL: ${label}`); }
}

for (const [w, h] of [[900, 520], [1100, 560], [680, 380]]) {
  console.log(`== テーブル ${w}x${h} ==`);
  for (let n = 2; n <= 8; n++) {
    for (let self = 0; self < n; self++) {
      const pos = computeSlots(n, w, h, self);
      const inBounds = pos.every(p => p.x >= SLOT_W / 2 - 0.01 && p.x <= w - SLOT_W / 2 + 0.01 && p.y >= SLOT_H / 2 - 0.01 && p.y <= h - SLOT_H / 2 + 0.01);
      ok(inBounds, `n=${n} self=${self}: 全スロットがテーブル内に収まる`);
      const cx = w / 2, cy = h / 2;
      const noCenter = pos.every(p => Math.abs(p.x - cx) >= (CENTER_W + SLOT_W) / 2 - 0.01 || Math.abs(p.y - cy) >= (CENTER_H + SLOT_H) / 2 - 0.01);
      ok(noCenter, `n=${n} self=${self}: 中央バスケットと重ならない`);
      let noOverlap = true;
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        if (Math.abs(pos[i].x - pos[j].x) < SLOT_W - 0.01 && Math.abs(pos[i].y - pos[j].y) < SLOT_H - 0.01) noOverlap = false;
      }
      ok(noOverlap, `n=${n} self=${self}: スロット同士が重ならない`);
      const me = pos[self];
      ok(Math.abs(me.x - cx) < 0.01 && me.y === Math.max(...pos.map(p => p.y)), `n=${n} self=${self}: 自分が一番下の中央`);
    }
  }
}
console.log(failures ? `\n${failures} 件の失敗` : '\nALL PASS');
process.exit(failures ? 1 : 0);
