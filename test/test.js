'use strict';
/* ワードバスケット オンライン版 自動テスト。
   サーバーをテスト用ポート + WB_TEST_RIG=1 + WB_TEST_DICT_DELAY_MS=700 で起動し、WebSocketで検証する。
   - デッキ構成 (ユニット)
   - タイピング: 辞書OKの通しプレイ+勝利 / 辞書外フォールバック (確認待ち→他プレイヤー確認で救済)
   - 場変更却下: 確認待ちが場変更で無効化 / 辞書確認中にリセットで場が変わると却下
   - 通話モードの即出し (言葉なし)
   - 秘密フィルタ: 他人の手札IDが自分の受信メッセージに一切混ざらない
   - 再接続 / 解散 / 中断投票 (否決+クールダウン→全員同意でロビー) / リセット
   - CPU込み完走 (人間アイドル、CPUだけで決着) */
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');
const G = require('../lib/game');

const PORT = 3231;
const URL = `ws://127.0.0.1:${PORT}`;
let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  PASS: ${label}`);
  else { failures++; console.log(`  FAIL: ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Client {
  constructor(name) { this.name = name; this.msgs = []; this.states = []; this.raw = []; this.lastState = null; }
  async connect() {
    this.ws = new WebSocket(URL);
    await new Promise((res, rej) => { this.ws.once('open', res); this.ws.once('error', rej); });
    this.ws.on('message', data => {
      const text = data.toString();
      this.raw.push(text);
      let m; try { m = JSON.parse(text); } catch { return; }
      this.msgs.push(m);
      if (m.type === 'state') { this.lastState = m; this.states.push(m); }
      if (m.type === 'joined') { this.joined = m; }
    });
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  close() { try { this.ws.close(); } catch {} }
  async waitFor(pred, label, timeout = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      await sleep(40);
    }
    throw new Error(`timeout: ${label} (${this.name})`);
  }
  async waitState(pred, label, timeout = 30000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (this.lastState && pred(this.lastState)) return this.lastState;
      await sleep(40);
    }
    throw new Error(`timeout(state): ${label} (${this.name})`);
  }
  rawText() { return this.raw.join('\n'); }
}

async function makeRoom(hostName, rig) {
  const host = new Client(hostName);
  await host.connect();
  host.send({ type: 'create', name: hostName, fast: true, rig });
  await host.waitFor(m => m.type === 'joined', 'create joined');
  return host;
}
async function joinRoom(name, code) {
  const c = new Client(name);
  await c.connect();
  c.send({ type: 'join', code, name });
  await c.waitFor(m => m.type === 'joined', 'join joined');
  return c;
}
const char = c => ({ type: 'char', char: c });

