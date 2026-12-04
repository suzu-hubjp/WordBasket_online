'use strict';
/* ワードバスケット オンライン版クライアント。
   UIモード (PC/スマホ) は端末ローカルのみ。切り替えは body クラスの付け替えと
   テーブルスロット位置の再計算だけで、DOM再構築やセッションには触らない。 */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const AVATAR_COLORS = ['#e4572e', '#2f6fb2', '#1e8a4c', '#b97a00', '#7a4fa3', '#c62f3b', '#0e7d86', '#5b6abf'];
const ROWS = [
  { name: 'あ行', chars: ['あ', 'い', 'う', 'え', 'お'] }, { name: 'か行', chars: ['か', 'き', 'く', 'け', 'こ'] },
  { name: 'さ行', chars: ['さ', 'し', 'す', 'せ', 'そ'] }, { name: 'た行', chars: ['た', 'ち', 'つ', 'て', 'と'] },
  { name: 'な行', chars: ['な', 'に', 'ぬ', 'ね', 'の'] }, { name: 'は行', chars: ['は', 'ひ', 'ふ', 'へ', 'ほ'] },
  { name: 'ま行', chars: ['ま', 'み', 'む', 'め', 'も'] }, { name: 'や行', chars: ['や', 'ゆ', 'よ'] },
  { name: 'ら行', chars: ['ら', 'り', 'る', 'れ', 'ろ'] }, { name: 'わ行', chars: ['わ', 'を'] },
];

/* ルール文面はモーダルと下部表示で同一ソース (この配列) から描く */
const RULES = [
  '順番はありません。場札（バスケット）の文字で始まり、自分の手札の文字で終わる言葉を思いついた人から出せる「早い者勝ちしりとり」です。手札を全部なくした人の勝ちです（リーチ宣言はなし）。',
  '言葉は原則「最低文字数」以上。最後の1枚を出すときだけ、最後用の最低文字数以上が必要です（ロビーの設定で変更できます）。',
  '濁点・半濁点はつけてもつけなくてもOK（設定で「区別する」に変更可）。最後が「ー」の言葉は直前の文字の母音のあ行で終わった扱い、「ゃゅょ」で終わる言葉は「やゆよ」で終わった扱いです。',
  '「ん」で終わる言葉は出せません（設定で変更可）。同じ言葉は2回使えません（設定で変更可）。',
  '行ワイルド（あ行・か行…）はその行のどの文字で終わってもOK。数字ワイルドは言葉の文字数がその数字と合えばOK。ワイルドが場札のとき: 行ワイルドならその行の文字から始まる言葉、数字ワイルドなら何から始めてもOKです。',
  '詰まったら「リセット」: 手札を全部場に重ねて捨て（最後の1枚が新しい場札になります）、同じ枚数（設定により+1枚）を引き直せます。',
  'タイピングモードでは、言葉が実在するかをサーバーが判定します（内蔵辞書→辞書検索の順）。確認できない言葉は、他のプレイヤーが「本物の言葉だ」と確認すれば出せます（救済）。辞書の確認中に場札が変わった提出は無効になります。',
  '通話モードでは言葉は声で言い、画面ではカードを選んで確定するだけです。文字数や「ん」終わりなどの判定はシステムではできないので、通話のみんなで確認してください。',
  '手札はサーバー管理で、本人の画面にしか表示されません。他の人には残り枚数だけが見えます。',
  'CPUの速さはロビーでCPUごとに Lv1〜5 と Lv10 から選べます（追加時はLv3）。Lv5が従来の速さで、Lv10は「勝てるわけ無い」ネタ枠です。レベルが違うCPU同士でも、それぞれ自分のペースで出します。',
  'タイピングモードで判定された言葉は「判定レポート」ボタンからいつでも確認できます（判定の段階・根拠・検索結果の要約・出典）。レポートを開いてもプレイ履歴は見えたままです。要約はサーバーが後から取得して追加するので、取得できない環境ではその旨が記録されます。',
];;

/* CPU速度レベルの表示用定義 (サーバー lib/game.js の CPU_LEVELS と一致させる) */
const CPU_LEVEL_UI = [
  { lv: 1, label: '約18〜24秒' },
  { lv: 2, label: '約12〜16秒' },
  { lv: 3, label: '約8〜11秒' },
  { lv: 4, label: '約5〜7秒' },
  { lv: 5, label: '約2.6〜4秒・従来の速さ' },
  { lv: 10, label: '約0.6〜0.9秒・勝てるわけ無いネタ枠' },
];
function cpuLevelText(lv) {
  const hit = CPU_LEVEL_UI.find(x => x.lv === Number(lv));
  return hit ? `Lv${hit.lv}（${hit.label}）` : 'Lv3（約8〜11秒）';
}
function renderRules() {
  const html = '<ul>' + RULES.map(r => `<li>${esc(r)}</li>`).join('') + '</ul>';
  $('rulesModalBody').innerHTML = html;
  $('gameRules').innerHTML = html;
}
renderRules();

