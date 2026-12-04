'use strict';
/* ワードバスケット オンライン版サーバー (外部URL版)。
   ルールはスペース版ワードバスケットを正としてサーバー側に移植。
   手札はサーバー管理で本人のみに送信し、他人の手札は枚数だけ公開する。
   部屋/再接続/解散/中断投票の枠組みは犯人は踊る・パパヨー・ゼノの外部版と同仕様。 */
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const G = require('./lib/game');
const DICT = require('./lib/dict');

const PORT = process.env.PORT || 3000;
const RIG_OK = process.env.WB_TEST_RIG === '1'; // テスト時のみ固定配札を許可
const DICT_DELAY_MS = Number(process.env.WB_TEST_DICT_DELAY_MS || 0); // テスト時のみ辞書第2段を遅らせる
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  let code;
  do { code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''); } while (rooms.has(code));
  return code;
}
const uid = () => crypto.randomBytes(8).toString('hex');
const newToken = () => crypto.randomBytes(16).toString('hex');
const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;

/* 学習キャッシュ: Wiktionary で実在が確認できた言葉を覚え、次回から即OKにする (プロセス内のみ) */
const learnedCache = new Set();
/* 要約キャッシュ: 判定レポート用に取得した Wiktionary 要約を覚え、再検索しない (プロセス内のみ) */
const summaryCache = new Map();

const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeSeat(name, isCpu, cpuLevel) {
  return {
    id: uid(), name, isCpu: !!isCpu, token: isCpu ? null : newToken(),
    ws: null, connected: !!isCpu, isHost: false,
    hand: [], words: [],
    cpuLevel: isCpu ? G.sanitizeCpuLevel(cpuLevel) : null,
    cpuTimer: null,
  };
}
function addLog(room, text) {
  room.log.push({ seq: room.log.length + 1, text });
  if (room.log.length > 300) room.log = room.log.slice(-300);
}
function pushHistory(room, player, card, word, result, forced) {
  room.history.unshift({
    seq: ++room.historySeq, playerId: player.id, playerName: player.name,
    word: word || null, cardLabel: G.cardLabel(card), cardType: card.type,
    result, forced: !!forced,
  });
  if (room.history.length > 80) room.history = room.history.slice(0, 80);
}
function later(room, ms, fn) {
  const t = setTimeout(() => { room.timers.delete(t); if (!room.closed) fn(); }, ms);
  room.timers.add(t);
  return t;
}
function clearTimers(room) {
  for (const t of room.timers) clearTimeout(t);
  room.timers.clear();
  if (room.players) room.players.forEach(p => { p.cpuTimer = null; });
}

/* ---------- 辞書/検索判定 第2段: 日本語 Wiktionary (MediaWiki API) ----------
   ひらがな表記・カタカナ表記・漢字表記候補で照会し、どれか1つでもページがあれば 'found'。
   ネットワーク不可やタイムアウトは 'unknown' (グレーのまま全員確認へ)。 */
async function checkWordOnline(word) {
  if (DICT_DELAY_MS > 0) await sleep(DICT_DELAY_MS);
  const cands = [word, G.hiraToKata(word), ...((G.KANJI_CANDIDATES[word]) || [])];
  const titles = [...new Set(cands)].join('|');
  const url = 'https://ja.wiktionary.org/w/api.php?action=query&titles=' + encodeURIComponent(titles) + '&format=json';
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'WordBasketOnline/1.0 (family game word check)' } });
    clearTimeout(t);
    if (!res.ok) return 'unknown';
    const data = await res.json();
    const pages = data && data.query && data.query.pages ? Object.values(data.query.pages) : [];
    return pages.some(pg => !('missing' in pg)) ? 'found' : 'notfound';
  } catch { return 'unknown'; }
}

/* ---------- 判定レポート用の要約取得 (非同期・受理をブロックしない) ----------
   Wiktionary の extracts (導入文) を取りに行き、結果は summaryCache に保存して再検索しない。
   取れない場合は null を返し、呼び出し側で「取得できなかった」と正直に記録する。 */