async function main() {
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), WB_TEST_RIG: '1', WB_TEST_DICT_DELAY_MS: '700' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(900);

  try {
    console.log('== CPU速度レベル (ユニット) ==');
    {
      ok(JSON.stringify(G.CPU_LEVEL_LIST) === JSON.stringify([1, 2, 3, 4, 5, 10]), 'レベルは 1,2,3,4,5,10 の6段階 (6〜9は無い)');
      ok(G.sanitizeCpuLevel(1) === 1 && G.sanitizeCpuLevel(5) === 5 && G.sanitizeCpuLevel(10) === 10, '正規のレベルはそのまま通る');
      ok(G.sanitizeCpuLevel(6) === 3 && G.sanitizeCpuLevel(9) === 3 && G.sanitizeCpuLevel(0) === 3, '不正なレベル (6〜9, 0) はデフォルトLv3に丸める');
      ok(G.sanitizeCpuLevel('abc') === 3 && G.sanitizeCpuLevel(undefined) === 3 && G.sanitizeCpuLevel(null) === 3, '文字列や未指定もデフォルトLv3に丸める');
      ok(G.sanitizeCpuLevel('5') === 5 && G.sanitizeCpuLevel('10') === 10, '数字文字列は数値として解釈する');
      const ranges = { 1: [18000, 24000], 2: [12000, 16000], 3: [8000, 11000], 4: [5000, 7000], 5: [2600, 4000], 10: [600, 900] };
      for (const [lv, [lo, hi]] of Object.entries(ranges)) {
        let inRange = true, min = Infinity, max = -Infinity;
        for (let i = 0; i < 200; i++) { const v = G.cpuIntervalMs(Number(lv)); if (v < lo || v > hi) inRange = false; min = Math.min(min, v); max = Math.max(max, v); }
        ok(inRange && max - min > (hi - lo) * 0.5, `Lv${lv} の間隔は ${lo}〜${hi}ms の範囲でランダム幅がある (実測 ${min}〜${max})`);
      }
      ok(G.cpuIntervalMs(1, 0) > G.cpuIntervalMs(10, 1), 'Lv1の最速でもLv10の最遅より遅い (レベル差が実際に出る)');
      ok(G.cpuIntervalMs(5, 0) === 2600 && G.cpuIntervalMs(5, 1) === 4000, 'Lv5は従来の速さ 2600〜4000ms');
    }

    console.log('== デッキ構成 (ユニット) ==');
    {
      const cfg = G.defaultSettings();
      const counts = G.deckCounts(cfg);
      ok(counts.chars === 45 && counts.rows === 9 && counts.nums === 6 && counts.total === 60, `デフォルトは文字45・行ワイルド9・数字ワイルド6=60枚 (実際: ${JSON.stringify(counts)})`);
      const deck = G.buildDeck(cfg);
      ok(deck.length === 60 && new Set(deck.map(c => c.id)).size === 60, 'デッキ60枚・ID重複なし');
      const custom = G.defaultSettings();
      Object.keys(custom.charRows).forEach(k => { custom.charRows[k] = (k === 'あ行'); });
      Object.keys(custom.rowWilds).forEach(k => { custom.rowWilds[k] = false; });
      Object.keys(custom.numWilds).forEach(k => { custom.numWilds[k] = false; });
      ok(G.buildDeck(custom).length === 5, 'カスタム設定 (あ行のみ) では5枚になる');
    }

    console.log('== タイピング: 辞書OK + 秘密フィルタ + 勝利 ==');
    {
      const rig = { hands: [[char('み'), char('さ')], [char('あ'), char('い')]], field: char('こ'), deck: [char('う'), char('え')] };
      const A = await makeRoom('A', rig);
      const B = await joinRoom('B', A.joined.code);
      await A.waitState(s => s.phase === 'lobby' && s.players.length === 2, 'ロビー2人');
      A.send({ type: 'start' });
      const stA = await A.waitState(s => s.phase === 'playing', '対局開始');
      const stB = await B.waitState(s => s.phase === 'playing', 'Bにも開始が届く');
      // 秘密フィルタ: Bの受信全メッセージにAの手札カードIDが含まれない
      const aHandIds = stA.yourHand.map(c => c.id);
      const bRaw = B.rawText();
      ok(aHandIds.length === 2 && aHandIds.every(id => !bRaw.includes(`"id":${id}`)), 'Bの受信メッセージにAの手札IDが混ざっていない');
      ok(stB.yourHand.every(c => !aHandIds.includes(c.id)), 'Bの yourHand はBのカードだけ');
      ok(stB.players.find(p => p.id !== stB.youId).handCount === 2 && !('hand' in stB.players[0]), '他人の手札は枚数だけ公開');
      // 辞書OK: こ+み → こづつみ (内蔵辞書)。cardIdは文字列で送っても通ること
      const miCard = stA.yourHand.find(c => c.char === 'み');
      A.send({ type: 'submitWord', cardId: String(miCard.id), word: 'こづつみ', fieldId: stA.field.id });
      const mid = await A.waitState(s => s.field && s.field.char === 'み' && s.yourHand.length === 1, '辞書OKの言葉で場に出る');
      ok(true, '内蔵辞書にある言葉は即OKで場に出る');
      // 判定レポート: 辞書ヒットでレポートが全員に届き、段階と根拠が入っている
      const repState = await B.waitState(s => (s.reports || []).some(r => r.word === 'こづつみ'), 'Bにも判定レポートが届く');
      const rep = repState.reports.find(r => r.word === 'こづつみ');
      ok(rep.stage === 'dict' && rep.result === 'ok' && /内蔵辞書/.test(rep.basis) && rep.playerName === 'A', `辞書ヒットのレポートに段階・結果・根拠が入っている (stage=${rep.stage}, result=${rep.result})`);
      // 要約は非同期で後追い配信される (取れても取れなくても文字列で正直に記録される)
      const repDone = await A.waitState(s => { const r = (s.reports || []).find(x => x.word === 'こづつみ'); return r && typeof r.summary === 'string' && r.summary.length > 0; }, 'レポートの要約が後追いで届く', 40000);
      ok(!!repDone, `レポートの要約欄が非同期で埋まる: "${repDone.reports.find(x => x.word === 'こづつみ').summary.slice(0, 40)}..."`);
      // 最後の1枚は4文字以上: み+さ → みちくさ であがり
      const saCard = mid.yourHand[0];
      A.send({ type: 'submitWord', cardId: saCard.id, word: 'みちくさ', fieldId: mid.field.id });
      const end = await A.waitState(s => s.phase === 'gameEnd', 'Aが勝って終了', 30000);
      ok(end.winnerId === end.youId, '辞書OKの言葉で最後の1枚を出してAの勝ち');
      ok(end.history[0] && end.history[0].word === 'みちくさ', '履歴に言葉が構造化されて残る');
      A.close(); B.close();
    }

    console.log('== タイピング: 辞書外フォールバック / 場変更で確認待ち無効化 / 救済 ==');
    {
      const rig = { hands: [[char('ま'), char('あ')], [char('り'), char('あ')]], field: char('こ'), deck: [char('う'), char('え'), char('お')] };
      const A = await makeRoom('A2', rig);
      const B = await joinRoom('B2', A.joined.code);
      A.send({ type: 'start' });
      const stA = await A.waitState(s => s.phase === 'playing', '対局開始');
      const maCard = stA.yourHand.find(c => c.char === 'ま');
      A.send({ type: 'submitWord', cardId: maCard.id, word: 'こぬま', fieldId: stA.field.id });
      const pendState = await A.waitState(s => s.pending && s.pending.length === 1 && s.pending[0].word === 'こぬま', '辞書外で確認待ちになる (ハード却下ではない)', 30000);
      const submissionId = pendState.pending[0].id;
      ok(true, '辞書で確認できない言葉は全員確認 (フォールバック) 状態になる');
      const pendRep = (pendState.reports || []).find(r => r.word === 'こぬま');
      ok(pendRep && pendRep.stage === 'fallback' && pendRep.result === 'pending', '辞書外の言葉もレポートに残る (段階=全員確認, 結果=確認待ち)');
      // Bが辞書OKの言葉を出すと場が変わり、確認待ちは無効化される
      const stB = B.lastState;
      const riCard = stB.yourHand.find(c => c.char === 'り');
      B.send({ type: 'submitWord', cardId: riCard.id, word: 'こおり', fieldId: stB.field.id });
      await A.waitState(s => s.field && s.field.char === 'り' && s.pending.length === 0, '場変更で確認待ちが無効化される');
      ok(true, '場札が変わると確認待ちは自動で無効になる');
      B.send({ type: 'confirmPending', submissionId, ok: true });
      const err = await B.waitFor(m => m.type === 'error' && /確認待ちはもうありません/.test(m.message), '無効化済みの確認はエラーになる');
      ok(!!err, '無効化された確認待ちを確認しようとするとエラーが返る');
      // 新しい場札で再度辞書外 → Bが確認して救済で出せる
      const stA2 = A.lastState;
      const ma2 = stA2.yourHand.find(c => c.char === 'ま');
      A.send({ type: 'submitWord', cardId: ma2.id, word: 'りたま', fieldId: stA2.field.id });
      const pend2 = await A.waitState(s => s.pending && s.pending.length === 1 && s.pending[0].word === 'りたま', '2回目の確認待ち', 30000);
      B.send({ type: 'confirmPending', submissionId: pend2.pending[0].id, ok: true });
      const played = await A.waitState(s => s.field && s.field.char === 'ま', '確認 (救済) で場に出る');
      ok(played.history[0] && played.history[0].forced === true, '救済で出たことが履歴に残る');
      const rescueRep = (played.reports || []).find(r => r.word === 'りたま');
      ok(rescueRep && rescueRep.stage === 'fallback' && rescueRep.result === 'rescued', '救済の結果もレポートに残る (結果=救済で受理)');
      A.close(); B.close();
    }

    console.log('== 場変更却下: 辞書確認中にリセットで場が変わると提出は無効 ==');
    {
      const rig = { hands: [[char('ま'), char('あ')], [char('り'), char('ぬ')]], field: char('こ'), deck: [char('う'), char('え'), char('お'), char('か')] };
      const A = await makeRoom('A3', rig);
      const B = await joinRoom('B3', A.joined.code);
      A.send({ type: 'start' });
      const stA = await A.waitState(s => s.phase === 'playing', '対局開始');
      const maCard = stA.yourHand.find(c => c.char === 'ま');
      A.send({ type: 'submitWord', cardId: maCard.id, word: 'こぬま', fieldId: stA.field.id });
      await sleep(200); // 辞書確認 (遅延700ms+検索) の最中にBがリセットして場を変える
      B.send({ type: 'reset' });
      await B.waitState(s => s.field && s.field.char === 'ぬ', 'リセットで場札が変わる');
      const rej = await A.waitFor(m => m.type === 'playRejected' && /場札が変わった/.test(m.reason), '確認中の提出が場変更で却下される', 30000);
      ok(!!rej, `辞書確認中に場札が変わった提出は理由つきで却下される: ${rej.reason}`);
      ok(!A.lastState.pending.some(p => p.word === 'こぬま'), '却下された言葉は確認待ちにも残らない');
      A.close(); B.close();
    }

    console.log('== 通話モード: 即出し ==');
    {
      const rig = { hands: [[char('り'), char('あ')], [char('う')]], field: char('こ'), deck: [char('え')] };
      const A = await makeRoom('A4', rig);
      const B = await joinRoom('B4', A.joined.code);
      A.send({ type: 'settings', mode: 'call', cfg: G.defaultSettings() });
      await A.waitState(s => s.mode === 'call', '通話モードに設定');
      A.send({ type: 'start' });
      const stA = await A.waitState(s => s.phase === 'playing', '対局開始');
      const riCard = stA.yourHand.find(c => c.char === 'り');
      A.send({ type: 'confirmPlay', cardId: riCard.id, fieldId: stA.field.id });
      const st = await A.waitState(s => s.field && s.field.char === 'り', '確定で即座に場に出る');
      ok(st.history[0] && st.history[0].word === null, '通話モードは言葉なし (履歴の word は null)');
      ok(st.yourHand.length === 1, '手札が1枚減る');
      A.close(); B.close();
    }

    console.log('== リセット ==');
    {
      const rig = { hands: [[char('あ'), char('い')], [char('う')]], field: char('こ'), deck: [char('え'), char('お'), char('か'), char('き')] };
      const A = await makeRoom('A5', rig);
      const B = await joinRoom('B5', A.joined.code);
      A.send({ type: 'start' });
      await A.waitState(s => s.phase === 'playing', '対局開始');
      A.send({ type: 'reset' });
      const st = await A.waitState(s => s.yourHand.length === 3, 'リセットで+1枚引き直し');
      ok(st.field.char === 'い', 'リセットで捨てた最後の1枚が新しい場札になる');
      A.close(); B.close();
    }

    console.log('== 再接続 ==');
    {
      const rig = { hands: [[char('あ')], [char('い'), char('う')]], field: char('こ'), deck: [char('え')] };
      const A = await makeRoom('A6', rig);
      const B = await joinRoom('B6', A.joined.code);
      A.send({ type: 'start' });
      const stB = await B.waitState(s => s.phase === 'playing', '対局開始');
      const beforeIds = stB.yourHand.map(c => c.id).sort();
      const { code, token } = B.joined;
      B.close();
      await sleep(300);
      const B2 = new Client('B6r');
      await B2.connect();
      B2.send({ type: 'reconnect', code, token });
      const stB2 = await B2.waitState(s => s.phase === 'playing' && s.yourHand.length === 2, '再接続で復帰');
      ok(JSON.stringify(stB2.yourHand.map(c => c.id).sort()) === JSON.stringify(beforeIds), '再接続で同じ手札に戻れる');
      A.close(); B2.close();
    }

    console.log('== 中断投票: 否決+クールダウン → 全員同意でロビー ==');
    {
      const rig = { hands: [[char('あ')], [char('い')]], field: char('こ'), deck: [char('え')] };
      const A = await makeRoom('A7', rig);
      const B = await joinRoom('B7', A.joined.code);
      A.send({ type: 'start' });
      await A.waitState(s => s.phase === 'playing', '対局開始');
      A.send({ type: 'proposeAbort' });
      await B.waitState(s => !!s.abortVote, '投票が始まる');
      B.send({ type: 'voteAbort', agree: false });
      await A.waitState(s => !s.abortVote && s.phase === 'playing', '拒否で否決・続行');
      ok(true, '1人の拒否で否決され試合が続く');
      A.send({ type: 'proposeAbort' });
      const cdErr = await A.waitFor(m => m.type === 'error' && /再提案できません/.test(m.message), 'クールダウン中は再提案できない');
      ok(!!cdErr, '否決直後はクールダウンで再提案できない');
      await sleep(700); // fast 部屋のクールダウンは 500ms
      A.send({ type: 'proposeAbort' });
      await B.waitState(s => !!s.abortVote, 'クールダウン後に再提案できる');
      B.send({ type: 'voteAbort', agree: true });
      await A.waitState(s => s.phase === 'lobby', '全員同意でロビーに戻る');
      ok(true, '全員同意で中断されロビーに戻る');
      A.close(); B.close();
    }

    console.log('== 解散 ==');
    {
      const A = await makeRoom('A8', null);
      const B = await joinRoom('B8', A.joined.code);
      B.send({ type: 'dissolve' });
      const e1 = await B.waitFor(m => m.type === 'error' && /ホストだけ/.test(m.message), '非ホストは解散できない');
      ok(!!e1, '非ホストの解散はエラー');
      A.send({ type: 'dissolve' });
      const dis = await B.waitFor(m => m.type === 'roomDissolved', '解散通知が届く');
      ok(!!dis, 'ホストの解散で全員に通知が届く');
      const C = new Client('C8');
      await C.connect();
      C.send({ type: 'join', code: A.joined.code, name: 'C8' });
      const e2 = await C.waitFor(m => m.type === 'error' && /部屋が見つかりません/.test(m.message), '旧コードでは入れない');
      ok(!!e2, '解散した部屋のコードでは再入室できない');
      A.close(); B.close(); C.close();
    }

    console.log('== CPUレベル: 個別設定・不正値・権限・Lv10とLv1の実間隔差 ==');
    {
      const rig = {
        hands: [
          [char('あ'), char('い')],
          [char('あ'), char('い')],
          [char('み'), char('さ'), char('あ'), char('い'), char('う')],
          [char('み'), char('さ'), char('あ'), char('い'), char('う')],
        ],
        field: char('こ'),
        deck: [char('え'), char('お'), char('か'), char('き'), char('く'), char('け'), char('た'), char('ち'), char('つ'), char('て')],
      };
      // fast ではない実時間の部屋で検証する
      const A = new Client('A10');
      await A.connect();
      A.send({ type: 'create', name: 'A10', rig });
      await A.waitFor(m => m.type === 'joined', 'create joined (実時間部屋)');
      const B = await joinRoom('B10', A.joined.code);
      A.send({ type: 'addCpu' });
      A.send({ type: 'addCpu' });
      const lob = await A.waitState(s => s.players.filter(p => p.isCpu).length === 2, 'CPU2席追加');
      const [cpuSlow, cpuFast] = lob.players.filter(p => p.isCpu);
      ok(cpuSlow.cpuLevel === 3 && cpuFast.cpuLevel === 3, 'CPU追加時のデフォルトはLv3');
      // 参加者はレベルを変更できない
      B.send({ type: 'setCpuLevel', playerId: cpuFast.id, level: 10 });
      const permErr = await B.waitFor(m => m.type === 'error' && /ホストだけ/.test(m.message), '参加者のレベル変更はエラー');
      ok(!!permErr, 'レベル変更はホストのみ (参加者は閲覧のみ)');
      // 不正値はLv3に丸める
      A.send({ type: 'setCpuLevel', playerId: cpuFast.id, level: 7 });
      await A.waitState(s => s.players.find(p => p.id === cpuFast.id).cpuLevel === 3, 'レベル7はLv3に丸まる');
      ok(true, '不正なレベル値 (7) はデフォルトLv3に丸められる');
      A.send({ type: 'setCpuLevel', playerId: cpuFast.id, level: 'abc' });
      await sleep(300);
      ok(A.lastState.players.find(p => p.id === cpuFast.id).cpuLevel === 3, '文字列のレベルもLv3に丸められる');
      // 個別設定: 片方をLv1、もう片方をLv10に
      A.send({ type: 'setCpuLevel', playerId: cpuSlow.id, level: 1 });
      A.send({ type: 'setCpuLevel', playerId: cpuFast.id, level: 10 });
      const set = await A.waitState(s => s.players.find(p => p.id === cpuSlow.id).cpuLevel === 1 && s.players.find(p => p.id === cpuFast.id).cpuLevel === 10, '個別レベルが反映される');
      ok(!!set, '複数CPUそれぞれに個別のレベルを設定できる');
      A.send({ type: 'start' });
      await A.waitState(s => s.phase === 'playing', '対局開始 (実時間)');
      // Lv10 (0.6〜0.9秒) は数秒以内に出すが、Lv1 (18〜24秒) はその間まだ出さない
      const t0 = Date.now();
      await A.waitState(s => s.history.some(h => h.playerId === cpuFast.id), 'Lv10のCPUが先に出す', 8000);
      const elapsed = Date.now() - t0;
      ok(elapsed < 8000, `Lv10のCPUが ${elapsed}ms で出した (間隔 約0.6〜0.9秒 + 処理時間)`);
      ok(!A.lastState.history.some(h => h.playerId === cpuSlow.id), '同じ時間内にLv1のCPUはまだ出していない (個別タイマーが別々に動いている)');
      A.close(); B.close();
    }

    console.log('== CPU込み完走 (人間はアイドル・レベル混在) ==');
    {
      const A = await makeRoom('A9', null);
      A.send({ type: 'addCpu' });
      A.send({ type: 'addCpu' });
      const lob9 = await A.waitState(s => s.players.length === 3, 'CPU2席追加');
      // レベル混在 (Lv1 + Lv10) でも fast モードでは全CPU即時で完走できる
      const cpus9 = lob9.players.filter(p => p.isCpu);
      A.send({ type: 'setCpuLevel', playerId: cpus9[0].id, level: 1 });
      A.send({ type: 'setCpuLevel', playerId: cpus9[1].id, level: 10 });
      await A.waitState(s => s.players.filter(p => p.isCpu).map(p => p.cpuLevel).join(',') === '1,10', '混在レベルが反映される');
      A.send({ type: 'start' });
      const end = await A.waitState(s => s.phase === 'gameEnd', 'CPUが決着をつける', 180000);
      ok(!!end.winnerId, 'CPU込みで最後まで進み勝者が決まる');
      const winner = end.players.find(p => p.id === end.winnerId);
      ok(winner && winner.handCount === 0, '勝者は手札0枚');
      A.close();
    }
  } finally {
    server.kill();
  }
  console.log(failures ? `\n${failures} 件の失敗` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