/* ---------- テーブル幾何 (数値検証用に公開) ---------- */
const SLOT_W = 104, SLOT_H = 76, CENTER_W = 170, CENTER_H = 120;
function computeSlots(n, w, h, selfIdx) {
  const cx = w / 2, cy = h / 2;
  const rx = Math.max(0, w / 2 - SLOT_W / 2 - 8);
  const ry = Math.max(0, h / 2 - SLOT_H / 2 - 8);
  const out = [];
  for (let i = 0; i < n; i++) {
    const ang = (90 + (i - selfIdx) * (360 / n)) * Math.PI / 180;
    out.push({ x: cx + rx * Math.cos(ang), y: cy + ry * Math.sin(ang) });
  }
  return out;
}
window.__WB = {
  computeSlots, SLOT_W, SLOT_H, CENTER_W, CENTER_H, getSelected: () => selectedCardId,
  getReports: () => (state ? (state.reports || []) : []),
  isReportOpen: () => reportOpen,
  CPU_LEVEL_UI,
};

/* ---------- 状態 ---------- */
let ws = null;
let session = null; // {code, token}
let state = null;
let myId = null;
let selectedCardId = null;
let autoReconnecting = false;
let prevFieldId = null;
let prevPhase = null;
let reportOpen = false;
let lastReportSeqSeen = 0;
let gameErrorAt = 0;
let dissolveArmed = false;

function showScreen(name) {
  for (const s of ['home', 'lobby', 'game']) $('screen-' + s).classList.toggle('hidden', s !== name);
}
function setGameError(text) {
  gameErrorAt = Date.now();
  $('gameError').textContent = text || '';
}

/* ---------- WebSocket ---------- */
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'joined') {
      session = { code: m.code, token: m.token };
      myId = m.playerId;
      localStorage.setItem('wordbasket-session', JSON.stringify(session));
      autoReconnecting = false;
    } else if (m.type === 'state') {
      state = m;
      if (!myId) myId = m.youId;
      $('homeError').textContent = '';
      if ($('gameError').textContent && Date.now() - gameErrorAt > 2500) $('gameError').textContent = '';
      render();
    } else if (m.type === 'error') {
      if (m.reqType === 'reconnect' && autoReconnecting) {
        // 古いセッションの自動再接続失敗はサイレントに掃除する (赤字は出さない)
        session = null; autoReconnecting = false;
        localStorage.removeItem('wordbasket-session');
        return;
      }
      autoReconnecting = false;
      if (state && (state.phase === 'playing' || state.phase === 'gameEnd')) setGameError(m.message);
      else if (state && state.phase === 'lobby') $('lobbyError').textContent = m.message;
      else $('homeError').textContent = m.message;
    } else if (m.type === 'playRejected') {
      setGameError(m.reason);
    } else if (m.type === 'dictPending') {
      $('dictNote').textContent = m.message;
    } else if (m.type === 'roomDissolved') {
      session = null;
      localStorage.removeItem('wordbasket-session');
      state = null;
      showScreen('home');
      $('homeNotice').textContent = m.message;
    }
  };
  ws.onclose = () => { setTimeout(() => { if (session) { autoReconnecting = true; connect(); } }, 1500); };
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

/* ---------- ホーム ---------- */
$('btnCreate').addEventListener('click', () => {
  $('homeError').textContent = '';
  send({ type: 'create', name: $('inpName').value.trim() || 'プレイヤー' });
});
$('btnJoin').addEventListener('click', () => {
  $('homeError').textContent = '';
  const code = $('inpCode').value.trim().toUpperCase();
  if (code.length !== 4) { $('homeError').textContent = 'ルームコードは4文字だよ'; return; }
  send({ type: 'join', code, name: $('inpName').value.trim() || 'プレイヤー' });
});