async function fetchWordSummary(word) {
  if (summaryCache.has(word)) return summaryCache.get(word);
  const cands = [word, G.hiraToKata(word), ...((G.KANJI_CANDIDATES[word]) || [])];
  let result = { summary: null, sourceUrl: null, title: null };
  for (const title of [...new Set(cands)]) {
    try {
      const url = 'https://ja.wiktionary.org/w/api.php?action=query&prop=extracts&explaintext=1&exintro=1&titles=' + encodeURIComponent(title) + '&format=json';
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'WordBasketOnline/1.0 (family game word check)' } });
      clearTimeout(t);
      if (!res.ok) continue;
      const data = await res.json();
      const pages = data && data.query && data.query.pages ? Object.values(data.query.pages) : [];
      const pg = pages.find(p => !('missing' in p));
      if (pg) {
        result.sourceUrl = 'https://ja.wiktionary.org/wiki/' + encodeURIComponent(pg.title);
        result.title = pg.title;
        if (pg.extract) result.summary = String(pg.extract).replace(/\s+/g, ' ').trim().slice(0, 220) || null;
        break;
      }
    } catch { /* 次の候補へ。全部ダメなら取得失敗として扱う */ }
  }
  summaryCache.set(word, result);
  return result;
}

/* 判定レポートを1件作って全員へ配信する (state に載せて broadcast)。
   要約は非同期で後追い取得し、届いたら同じレポートを更新して再配信する。 */
function pushReport(room, player, word, stage, result, basis) {
  const rep = {
    id: uid(), seq: ++room.reportSeq, word,
    playerId: player.id, playerName: player.name,
    stage, result, basis,
    summary: null, sourceUrl: null, at: Date.now(),
  };
  room.reports.unshift(rep);
  if (room.reports.length > 60) room.reports = room.reports.slice(0, 60);
  fetchWordSummary(word).then(info => {
    if (info && info.summary) rep.summary = info.summary;
    else if (info && info.sourceUrl) rep.summary = 'Wiktionaryに項目は見つかりましたが、要約文は取得できませんでした。';
    else rep.summary = '検索結果を取得できませんでした（Wiktionaryで項目が見つからなかったか、通信できませんでした）。';
    rep.sourceUrl = info ? info.sourceUrl : null;
    if (!room.dissolved && !room.closed) broadcast(room);
  }).catch(() => {
    rep.summary = '検索結果を取得できませんでした。';
    if (!room.dissolved && !room.closed) broadcast(room);
  });
  return rep;
}

/* ---------- 公開状態 (手札は本人だけ) ---------- */
function publicState(room, viewer) {
  return {
    type: 'state', code: room.code, phase: room.phase,
    isHost: viewer ? !!viewer.isHost : false,
    youId: viewer ? viewer.id : null,
    mode: room.mode,
    cfg: room.cfg,
    players: room.players.map((p, idx) => ({
      id: p.id, name: p.name, isCpu: p.isCpu, isHost: p.isHost, connected: p.connected, colorIdx: idx,
      handCount: p.hand.length,
      words: p.words.slice(),
      cpuLevel: p.isCpu ? p.cpuLevel : null,
    })),
    reports: room.reports || [],
    field: room.field ? { id: room.field.id, type: room.field.type, char: room.field.char || null, row: room.field.row || null, num: room.field.num || null } : null,
    deckCount: room.deck ? room.deck.length : 0,
    discardCount: room.discard ? room.discard.length : 0,
    usedWords: room.usedWords.slice(-60),
    log: room.log, history: room.history,
    spotlight: room.spotlight,
    lastPlayerId: room.lastPlayerId || null,
    pending: room.pending.map(pd => ({
      id: pd.id, playerId: pd.playerId,
      playerName: (room.players.find(p => p.id === pd.playerId) || {}).name || '',
      word: pd.word, cardLabel: pd.cardLabel,
    })),
    winnerId: room.winner ? room.winner.id : null,
    winnerName: room.winner ? room.winner.name : null,
    endReason: room.endReason || null,
    yourHand: viewer ? viewer.hand.map(c => ({ id: c.id, type: c.type, char: c.char || null, row: c.row || null, num: c.num || null })) : [],
    notice: room.notice || null,
    abortVote: room.abortVote ? {
      proposerId: room.abortVote.proposerId,
      proposerName: (room.players.find(p => p.id === room.abortVote.proposerId) || {}).name || '',
      voterIds: room.abortVote.voterIds.slice(),
      agreedIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === true),
      pendingIds: room.abortVote.voterIds.filter(id => room.abortVote.votes[id] === undefined),
    } : null,
    abortCooldownSec: room.abortCooldownUntil ? Math.max(0, Math.ceil((room.abortCooldownUntil - Date.now()) / 1000)) : 0,
  };
}
function send(p, obj) { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(obj)); }
function broadcast(room) { if (room.dissolved) return; for (const p of room.players) if (!p.isCpu) send(p, publicState(room, p)); }
function rejectPlay(p, reason) { send(p, { type: 'playRejected', reason }); }