/* ---------- ロビー設定 (ホストのみ変更可) ---------- */
function defaultCfg() {
  const s = { charRows: {}, rowWilds: {}, numWilds: {}, minLen: 3, finalLen: 4, handSize: 5, banN: true, noRepeat: true, strictDakuten: false, resetPlus: true };
  ROWS.forEach(r => { s.charRows[r.name] = true; if (r.name !== 'わ行') s.rowWilds[r.name] = true; });
  [2, 3, 4, 5, 6, 7, 8, 9].forEach(n => { s.numWilds[n] = (n >= 3 && n <= 8); });
  return s;
}
let localMode = 'typing';
let localCfg = defaultCfg();
let settingsTimer = null;
function pushSettings() {
  if (!state || !state.isHost) return;
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => send({ type: 'settings', mode: localMode, cfg: localCfg }), 120);
}
function deckCounts(cfg) {
  let chars = 0, rows = 0, nums = 0;
  ROWS.forEach(r => {
    if (cfg.charRows[r.name]) chars += (r.name === 'わ行' ? 2 : r.chars.length);
    if (r.name !== 'わ行' && cfg.rowWilds[r.name]) rows++;
  });
  Object.keys(cfg.numWilds).forEach(k => { if (cfg.numWilds[k]) nums++; });
  return { chars, rows, nums, total: chars + rows + nums };
}
function buildChips(el, labels, isOn, onClick) {
  el.innerHTML = '';
  labels.forEach(lab => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip-btn' + (isOn(lab) ? ' on' : '');
    b.textContent = lab;
    b.addEventListener('click', () => { if (state && !state.isHost) return; onClick(lab); paintSettings(); pushSettings(); });
    el.appendChild(b);
  });
}
function buildStepper(el, getVal, setVal, min, max, suffix) {
  el.innerHTML = '';
  const minus = document.createElement('button'); minus.type = 'button'; minus.textContent = '−';
  const val = document.createElement('span'); val.className = 'val'; val.textContent = getVal() + suffix;
  const plus = document.createElement('button'); plus.type = 'button'; plus.textContent = '＋';
  minus.addEventListener('click', () => { if (state && !state.isHost) return; setVal(Math.max(min, getVal() - 1)); paintSettings(); pushSettings(); });
  plus.addEventListener('click', () => { if (state && !state.isHost) return; setVal(Math.min(max, getVal() + 1)); paintSettings(); pushSettings(); });
  el.appendChild(minus); el.appendChild(val); el.appendChild(plus);
}
function wireToggle(id, get, set, onText, offText) {
  const b = $(id);
  b.classList.toggle('on', get());
  b.textContent = get() ? onText : offText;
  b.onclick = () => { if (state && !state.isHost) return; set(!get()); paintSettings(); pushSettings(); };
}
function paintSettings() {
  const isHost = !state || state.isHost;
  buildChips($('charRowChips'), ROWS.map(r => r.name), lab => localCfg.charRows[lab], lab => { localCfg.charRows[lab] = !localCfg.charRows[lab]; });
  buildChips($('rowWildChips'), ROWS.filter(r => r.name !== 'わ行').map(r => r.name), lab => localCfg.rowWilds[lab], lab => { localCfg.rowWilds[lab] = !localCfg.rowWilds[lab]; });
  buildChips($('numWildChips'), [2, 3, 4, 5, 6, 7, 8, 9].map(String), lab => localCfg.numWilds[lab], lab => { localCfg.numWilds[lab] = !localCfg.numWilds[lab]; });
  buildStepper($('minLenStepper'), () => localCfg.minLen, v => { localCfg.minLen = v; }, 2, 6, '文字');
  buildStepper($('finalLenStepper'), () => localCfg.finalLen, v => { localCfg.finalLen = v; }, 2, 8, '文字');
  buildStepper($('handSizeStepper'), () => localCfg.handSize, v => { localCfg.handSize = v; }, 1, 10, '枚');
  wireToggle('banNToggle', () => localCfg.banN, v => { localCfg.banN = v; }, '禁止', 'OK');
  wireToggle('repeatToggle', () => localCfg.noRepeat, v => { localCfg.noRepeat = v; }, '禁止', 'OK');
  wireToggle('dakutenToggle', () => localCfg.strictDakuten, v => { localCfg.strictDakuten = v; }, '区別する', '区別しない');
  wireToggle('resetToggle', () => localCfg.resetPlus, v => { localCfg.resetPlus = v; }, '手札＋1枚', '同じ枚数');
  $('modeTypingBtn').classList.toggle('on', localMode === 'typing');
  $('modeCallBtn').classList.toggle('on', localMode === 'call');
  const c = deckCounts(localCfg);
  const playerCount = state ? state.players.length : 1;
  const effFinal = Math.max(localCfg.minLen, localCfg.finalLen);
  $('setSummary').textContent = `いまの設定: カード合計 ${c.total}枚 (文字${c.chars}・行ワイルド${c.rows}・数字ワイルド${c.nums}) ／ モード: ${localMode === 'typing' ? 'タイピング' : '通話'} ／ 言葉は${localCfg.minLen}文字以上 (最後の1枚は${effFinal}文字以上) ／ 手札${localCfg.handSize}枚スタート`;
  const need = playerCount * localCfg.handSize + 1;
  const warns = [];
  if (c.total < need) warns.push(`カードが足りません。${playerCount}人に${localCfg.handSize}枚ずつ+場札1枚で${need}枚必要です (いま${c.total}枚)。`);
  const badNums = Object.keys(localCfg.numWilds).filter(k => localCfg.numWilds[k] && Number(k) < localCfg.minLen);
  if (badNums.length) warns.push(`数字ワイルド「${badNums.join('」「')}」は、最低${localCfg.minLen}文字のルールだと出せません。`);
  $('setWarn').textContent = warns.join(' ');
  $('settingsArea').style.opacity = isHost ? '1' : '.75';
}
$('modeTypingBtn').addEventListener('click', () => { if (state && !state.isHost) return; localMode = 'typing'; paintSettings(); pushSettings(); });
$('modeCallBtn').addEventListener('click', () => { if (state && !state.isHost) return; localMode = 'call'; paintSettings(); pushSettings(); });
$('btnAddCpu').addEventListener('click', () => send({ type: 'addCpu' }));
$('btnStart').addEventListener('click', () => { $('lobbyError').textContent = ''; send({ type: 'start' }); });
$('btnDissolve').addEventListener('click', () => {
  if (!dissolveArmed) {
    dissolveArmed = true;
    $('btnDissolve').textContent = '本当に解散する？ (もう一度押す)';
    setTimeout(() => { dissolveArmed = false; $('btnDissolve').textContent = '部屋を解散'; }, 3000);
    return;
  }
  dissolveArmed = false;
  send({ type: 'dissolve' });
});