/* ---------- 部屋の解散 (ホスト専用・ロビーのみ) ---------- */
function dissolveRoom(room) {
  room.dissolved = true;
  clearTimers(room);
  for (const p of room.players) {
    if (!p.isCpu) send(p, { type: 'roomDissolved', message: 'ホストが部屋を解散しました。トップページに戻ります。' });
  }
  rooms.delete(room.code);
}

/* ---------- 試合の中断投票 (接続中の人間全員の同意) ---------- */
const ABORT_COOLDOWN_MS = 30000;
function resetGameState(room) {
  room.field = null; room.deck = []; room.discard = []; room.usedWords = [];
  room.spotlight = null; room.winner = null; room.endReason = null;
  room.history = []; room.historySeq = 0; room.pending = []; room.lastPlayerId = null;
  room.reports = []; room.reportSeq = 0;
  room.players.forEach(p => { p.hand = []; p.words = []; });
  room.cpuStuck = {};
}
function abortToLobby(room, message) {
  clearTimers(room);
  room.phase = 'lobby';
  resetGameState(room);
  room.abortVote = null;
  room.notice = message;
  room.log = [];
  addLog(room, message);
  broadcast(room);
}
function evaluateAbortVote(room) {
  const v = room.abortVote;
  if (!v) return;
  if (v.voterIds.length && v.voterIds.every(id => v.votes[id] === true)) {
    addLog(room, '全員の同意が揃ったので試合を中断します');
    abortToLobby(room, '🛑 試合は全員の同意で中断されました。進行中のゲームは破棄され、ロビーに戻りました。');
  }
}
function proposeAbort(room, player) {
  if (room.phase !== 'playing') throw new Error('今は中断を提案できません');
  if (player.isCpu) throw new Error('CPUは提案できません');
  if (room.abortVote) throw new Error('すでに中断の投票中です');
  const remain = room.abortCooldownUntil ? Math.ceil((room.abortCooldownUntil - Date.now()) / 1000) : 0;
  if (remain > 0) throw new Error(`否決直後のため、あと ${remain} 秒は再提案できません`);
  const voters = room.players.filter(p => !p.isCpu && p.connected);
  room.abortVote = { proposerId: player.id, voterIds: voters.map(p => p.id), votes: { [player.id]: true } };
  room.notice = null;
  addLog(room, `🗳 ${player.name} が試合の中断を提案した (接続中の人間全員の同意が必要)`);
  broadcast(room);
  evaluateAbortVote(room);
}
function voteAbort(room, player, agree) {
  const v = room.abortVote;
  if (!v) throw new Error('今は投票していません');
  if (!v.voterIds.includes(player.id)) throw new Error('あなたは投票対象ではありません');
  if (v.votes[player.id] !== undefined) throw new Error('すでに投票済みです');
  if (!agree) {
    room.abortVote = null;
    const cdMs = room.fast ? 500 : ABORT_COOLDOWN_MS;
    room.abortCooldownUntil = Date.now() + cdMs;
    addLog(room, `🗳 ${player.name} が拒否したので中断提案は否決されました。試合を続行します (${Math.round(cdMs / 1000)}秒間は再提案できません)`);
    broadcast(room);
    return;
  }
  v.votes[player.id] = true;
  addLog(room, `🗳 ${player.name} が中断に同意した`);
  broadcast(room);
  evaluateAbortVote(room);
}
function onPlayerDisconnected(room, player) {
  const v = room.abortVote;
  if (v) {
    if (v.proposerId === player.id) {
      room.abortVote = null;
      addLog(room, '🗳 中断の提案者が切断したので、提案は取り下げられました');
    } else if (v.voterIds.includes(player.id)) {
      v.voterIds = v.voterIds.filter(id => id !== player.id);
      delete v.votes[player.id];
      addLog(room, `🗳 ${player.name} が切断したので投票対象から外れました`);
      evaluateAbortVote(room);
    }
  }
  // 辞書外フォールバックの確認待ちは、切断した本人のものは取り下げる (他の人の確認待ちは残す)
  room.pending = room.pending.filter(pd => pd.playerId !== player.id);
}

/* ---------- ゲーム進行 ---------- */
let rigCardSeq = 1;
function rigCard(spec) {
  const c = { id: rigCardSeq++, type: spec.type };
  if (spec.type === 'char') c.char = spec.char;
  if (spec.type === 'row') { c.row = spec.row; c.chars = (G.ROWS.find(r => r.name === spec.row) || { chars: [] }).chars.slice(); }
  if (spec.type === 'num') c.num = Number(spec.num);
  return c;
}
function drawCards(room, count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    if (room.deck.length === 0) {
      if (room.discard.length === 0) break;
      room.deck = G.shuffle(room.discard);
      room.discard = [];
    }
    out.push(room.deck.pop());
  }
  return out;
}

function startGame(room, rig) {
  clearTimers(room);
  resetGameState(room);
  room.abortVote = null; room.abortCooldownUntil = 0; room.notice = null;
  room.log = [];
  if (rig && Array.isArray(rig.hands)) {
    room.players.forEach((p, i) => { p.hand = (rig.hands[i] || []).map(rigCard); });
    room.field = rig.field ? rigCard(rig.field) : rigCard({ type: 'char', char: 'あ' });
    room.deck = (rig.deck || []).map(rigCard);
    room.discard = [];
  } else {
    const deck = G.shuffle(G.buildDeck(room.cfg));
    room.field = deck.pop();
    for (let r = 0; r < room.cfg.handSize; r++) {
      room.players.forEach(p => { if (deck.length) p.hand.push(deck.pop()); });
    }
    room.deck = deck;
    room.discard = [];
  }
  room.phase = 'playing';
  addLog(room, `ゲーム開始! ${room.players.length}人で対戦。場札は「${G.cardLabel(room.field)}」。早い者勝ちだよ。`);
  broadcast(room);
  scheduleCpu(room);
}

function gameOver(room, winner, reason) {
  clearTimers(room);
  room.phase = 'gameEnd';
  room.winner = winner;
  room.endReason = reason;
  room.pending = [];
  addLog(room, reason);
  broadcast(room);
}

/* カードを場に出す共通処理。word=null は通話モード (言葉は声で言う)。 */
function doPlay(room, player, card, word, forced) {
  player.hand = player.hand.filter(c => c.id !== card.id);
  room.discard.push(room.field);
  room.field = card;
  if (word) room.usedWords.push(word);
  player.words.push(word || `(通話で「${G.cardLabel(card)}」の言葉)`);
  room.lastPlayerId = player.id;
  const result = word
    ? (forced ? `「${word}」を出した (全員確認で救済)` : `「${word}」を出した`)
    : `「${G.cardLabel(card)}」のカードを通話で言って出した`;
  pushHistory(room, player, card, word, result, forced);
  room.spotlight = {
    playerId: player.id, playerName: player.name, word: word || null,
    cardLabel: G.cardLabel(card), cardType: card.type, text: result, forced: !!forced,
  };
  addLog(room, `${player.name} さん: ${result}。新しい場札は「${G.cardLabel(card)}」。`);
  // 場が変わったので、古い場札を見ていた確認待ちは無効化する
  const stale = room.pending.filter(pd => pd.fieldId !== room.field.id);
  if (stale.length) {
    room.pending = room.pending.filter(pd => pd.fieldId === room.field.id);
    for (const pd of stale) addLog(room, `場札が変わったため、${(room.players.find(p => p.id === pd.playerId) || {}).name || ''} さんの「${pd.word}」の確認待ちは無効になった`);
  }
  if (player.hand.length === 0) {
    gameOver(room, player, `🏆 ${player.name} さんが手札を全部出し切って勝ち!`);
    return;
  }
  broadcast(room);
}

/* 提出の直列処理キュー (早い者勝ちの到着順処理と、辞書確認中の場変更却下のため) */
function enqueue(room, fn) {
  room.queue = room.queue.then(fn).catch(e => console.error('[queue]', e));
  return room.queue;
}