/* ---------- ゲーム操作 ---------- */
$('btnSubmit').addEventListener('click', () => {
  if (selectedCardId == null || !state || !state.field) { setGameError('先に手札から出すカードを選んでね'); return; }
  send({ type: 'submitWord', cardId: selectedCardId, word: $('wordInput').value, fieldId: state.field.id });
});
$('wordInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnSubmit').click(); });
$('btnConfirmPlay').addEventListener('click', () => {
  if (selectedCardId == null || !state || !state.field) { setGameError('先に手札から出すカードを選んでね'); return; }
  send({ type: 'confirmPlay', cardId: selectedCardId, fieldId: state.field.id });
});
$('btnReset').addEventListener('click', () => send({ type: 'reset' }));
$('btnProposeAbort').addEventListener('click', () => send({ type: 'proposeAbort' }));
$('btnRematch').addEventListener('click', () => send({ type: 'start' }));
$('btnBackLobby').addEventListener('click', () => send({ type: 'backToLobby' }));
/* ---------- 判定レポートパネル (履歴とは独立・開いても履歴は見えたまま) ---------- */
const REPORT_STAGE = { dict: '内蔵辞書', learned: '学習キャッシュ', wiktionary: 'Wiktionary検索', fallback: '全員確認' };
const REPORT_RESULT = { ok: 'OK（受理）', pending: '確認待ち', rescued: '救済で受理', rejected: '却下' };
function renderReports() {
  if (!state) return;
  const reps = state.reports || [];
  const badge = $('reportBadge');
  const newest = reps.length ? reps[0].seq : 0;
  if (reportOpen) {
    lastReportSeqSeen = Math.max(lastReportSeqSeen, newest);
    badge.classList.add('hidden'); badge.classList.remove('blink');
  } else {
    const unseen = reps.filter(r => r.seq > lastReportSeqSeen).length;
    if (unseen > 0) { badge.textContent = String(unseen); badge.classList.remove('hidden'); badge.classList.add('blink'); }
    else { badge.classList.add('hidden'); badge.classList.remove('blink'); }
  }
  const box = $('reportList');
  box.innerHTML = '';
  if (state.mode !== 'typing') {
    box.innerHTML = '<p class="sub-note">通話モードでは言葉の判定を行わないため、判定レポートはありません。</p>';
    return;
  }
  if (!reps.length) {
    box.innerHTML = '<p class="sub-note">まだ判定レポートはありません。タイピングモードで言葉が出されると、ここに根拠が貯まります。</p>';
    return;
  }
  reps.forEach(r => {
    const d = document.createElement('div');
    d.className = 'report-item';
    const head = document.createElement('div');
    head.className = 'report-head';
    head.innerHTML = `<span class="report-word">${esc(r.word)}</span><span class="report-player">${esc(r.playerName)} さん</span>`;
    const meta = document.createElement('div');
    meta.className = 'report-meta';
    meta.textContent = `判定: ${REPORT_RESULT[r.result] || r.result} ／ 段階: ${REPORT_STAGE[r.stage] || r.stage}`;
    const basis = document.createElement('div');
    basis.className = 'report-basis';
    basis.textContent = r.basis || '';
    const sum = document.createElement('div');
    sum.className = 'report-summary';
    sum.textContent = '要約: ' + (r.summary == null ? '取得中…' : r.summary);
    d.appendChild(head); d.appendChild(meta); d.appendChild(basis); d.appendChild(sum);
    if (r.sourceUrl) {
      const a = document.createElement('a');
      a.href = r.sourceUrl; a.target = '_blank'; a.rel = 'noopener';
      a.className = 'report-source'; a.textContent = '出典: Wiktionary';
      d.appendChild(a);
    }
    box.appendChild(d);
  });
}
$('btnReportToggle').addEventListener('click', () => {
  reportOpen = !reportOpen;
  $('reportPanel').classList.toggle('hidden', !reportOpen);
  document.querySelector('.game-layout').classList.toggle('reports-open', reportOpen);
  $('btnReportToggle').firstChild.textContent = reportOpen ? '判定レポートを閉じる ' : '判定レポート ';
  if (state) renderReports();
  requestAnimationFrame(layoutSlots);
});