async function processSubmit(room, player, m) {
  if (room.phase !== 'playing') return rejectPlay(player, '今はゲーム中ではありません');
  if (room.mode !== 'typing') return rejectPlay(player, '通話モードでは言葉の入力はしません');
  if (!player.hand.length) return rejectPlay(player, '手札がありません');
  const cardId = Number(m.cardId);
  const card = player.hand.find(c => c.id === cardId);
  if (!card) return rejectPlay(player, 'そのカードは手札にありません');
  const fieldId = Number(m.fieldId);
  if (!room.field || room.field.id !== fieldId) return rejectPlay(player, '場札が変わったため無効です。新しい場札で考え直してね');
  const res = G.validateWord(m.word, card, { field: room.field, cfg: room.cfg, usedWords: room.usedWords, handSize: player.hand.length });
  if (!res.ok) return rejectPlay(player, res.reason);
  const word = res.word;
  // 第1段: 内蔵辞書 + 学習キャッシュで即判定
  if (DICT.has(word) || learnedCache.has(word)) {
    const fromLearned = !DICT.has(word) && learnedCache.has(word);
    pushReport(room, player, word, fromLearned ? 'learned' : 'dict', 'ok',
      fromLearned ? '以前にWiktionaryで実在が確認され、学習キャッシュに登録されている言葉です' : '内蔵辞書に登録されている言葉です');
    doPlay(room, player, card, word, false);
    return;
  }
  // 第2段: Wiktionary で存在確認 (この間に場札が変わったら無効)
  const verdict = await checkWordOnline(word);
  if (room.phase !== 'playing') return;
  const cardNow = player.hand.find(c => c.id === cardId);
  if (!cardNow) return rejectPlay(player, 'そのカードはもう手札にありません');
  if (!room.field || room.field.id !== fieldId) return rejectPlay(player, '辞書の確認中に場札が変わったため無効です。新しい場札で考え直してね');
  if (verdict === 'found') {
    learnedCache.add(word);
    addLog(room, `「${word}」は辞書検索で実在が確認できた (次回から即OK)`);
    pushReport(room, player, word, 'wiktionary', 'ok', '日本語Wiktionaryで項目が見つかり、実在が確認できました');
    doPlay(room, player, cardNow, word, false);
    return;
  }
  // 見つからない/ネットワーク不可: ハード却下にせず全員確認へ
  pushReport(room, player, word, 'fallback', 'pending',
    verdict === 'notfound'
      ? '内蔵辞書にもWiktionaryにも見つかりませんでした。全員確認に回します'
      : '内蔵辞書になく、Wiktionaryでも確認できませんでした（通信できない可能性もあります）。全員確認に回します');
  room.pending = room.pending.filter(pd => pd.playerId !== player.id);
  room.pending.push({ id: uid(), playerId: player.id, word, cardId, fieldId, cardLabel: G.cardLabel(cardNow) });
  addLog(room, `${player.name} さんの「${word}」は辞書で確認できなかった。本物の言葉なら、他の誰かが確認してね`);
  send(player, { type: 'dictPending', word, message: `「${word}」は内蔵辞書にも検索でも確認できなかったよ。本物の言葉なら、他のプレイヤーに確認してもらってね` });
  broadcast(room);
}

function confirmPending(room, player, m) {
  const pd = room.pending.find(x => x.id === m.submissionId);
  if (!pd) throw new Error('その確認待ちはもうありません');
  if (pd.playerId === player.id) throw new Error('自分の言葉は自分では確認できません');
  room.pending = room.pending.filter(x => x.id !== pd.id);
  const submitter = room.players.find(p => p.id === pd.playerId);
  if (!m.ok) {
    addLog(room, `${player.name} さんが「${pd.word}」を認めなかったので出せなかった`);
    if (submitter) {
      pushReport(room, submitter, pd.word, 'fallback', 'rejected', `${player.name} さんが本物の言葉と認めなかったため却下されました`);
      rejectPlay(submitter, `「${pd.word}」は ${player.name} さんに認められなかったよ`);
    }
    broadcast(room);
    return;
  }
  if (!submitter || room.phase !== 'playing') { broadcast(room); return; }
  const card = submitter.hand.find(c => c.id === Number(pd.cardId));
  if (!card) { if (submitter) rejectPlay(submitter, 'そのカードはもう手札にありません'); broadcast(room); return; }
  if (!room.field || room.field.id !== pd.fieldId) {
    rejectPlay(submitter, '場札が変わったため、その言葉は無効になったよ');
    addLog(room, `場札が変わったため「${pd.word}」は無効になった`);
    broadcast(room);
    return;
  }
  const res = G.validateWord(pd.word, card, { field: room.field, cfg: room.cfg, usedWords: room.usedWords, handSize: submitter.hand.length });
  if (!res.ok) { rejectPlay(submitter, res.reason); broadcast(room); return; }
  addLog(room, `${player.name} さんが「${pd.word}」を本物の言葉と確認した (救済)`);
  pushReport(room, submitter, pd.word, 'fallback', 'rescued', `${player.name} さんが本物の言葉と確認しました（全員確認による救済）`);
  doPlay(room, submitter, card, pd.word, true);
}

function confirmPlay(room, player, m) {
  // 通話モード: 選択→確定で即出し。言葉は通話で言うため、文字数などの判定は行わない
  if (room.phase !== 'playing') throw new Error('今はゲーム中ではありません');
  if (room.mode !== 'call') throw new Error('タイピングモードでは言葉を入力して出してください');
  if (!player.hand.length) throw new Error('手札がありません');
  const cardId = Number(m.cardId);
  const card = player.hand.find(c => c.id === cardId);
  if (!card) throw new Error('そのカードは手札にありません');
  if (!room.field || room.field.id !== Number(m.fieldId)) throw new Error('場札が変わったため無効です。新しい場札で考え直してね');
  doPlay(room, player, card, null, false);
}

function resetHand(room, player) {
  if (room.phase !== 'playing') throw new Error('今はゲーム中ではありません');
  if (!player.hand.length) throw new Error('手札がありません');
  const old = player.hand.slice();
  const drawCount = old.length + (room.cfg.resetPlus ? 1 : 0);
  player.hand = drawCards(room, drawCount);
  /* リセットした手札は場に重ねて捨て、最後の1枚が新しい場札になる (本家ルール)。
     スペース版は場札を変えなかったが、全員詰まって場が二度と変わらない不都合があるため変更。 */
  room.discard.push(room.field);
  for (let i = 0; i < old.length - 1; i++) room.discard.push(old[i]);
  room.field = old[old.length - 1];
  room.lastPlayerId = player.id;
  const result = `リセット: 手札${old.length}枚を捨てて ${player.hand.length} 枚引き直した。新しい場札は「${G.cardLabel(room.field)}」`;
  pushHistory(room, player, room.field, null, result, false);
  room.spotlight = { playerId: player.id, playerName: player.name, word: null, cardLabel: G.cardLabel(room.field), cardType: room.field.type, text: result, forced: false, reset: true };
  addLog(room, `${player.name} さん: ${result}`);
  const stale = room.pending.filter(pd => pd.fieldId !== room.field.id);
  if (stale.length) room.pending = room.pending.filter(pd => pd.fieldId === room.field.id);
  broadcast(room);
}

/* ---------- CPU (速度レベル制・CPUごとに個別タイマー) ----------
   旧方式は全体で1つの tick (2600〜4000ms) がランダムなCPUを1手動かす方式で、
   レベルが違うCPUを混ぜられなかった。改修後はCPUごとに自分のレベルの間隔で
   動く個別タイマー方式。Lv5=従来の速さ、デフォルトは Lv3、Lv10 はネタ枠。
   fast モード (テスト用) ではレベルによらず全CPU即時 (90ms) にする。 */