$('btnHandToggle').addEventListener('click', () => {
  const bar = $('handBar');
  bar.classList.toggle('collapsed');
  $('btnHandToggle').textContent = bar.classList.contains('collapsed') ? 'ひらく' : 'たたむ';
});

/* ルールモーダル */
function openRules() { $('rulesModal').classList.remove('hidden'); }
function closeRules() { $('rulesModal').classList.add('hidden'); }
$('btnRules').addEventListener('click', openRules);
$('btnRulesClose').addEventListener('click', closeRules);
$('rulesModal').addEventListener('click', e => { if (e.target === $('rulesModal')) closeRules(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeRules(); });

/* ---------- PC/スマホ表示トグル (端末ローカルのみ) ---------- */
function applyUiMode(mode, save) {
  document.body.classList.toggle('ui-mobile', mode === 'mobile');
  document.body.classList.toggle('ui-pc', mode !== 'mobile');
  $('uiToggle').textContent = mode === 'mobile' ? '🖥 PC表示' : '📱 スマホ表示';
  if (save) localStorage.setItem('wordbasket-ui-mode', mode);
  requestAnimationFrame(layoutSlots); // スロット位置の再計算のみ (DOM再構築・セッションには触らない)
}
$('uiToggle').addEventListener('click', () => {
  const next = document.body.classList.contains('ui-mobile') ? 'pc' : 'mobile';
  applyUiMode(next, true);
});
applyUiMode(localStorage.getItem('wordbasket-ui-mode') || (window.innerWidth < 760 ? 'mobile' : 'pc'), false);
window.addEventListener('resize', layoutSlots);

/* ---------- カード表示 ---------- */
function cardLabel(card) {
  if (!card) return '';
  if (card.type === 'char') return card.char;
  if (card.type === 'row') return card.row;
  return String(card.num);
}
function cardSub(card) {
  if (card.type === 'char') return 'もじ';
  if (card.type === 'row') return '行ワイルド';
  return '数字ワイルド';
}
function cardClass(card) { return card.type === 'row' ? ' wild-row' : card.type === 'num' ? ' wild-num' : ''; }
function makeCardEl(card, big) {
  const d = document.createElement('div');
  d.className = 'pcard' + cardClass(card) + (big ? ' field-big' : '');
  const b = document.createElement('div'); b.className = 'big'; b.textContent = cardLabel(card);
  const s = document.createElement('div'); s.className = 'sub'; s.textContent = cardSub(card);
  d.appendChild(b); d.appendChild(s);
  return d;
}

/* フライ演出 (手札/スロット → バスケット)。座標が取れない環境では何もしない */
function flyToBasket(fromEl, label) {
  try {
    const basket = $('basket');
    if (!fromEl || !basket) return;
    const r1 = fromEl.getBoundingClientRect(), r2 = basket.getBoundingClientRect();
    if (!r1.width || !r2.width) return;
    const g = document.createElement('div');
    g.className = 'fly-ghost';
    g.textContent = label;
    g.style.left = r1.left + 'px'; g.style.top = r1.top + 'px';
    g.style.width = Math.max(44, r1.width) + 'px'; g.style.height = Math.max(56, r1.height) + 'px';
    document.body.appendChild(g);
    requestAnimationFrame(() => {
      g.style.left = (r2.left + r2.width / 2 - 30) + 'px';
      g.style.top = (r2.top + 10) + 'px';
      g.style.width = '60px'; g.style.height = '76px';
    });
    setTimeout(() => g.remove(), 650);
  } catch { /* 演出失敗は無視 */ }
}

let fieldFlipTimer = null;
function renderField(animate) {
  const box = $('basketCard');
  box.innerHTML = '';
  if (!state.field) return;
  const el = makeCardEl(state.field, true);
  box.appendChild(el);
  if (animate) {
    // 復帰タイマーを先に予約してからアニメーションを付ける (表示切替中もカードが隠れたままにならない)
    clearTimeout(fieldFlipTimer);
    fieldFlipTimer = setTimeout(() => el.classList.remove('flipping'), 700);
    el.classList.add('flipping');
  }
  $('deckCount').textContent = state.deckCount;
}

/* スロット配置: テーブルサイズから計算し、再配置は位置の付け替えのみ */
function layoutSlots() {
  if (!state || state.phase === 'lobby') return;
  const table = $('table');
  const w = table.clientWidth, h = table.clientHeight;
  if (!w || !h) return;
  const selfIdx = Math.max(0, state.players.findIndex(p => p.id === state.youId));
  const pos = computeSlots(state.players.length, w, h, selfIdx);
  state.players.forEach((p, i) => {
    const el = table.querySelector(`.slot[data-pid="${p.id}"]`);
    if (el) { el.style.left = pos[i].x + 'px'; el.style.top = pos[i].y + 'px'; }
  });
}
function renderSlots() {
  const table = $('table');
  table.querySelectorAll('.slot').forEach(el => el.remove());
  const lastCard = {};
  for (const h of state.history) if (!lastCard[h.playerId]) lastCard[h.playerId] = h.cardLabel;
  state.players.forEach(p => {
    const el = document.createElement('div');
    el.className = 'slot' + (p.id === state.youId ? ' me' : '') + (p.id === state.lastPlayerId ? ' last-played' : '');
    el.dataset.pid = p.id;
    el.innerHTML = `<div class="slot-name" style="color:${AVATAR_COLORS[p.colorIdx]}">${esc(p.name)}${p.isCpu ? ' (CPU)' : ''}</div>`
      + `<div class="slot-card">${esc(lastCard[p.id] || '—')}</div>`
      + `<div>残り ${p.handCount} 枚</div>`;
    table.appendChild(el);
  });
  layoutSlots();
}

/* ---------- 描画 ---------- */
function render() {
  if (!state) { showScreen('home'); return; }
  if (state.phase === 'lobby') { renderLobby(); showScreen('lobby'); prevPhase = 'lobby'; return; }
  renderGame();
  showScreen('game');
}
function renderLobby() {
  $('lobbyCode').textContent = state.code;
  if (state.notice) $('lobbyNotice').textContent = state.notice;
  $('lobbyCount').textContent = state.players.length;
  const ul = $('lobbyPlayers');
  ul.innerHTML = '';
  state.players.forEach(p => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="dot" style="background:${AVATAR_COLORS[p.colorIdx]}"></span><span>${esc(p.name)}</span>`
      + (p.isHost ? '<span class="tag">ホスト</span>' : '')
      + (p.isCpu ? '<span class="tag cpu">CPU</span>' : '')
      + (!p.isCpu && !p.connected ? '<span class="tag off">切断中</span>' : '');
    if (p.isCpu) {
      // CPUごとに速度レベルを個別設定 (ホストはセレクタ、参加者は閲覧のみ)
      const wrap = document.createElement('span');
      wrap.className = 'cpu-level-wrap';
      if (state.isHost) {
        const sel = document.createElement('select');
        sel.className = 'cpu-level-select';
        sel.dataset.playerId = p.id;
        CPU_LEVEL_UI.forEach(({ lv, label }) => {
          const opt = document.createElement('option');
          opt.value = String(lv);
          opt.textContent = `Lv${lv}（${label}）`;
          sel.appendChild(opt);
        });
        sel.value = String(p.cpuLevel || 3);
        sel.addEventListener('change', () => send({ type: 'setCpuLevel', playerId: p.id, level: Number(sel.value) }));
        const lab = document.createElement('span');
        lab.className = 'sub-note'; lab.textContent = '速さ: ';
        wrap.appendChild(lab); wrap.appendChild(sel);
      } else {
        wrap.textContent = `速さ: ${cpuLevelText(p.cpuLevel)}`;
      }
      li.appendChild(wrap);
    }
    if (state.isHost && p.isCpu) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn small'; b.textContent = '外す';
      b.addEventListener('click', () => send({ type: 'removeCpu', playerId: p.id }));
      li.appendChild(b);
    }
    ul.appendChild(li);
  });
  $('btnStart').style.display = state.isHost ? '' : 'none';
  $('btnAddCpu').style.display = state.isHost ? '' : 'none';
  $('btnDissolve').style.display = state.isHost ? '' : 'none';
  $('hostNote').textContent = state.isHost ? 'ホストはモードと設定を変更できます。2人以上 (CPU可) で開始できます。' : 'ホストがモードと設定を決めて開始するのを待ってね。';
  if (!state.isHost) { localMode = state.mode; localCfg = JSON.parse(JSON.stringify(state.cfg)); }
  paintSettings();
}
function fieldStartDesc(field) {
  if (!field) return '-';
  if (field.type === 'char') return `「${field.char}」で始まる言葉`;
  if (field.type === 'row') return `${field.row}の文字で始まる言葉`;
  return '何の文字で始めてもOK';
}
function renderGame() {
  const playing = state.phase === 'playing';
  // ステータス行 (テーブルのスロットとは重ならない専用行)
  $('stField').textContent = state.field ? `場札: ${fieldStartDesc(state.field)}` : '場札: -';
  $('stMode').textContent = 'モード: ' + (state.mode === 'typing' ? '⌨️ タイピング' : '🎙️ 通話');
  $('stDeck').textContent = state.deckCount;
  $('stUsed').textContent = state.usedWords.length;
  $('stCode').textContent = state.code;

  const fieldChanged = state.field && state.field.id !== prevFieldId;
  renderField(fieldChanged && prevPhase === 'playing');
  if (fieldChanged && prevPhase === 'playing') {
    const slot = $('table').querySelector(`.slot[data-pid="${state.lastPlayerId}"]`);
    if (slot) flyToBasket(slot, state.field ? cardLabel(state.field) : '');
    if (selectedCardId != null && !state.yourHand.some(c => c.id === selectedCardId)) selectedCardId = null;
  }
  prevFieldId = state.field ? state.field.id : null;
  renderSlots();

  // スポットライト
  const spot = $('spotBody');
  if (state.spotlight) {
    const s = state.spotlight;
    spot.innerHTML = `${esc(s.playerName)}: ` + (s.word ? `<span class="spot-word">${esc(s.word)}</span> ` : '')
      + `<span class="hist-card">[${esc(s.cardLabel)}]</span> <span class="hist-result">${esc(s.text)}</span>`;
  } else {
    spot.textContent = 'まだ誰も出していないよ。場札で始まる言葉を思いついた人から出してね';
  }

  // 左パネル: プレイヤー一覧 + 出した言葉
  const pp = $('playerPanel');
  pp.innerHTML = '';
  state.players.forEach(p => {
    const d = document.createElement('div');
    d.className = 'pplayer' + (p.id === state.lastPlayerId ? ' last-played' : '');
    d.innerHTML = `<div class="pp-head"><span class="dot" style="background:${AVATAR_COLORS[p.colorIdx]};width:10px;height:10px;border-radius:50%"></span>${esc(p.name)}${p.isCpu ? ' (CPU)' : ''} ・ 残り${p.handCount}枚${!p.isCpu && !p.connected ? ' ・ 切断中' : ''}</div>`
      + `<div class="pp-words">${p.words.length ? '出した言葉: ' + p.words.map(esc).join('、') : 'まだ出していない'}</div>`;
    pp.appendChild(d);
  });

  // 右パネル: 構造化履歴 (新しい順) + ログ
  const hp = $('historyPanel');
  hp.innerHTML = '';
  state.history.forEach(h => {
    const d = document.createElement('div');
    d.className = 'hist-item';
    d.innerHTML = `<b>${esc(h.playerName)}</b> ` + (h.word ? `<span class="hist-word">${esc(h.word)}</span> ` : '')
      + `<span class="hist-card">${esc(h.cardLabel)}</span><span class="hist-result">${esc(h.result)}</span>`;
    hp.appendChild(d);
  });
  hp.scrollTop = 0;
  const lp = $('logPanel');
  lp.innerHTML = state.log.slice(-40).map(l => `<div>${esc(l.text)}</div>`).join('');
  lp.scrollTop = lp.scrollHeight;

  // 判定レポート (履歴カラムとは独立したパネル。ここでは中身の更新だけ)
  renderReports();

  // モード別アクション
  $('typingActions').classList.toggle('hidden', state.mode !== 'typing' || !playing);
  $('callActions').classList.toggle('hidden', state.mode !== 'call' || !playing);
  $('btnReset').style.display = playing ? '' : 'none';
  $('btnProposeAbort').style.display = playing ? '' : 'none';

  // 確認待ち (辞書外フォールバック)
  const pa = $('pendingArea');
  pa.innerHTML = '';
  state.pending.forEach(pd => {
    const d = document.createElement('div');
    d.className = 'pending-item';
    if (pd.playerId === state.youId) {
      d.innerHTML = `「${esc(pd.word)}」は辞書で確認できなかったため、他のプレイヤーの確認待ちです…`;
    } else {
      d.innerHTML = `${esc(pd.playerName)} さんの「${esc(pd.word)}」は辞書で確認できませんでした。本物の言葉だと思ったら確認してね。`;
      const okB = document.createElement('button');
      okB.type = 'button'; okB.className = 'btn primary small'; okB.textContent = '本物の言葉だよ (出す)';
      okB.addEventListener('click', () => send({ type: 'confirmPending', submissionId: pd.id, ok: true }));
      const ngB = document.createElement('button');
      ngB.type = 'button'; ngB.className = 'btn small'; ngB.textContent = '違うと思う';
      ngB.addEventListener('click', () => send({ type: 'confirmPending', submissionId: pd.id, ok: false }));
      d.appendChild(okB); d.appendChild(ngB);
    }
    pa.appendChild(d);
  });

  // 中断投票
  const av = $('abortVoteArea');
  if (state.abortVote && playing) {
    av.classList.remove('hidden');
    const v = state.abortVote;
    let html = `🗳 ${esc(v.proposerName)} さんが試合の中断を提案しています (接続中の人間全員の同意が必要)。同意 ${v.agreedIds.length}/${v.voterIds.length} 人`;
    av.innerHTML = html;
    if (v.voterIds.includes(state.youId) && v.pendingIds.includes(state.youId)) {
      const okB = document.createElement('button');
      okB.type = 'button'; okB.className = 'btn primary small'; okB.textContent = '中断に同意';
      okB.addEventListener('click', () => send({ type: 'voteAbort', agree: true }));
      const ngB = document.createElement('button');
      ngB.type = 'button'; ngB.className = 'btn small'; ngB.textContent = '拒否';
      ngB.addEventListener('click', () => send({ type: 'voteAbort', agree: false }));
      av.appendChild(okB); av.appendChild(ngB);
    }
  } else av.classList.add('hidden');

  // 終了パネル
  const end = $('endPanel');
  if (state.phase === 'gameEnd') {
    end.classList.remove('hidden');
    $('endTitle').textContent = state.endReason || 'ゲーム終了';
    $('btnRematch').style.display = state.isHost ? '' : 'none';
    $('btnBackLobby').style.display = state.isHost ? '' : 'none';
    $('endNote').textContent = state.isHost ? '' : 'ホストが「もう一局」か「ロビーに戻る」を選ぶのを待ってね。';
  } else end.classList.add('hidden');

  renderHand();
  prevPhase = state.phase;
}
function renderHand() {
  const box = $('handCards');
  box.innerHTML = '';
  state.yourHand.forEach(c => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini-card' + cardClass(c) + (c.id === selectedCardId ? ' selected' : '');
    b.dataset.cardId = c.id;
    b.innerHTML = `<span class="big">${esc(cardLabel(c))}</span><span class="sub">${esc(cardSub(c))}</span>`;
    b.addEventListener('click', () => {
      selectedCardId = (selectedCardId === c.id) ? null : c.id;
      renderHand();
      updateSelInfo();
    });
    box.appendChild(b);
  });
  $('handSummary').textContent = state.yourHand.length
    ? `手札 ${state.yourHand.length}枚: ` + state.yourHand.map(cardLabel).join('・')
    : '手札はありません';
  updateSelInfo();
}
function updateSelInfo() {
  const c = state && state.yourHand.find(x => x.id === selectedCardId);
  const label = c ? `「${cardLabel(c)}」で終わる言葉` : null;
  $('selInfo').textContent = c
    ? `選択中: ${cardLabel(c)} (${cardSub(c)}) — ${fieldStartDesc(state.field)}で、${label}を入力してね`
    : '手札から出すカードを選んでね';
  $('selInfoCall').textContent = c
    ? `選択中: ${cardLabel(c)} (${cardSub(c)}) — 言葉を通話で言ったら「このカードで出す」を押してね`
    : '言葉を通話で言って、手札から出すカードを選んでね';
}

/* ---------- 起動: 古いセッションがあれば自動再接続 ---------- */
connect();
try {
  const saved = JSON.parse(localStorage.getItem('wordbasket-session') || 'null');
  if (saved && saved.code && saved.token) {
    session = saved;
    autoReconnecting = true;
    const tryReconnect = () => {
      if (ws && ws.readyState === 1) send({ type: 'reconnect', code: saved.code, token: saved.token });
      else setTimeout(tryReconnect, 200);
    };
    tryReconnect();
  }
} catch { /* 保存セッションが壊れていたら無視 */ }
paintSettings();