function scheduleCpu(room) {
  if (room.phase !== 'playing') return;
  for (const cpu of room.players.filter(p => p.isCpu)) scheduleCpuPlayer(room, cpu);
}
function scheduleCpuPlayer(room, cpu) {
  if (room.phase !== 'playing' || room.dissolved) return;
  if (cpu.cpuTimer) return; // 二重起動防止: 既に予約済みなら何もしない
  const delay = room.fast ? 90 : G.cpuIntervalMs(cpu.cpuLevel);
  cpu.cpuTimer = later(room, delay, () => { cpu.cpuTimer = null; cpuPlay(room, cpu); });
}
function cpuPlay(room, cpu) {
  if (room.phase !== 'playing' || room.dissolved) return;
  if (!cpu.hand.length) return;
  const play = G.cpuFindPlay(DICT.WORDS, cpu.hand, room.field, room.cfg, room.usedWords);
  if (play) {
    room.cpuStuck[cpu.id] = 0;
    if (room.mode === 'call') {
      // 通話モードのCPUは言葉を声に出せないので、ログにだけ括弧で残す
      const before = room.field;
      cpu.hand = cpu.hand.filter(c => c.id !== play.card.id);
      room.discard.push(before);
      room.field = play.card;
      room.usedWords.push(play.word);
      cpu.words.push(play.word);
      room.lastPlayerId = cpu.id;
      const result = `「${G.cardLabel(play.card)}」のカードを出した (言葉は「${play.word}」)`;
      pushHistory(room, cpu, play.card, play.word, result, false);
      room.spotlight = { playerId: cpu.id, playerName: cpu.name, word: play.word, cardLabel: G.cardLabel(play.card), cardType: play.card.type, text: result, forced: false };
      addLog(room, `${cpu.name}: ${result}。新しい場札は「${G.cardLabel(room.field)}」。`);
      if (cpu.hand.length === 0) { gameOver(room, cpu, `🏆 ${cpu.name} が手札を全部出し切って勝ち!`); return; }
      broadcast(room);
    } else {
      // CPUの言葉は内蔵辞書から選ばれているので、タイピングモードでは辞書ヒットとしてレポートする
      pushReport(room, cpu, play.word, 'dict', 'ok', 'CPUの言葉です。内蔵辞書から選ばれました');
      doPlay(room, cpu, play.card, play.word, false);
    }
  } else {
    room.cpuStuck[cpu.id] = (room.cpuStuck[cpu.id] || 0) + 1;
    if (room.cpuStuck[cpu.id] >= 2 && cpu.hand.length > 0) {
      room.cpuStuck[cpu.id] = 0;
      try { resetHand(room, cpu); } catch { /* 手札なし等は無視 */ }
    }
  }
  if (room.phase === 'playing') scheduleCpuPlayer(room, cpu);
}

/* ---------- WebSocket ---------- */
function getRoom(code) { const r = rooms.get((code || '').toUpperCase()); if (!r) throw new Error('部屋が見つかりません'); return r; }

wss.on('connection', (ws) => {
  let me = null, myRoom = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      if (myRoom && myRoom.dissolved && !['create', 'join', 'reconnect'].includes(m.type)) {
        me = null; myRoom = null;
        throw new Error('部屋は解散されました');
      }
      switch (m.type) {
        case 'create': {
          const room = {
            code: newCode(), players: [], phase: 'lobby', fast: !!m.fast,
            mode: 'typing', cfg: G.defaultSettings(),
            log: [], history: [], historySeq: 0,
            reports: [], reportSeq: 0,
            field: null, deck: [], discard: [], usedWords: [], pending: [],
            spotlight: null, winner: null, endReason: null, lastPlayerId: null,
            timers: new Set(), closed: false, dissolved: false,
            abortVote: null, abortCooldownUntil: 0, notice: null,
            queue: Promise.resolve(), cpuStuck: {},
            rig: RIG_OK && m.rig ? m.rig : null,
          };
          me = makeSeat(String(m.name || 'プレイヤー').slice(0, 16), false);
          me.isHost = true; me.ws = ws; me.connected = true;
          room.players.push(me); rooms.set(room.code, room); myRoom = room;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'join': {
          const room = getRoom(m.code);
          if (room.phase !== 'lobby') throw new Error('ゲームが始まっています');
          if (room.players.length >= MAX_PLAYERS) throw new Error(`満席です (${MAX_PLAYERS}人まで)`);
          me = makeSeat(String(m.name || 'プレイヤー').slice(0, 16), false);
          me.ws = ws; me.connected = true;
          room.players.push(me); myRoom = room;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'reconnect': {
          const room = getRoom(m.code);
          const p = room.players.find(x => x.token && x.token === m.token);
          if (!p) throw new Error('再接続できませんでした');
          me = p; myRoom = room; p.ws = ws; p.connected = true;
          send(me, { type: 'joined', code: room.code, token: me.token, playerId: me.id });
          broadcast(room); break;
        }
        case 'addCpu': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'lobby') throw new Error('ホストだけがロビーで追加できます');
          if (myRoom.players.length >= MAX_PLAYERS) throw new Error(`満席です (${MAX_PLAYERS}人まで)`);
          // レベル指定があれば丸めて使う。無指定はデフォルト Lv3 (従来の速さ=Lv5 では速すぎるため)
          const cpu = makeSeat(`CPU${myRoom.players.filter(p => p.isCpu).length + 1}`, true, m.level);
          myRoom.players.push(cpu); broadcast(myRoom); break;
        }
        case 'setCpuLevel': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'lobby') throw new Error('ホストだけがロビーで変更できます');
          const target = myRoom.players.find(p => p.id === m.playerId);
          if (!target || !target.isCpu) throw new Error('CPUが見つかりません');
          target.cpuLevel = G.sanitizeCpuLevel(m.level); // 6〜9や文字列などの不正値はデフォルト Lv3 に丸める
          broadcast(myRoom); break;
        }
        case 'removeCpu': {
          if (!me || !myRoom || !me.isHost || myRoom.phase !== 'lobby') throw new Error('ホストだけがロビーで削除できます');
          myRoom.players = myRoom.players.filter(p => p.id !== m.playerId || !p.isCpu);
          broadcast(myRoom); break;
        }
        case 'rename': {
          if (!me || !myRoom || myRoom.phase !== 'lobby') throw new Error('名前を変えられるのはロビーだけです');
          me.name = String(m.name || me.name).slice(0, 16);
          broadcast(myRoom); break;
        }
        case 'settings': {
          if (!me || !myRoom || !me.isHost) throw new Error('設定を変えられるのはホストだけです');
          if (myRoom.phase !== 'lobby') throw new Error('設定を変えられるのはロビーだけです');
          myRoom.mode = m.mode === 'call' ? 'call' : 'typing';
          myRoom.cfg = G.sanitizeSettings(m.cfg);
          broadcast(myRoom); break;
        }
        case 'start': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが開始できます');
          if (myRoom.phase !== 'lobby' && myRoom.phase !== 'gameEnd') throw new Error('今は開始できません');
          if (myRoom.players.length < MIN_PLAYERS) throw new Error(`${MIN_PLAYERS}人以上必要です (CPUを追加してください)`);
          const counts = G.deckCounts(myRoom.cfg);
          const need = myRoom.players.length * myRoom.cfg.handSize + 1;
          if (counts.total < need) throw new Error(`カードが足りません (${myRoom.players.length}人に${myRoom.cfg.handSize}枚ずつ+場札1枚で${need}枚必要、いま${counts.total}枚)`);
          const badNums = Object.keys(myRoom.cfg.numWilds).filter(k => myRoom.cfg.numWilds[k] && Number(k) < myRoom.cfg.minLen);
          if (badNums.length) throw new Error(`数字ワイルド「${badNums.join('」「')}」は最低${myRoom.cfg.minLen}文字のルールだと出せません`);
          startGame(myRoom, myRoom.rig); break;
        }
        case 'submitWord': {
          if (!me || !myRoom) throw new Error('部屋に入っていません');
          const room = myRoom, player = me;
          enqueue(room, () => processSubmit(room, player, m));
          break;
        }
        case 'confirmPending': if (!me || !myRoom) throw new Error('部屋に入っていません'); confirmPending(myRoom, me, m); break;
        case 'confirmPlay': if (!me || !myRoom) throw new Error('部屋に入っていません'); confirmPlay(myRoom, me, m); break;
        case 'reset': if (!me || !myRoom) throw new Error('部屋に入っていません'); resetHand(myRoom, me); break;
        case 'proposeAbort': if (!me || !myRoom) throw new Error('部屋に入っていません'); proposeAbort(myRoom, me); break;
        case 'voteAbort': if (!me || !myRoom) throw new Error('部屋に入っていません'); voteAbort(myRoom, me, !!m.agree); break;
        case 'dissolve': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが部屋を解散できます');
          if (myRoom.phase !== 'lobby') throw new Error('解散できるのはロビーだけです (ゲーム中は中断投票を使ってください)');
          dissolveRoom(myRoom);
          me = null; myRoom = null;
          break;
        }
        case 'backToLobby': {
          if (!me || !myRoom || !me.isHost) throw new Error('ホストだけが戻せます');
          clearTimers(myRoom);
          myRoom.phase = 'lobby';
          resetGameState(myRoom);
          myRoom.abortVote = null; myRoom.notice = null;
          myRoom.log = [];
          broadcast(myRoom); break;
        }
      }
    } catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message, reqType: (m && m.type) || null })); }
  });
  ws.on('close', () => {
    if (me) { me.connected = false; me.ws = null; if (myRoom && !myRoom.dissolved) { onPlayerDisconnected(myRoom, me); if (!myRoom.dissolved) broadcast(myRoom); } }
  });
});

server.listen(PORT, () => console.log(`WordBasket online server listening on ${PORT}`));
