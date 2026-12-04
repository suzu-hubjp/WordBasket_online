'use strict';
/* ワードバスケットの純粋ロジック: かなデータ・デッキ構築・言葉判定・CPU探索。
   スペース版 (~/workspace/ts-spaces/wadobasuketuto/index.html) の実装を正として移植。
   カードは {id, type:'char'|'row'|'num', char?, row?, num?}。 */

const ROWS = [
  { name: 'あ行', chars: ['あ', 'い', 'う', 'え', 'お'] },
  { name: 'か行', chars: ['か', 'き', 'く', 'け', 'こ'] },
  { name: 'さ行', chars: ['さ', 'し', 'す', 'せ', 'そ'] },
  { name: 'た行', chars: ['た', 'ち', 'つ', 'て', 'と'] },
  { name: 'な行', chars: ['な', 'に', 'ぬ', 'ね', 'の'] },
  { name: 'は行', chars: ['は', 'ひ', 'ふ', 'へ', 'ほ'] },
  { name: 'ま行', chars: ['ま', 'み', 'む', 'め', 'も'] },
  { name: 'や行', chars: ['や', 'ゆ', 'よ'] },
  { name: 'ら行', chars: ['ら', 'り', 'る', 'れ', 'ろ'] },
  { name: 'わ行', chars: ['わ', 'を'] },
];
const CHAR_TO_ROW = {};
ROWS.forEach(r => r.chars.forEach(c => { CHAR_TO_ROW[c] = r.name; }));

const DAKU = {
  'が': 'か', 'ぎ': 'き', 'ぐ': 'く', 'げ': 'け', 'ご': 'こ',
  'ざ': 'さ', 'じ': 'し', 'ず': 'す', 'ぜ': 'せ', 'ぞ': 'そ',
  'だ': 'た', 'ぢ': 'ち', 'づ': 'つ', 'で': 'て', 'ど': 'と',
  'ば': 'は', 'び': 'ひ', 'ぶ': 'ふ', 'べ': 'へ', 'ぼ': 'ほ',
  'ぱ': 'は', 'ぴ': 'ひ', 'ぷ': 'ふ', 'ぺ': 'へ', 'ぽ': 'ほ',
  'ゔ': 'う',
};
const SMALL = { 'ぁ': 'あ', 'ぃ': 'い', 'ぅ': 'う', 'ぇ': 'え', 'ぉ': 'お', 'ゃ': 'や', 'ゅ': 'ゆ', 'ょ': 'よ', 'っ': 'つ', 'ゎ': 'わ' };
const VOWEL = {};
(function () {
  const groups = {
    'あ': 'あかさたなはまやらわ', 'い': 'いきしちにひみり', 'う': 'うくすつぬふむゆる',
    'え': 'えけせてねへめれ', 'お': 'おこそとのほもよろを',
  };
  Object.keys(groups).forEach(v => groups[v].split('').forEach(c => { VOWEL[c] = v; }));
})();

function kataToHira(str) {
  return String(str || '').replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}
function hiraToKata(str) {
  return String(str || '').replace(/[ぁ-ん]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}
function baseCharMode(ch, strict) {
  if (!strict && DAKU[ch]) return DAKU[ch];
  if (SMALL[ch]) return SMALL[ch];
  return ch;
}
function effectiveLast(word, strict) {
  const last = word[word.length - 1];
  if (last === 'ー') {
    if (word.length < 2) return null;
    const prev = baseCharMode(word[word.length - 2], strict);
    return VOWEL[prev] || null;
  }
  return baseCharMode(last, strict);
}
function effectiveFirst(word, strict) { return baseCharMode(word[0], strict); }

function defaultSettings() {
  const s = {
    charRows: {}, rowWilds: {}, numWilds: {},
    minLen: 3, finalLen: 4, handSize: 5,
    banN: true, noRepeat: true, strictDakuten: false, resetPlus: true,
  };
  ROWS.forEach(r => { s.charRows[r.name] = true; if (r.name !== 'わ行') s.rowWilds[r.name] = true; });
  [2, 3, 4, 5, 6, 7, 8, 9].forEach(n => { s.numWilds[n] = (n >= 3 && n <= 8); });
  return s;
}
/* クライアントから届いた設定を安全な範囲に丸める */
function sanitizeSettings(raw) {
  const s = defaultSettings();
  if (!raw || typeof raw !== 'object') return s;
  for (const r of ROWS) {
    if (raw.charRows && typeof raw.charRows[r.name] === 'boolean') s.charRows[r.name] = raw.charRows[r.name];
    if (raw.rowWilds && typeof raw.rowWilds[r.name] === 'boolean') s.rowWilds[r.name] = raw.rowWilds[r.name];
  }
  for (let n = 2; n <= 9; n++) {
    if (raw.numWilds && typeof raw.numWilds[n] === 'boolean') s.numWilds[n] = raw.numWilds[n];
  }
  const clamp = (v, lo, hi, def) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : def; };
  s.minLen = clamp(raw.minLen, 2, 6, 3);
  s.finalLen = clamp(raw.finalLen, 2, 8, 4);
  s.handSize = clamp(raw.handSize, 1, 10, 5);
  for (const k of ['banN', 'noRepeat', 'strictDakuten', 'resetPlus']) if (typeof raw[k] === 'boolean') s[k] = raw[k];
  return s;
}

let uidSeq = 1;
function buildDeck(cfg) {
  const deck = [];
  ROWS.forEach(r => {
    if (!cfg.charRows[r.name]) return;
    if (r.name === 'わ行') { deck.push({ id: uidSeq++, type: 'char', char: 'わ' }); deck.push({ id: uidSeq++, type: 'char', char: 'わ' }); }
    else r.chars.forEach(c => deck.push({ id: uidSeq++, type: 'char', char: c }));
  });
  ROWS.forEach(r => {
    if (r.name === 'わ行') return;
    if (cfg.rowWilds[r.name]) deck.push({ id: uidSeq++, type: 'row', row: r.name, chars: r.chars.slice() });
  });
  Object.keys(cfg.numWilds).forEach(k => {
    if (cfg.numWilds[k]) deck.push({ id: uidSeq++, type: 'num', num: parseInt(k, 10) });
  });
  return deck;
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
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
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
function fieldStartDesc(field) {
  if (field.type === 'char') return `「${field.char}」で始まる言葉`;
  if (field.type === 'row') return `${field.row}の文字で始まる言葉`;
  return '何の文字で始めてもOK';
}

/* 言葉のルール判定 (スペース版 validateWord の移植)。
   ctx = {field, cfg, usedWords, handSize} handSize は出す人の現在の手札枚数。 */
function validateWord(rawWord, card, ctx) {
  const word = kataToHira(String(rawWord || '').trim()).replace(/\s+/g, '');
  if (!word) return { ok: false, reason: '言葉を入力してね。' };
  if (!/^[ぁ-んー]+$/.test(word)) return { ok: false, reason: 'ひらがな（またはカタカナ）だけで入力してね。漢字や英語は使えません。' };
  const cfg = ctx.cfg;
  const isLast = ctx.handSize === 1;
  const minLen = isLast ? Math.max(cfg.minLen, cfg.finalLen) : cfg.minLen;
  if (word.length < minLen) {
    return { ok: false, reason: isLast ? `最後の1枚を出すときは${minLen}文字以上！ いま ${word.length} 文字だよ。` : `${minLen}文字以上の言葉にしてね。いま ${word.length} 文字だよ。` };
  }
  if (cfg.banN && word[word.length - 1] === 'ん') return { ok: false, reason: '「ん」で終わる言葉は出せないよ。' };
  if (cfg.noRepeat && ctx.usedWords.includes(word)) return { ok: false, reason: 'その言葉はもう出たよ。別の言葉を考えてね。' };
  const first = effectiveFirst(word, cfg.strictDakuten);
  const f = ctx.field;
  if (f.type === 'char' && first !== f.char) return { ok: false, reason: `場札は「${f.char}」。「${first}」ではなく「${f.char}」で始まる言葉にしてね。` };
  if (f.type === 'row' && CHAR_TO_ROW[first] !== f.row) return { ok: false, reason: `場札は ${f.row} ワイルド。「${first}」は ${CHAR_TO_ROW[first] || '？'} だよ。` };
  const lastEff = effectiveLast(word, cfg.strictDakuten);
  if (lastEff === null) return { ok: false, reason: '最後の文字が判定できないよ。別の言葉にしてね。' };
  if (cfg.banN && lastEff === 'ん') return { ok: false, reason: '実質「ん」で終わる言葉は出せないよ。' };
  if (card.type === 'char' && lastEff !== card.char) return { ok: false, reason: `手札は「${card.char}」。この言葉は実質「${lastEff}」で終わってるよ。` };
  if (card.type === 'row' && CHAR_TO_ROW[lastEff] !== card.row) return { ok: false, reason: `手札は ${card.row} ワイルド。この言葉は実質「${lastEff}」（${CHAR_TO_ROW[lastEff] || '？'}）で終わってるよ。` };
  if (card.type === 'num' && word.length !== card.num) return { ok: false, reason: `数字ワイルドは ${card.num} 文字ちょうど。この言葉は ${word.length} 文字だよ。` };
  return { ok: true, word };
}

/* ---------- CPU速度レベル ----------
   Lv5 が従来の速さ (2600〜4000ms間隔でランダムなCPUが1手)。
   Lv10 は「勝てるわけ無いネタ枠」。6〜9は存在しない。
   追加時のデフォルトは Lv3 (従来=Lv5のままでは速すぎるための中庸)。 */
const CPU_LEVELS = {
  1: [18000, 24000],
  2: [12000, 16000],
  3: [8000, 11000],
  4: [5000, 7000],
  5: [2600, 4000],
  10: [600, 900],
};
const CPU_LEVEL_LIST = [1, 2, 3, 4, 5, 10];
const DEFAULT_CPU_LEVEL = 3;
function sanitizeCpuLevel(v) {
  const n = Number(v);
  return CPU_LEVEL_LIST.includes(n) ? n : DEFAULT_CPU_LEVEL;
}
function cpuIntervalMs(level, rand) {
  const lv = sanitizeCpuLevel(level);
  const [lo, hi] = CPU_LEVELS[lv];
  const r = (typeof rand === 'number' && Number.isFinite(rand)) ? Math.min(1, Math.max(0, rand)) : Math.random();
  return Math.round(lo + r * (hi - lo));
}

/* CPU用: 辞書から「場札→手札カード」に合う言葉を探す。見つからなければ null。 */
function cpuFindPlay(dictWords, hand, field, cfg, usedWords) {
  const shuffled = shuffle(dictWords.slice());
  for (const card of shuffle(hand.slice())) {
    for (const w of shuffled) {
      const res = validateWord(w, card, { field, cfg, usedWords, handSize: hand.length });
      if (res.ok) return { card, word: res.word };
    }
  }
  return null;
}

/* Wiktionary 照会用: ひらがな語 → 漢字表記候補 (頻出語のみ抜粋)。
   候補が無い語はひらがな表記とカタカナ表記で照会する。 */
const KANJI_CANDIDATES = {
  'りんご': ['林檎'], 'すし': ['寿司'], 'すいか': ['西瓜'], 'きりん': ['麒麟'], 'らくだ': ['駱駝'],
  'かえる': ['蛙'], 'かがみ': ['鏡'], 'かぜ': ['風'], 'かみ': ['紙', '髪'], 'かめ': ['亀'],
  'さくら': ['桜'], 'さけ': ['酒', '鮭'], 'さとう': ['砂糖'], 'しか': ['鹿'], 'しお': ['塩'],
  'すずめ': ['雀'], 'たまご': ['卵'], 'つき': ['月'], 'てがみ': ['手紙'], 'とり': ['鳥'],
  'ねこ': ['猫'], 'いぬ': ['犬'], 'うま': ['馬'], 'うし': ['牛'], 'うさぎ': ['兎'],
  'はな': ['花', '鼻'], 'ひる': ['昼'], 'ふね': ['船'], 'へや': ['部屋'], 'ほし': ['星'],
  'まち': ['町', '街'], 'みち': ['道'], 'むし': ['虫'], 'めがね': ['眼鏡'], 'もも': ['桃'],
  'やま': ['山'], 'ゆき': ['雪'], 'よる': ['夜'], 'わに': ['鰐'], 'あめ': ['雨', '飴'],
  'あし': ['足', '脚'], 'あたま': ['頭'], 'あひる': ['家鴨'], 'いし': ['石'], 'いす': ['椅子'],
  'いちご': ['苺'], 'いも': ['芋'], 'うみ': ['海'], 'うめ': ['梅'], 'えき': ['駅'],
  'えび': ['海老', '蝦'], 'えほん': ['絵本'], 'おかね': ['お金'], 'おちゃ': ['お茶'], 'おにぎり': ['おにぎり', '御握り'],
  'かに': ['蟹'], 'かばん': ['鞄'], 'かれー': ['カレー'], 'きく': ['菊'], 'きのこ': ['茸'],
  'きもの': ['着物'], 'くも': ['雲', '蜘蛛'], 'くま': ['熊'], 'くるま': ['車'], 'くに': ['国'],
  'くび': ['首'], 'けしごむ': ['消しゴム'], 'こおり': ['氷'], 'こめ': ['米'], 'ごはん': ['ご飯'],
  'ごま': ['胡麻'], 'さかな': ['魚'], 'さる': ['猿'], 'しかく': ['四角'], 'しっぽ': ['尻尾'],
  'しゃしん': ['写真'], 'しろ': ['城', '白'], 'すみ': ['炭', '隅'], 'たいよう': ['太陽'],
  'たけ': ['竹'], 'ちず': ['地図'], 'ちきゅう': ['地球'], 'つくえ': ['机'], 'とし': ['年'],
  'なつ': ['夏'], 'にほん': ['日本'], 'ぬの': ['布'], 'のり': ['海苔', '糊'], 'はなや': ['花屋'],
};

module.exports = {
  ROWS, CHAR_TO_ROW, DAKU, SMALL, VOWEL,
  kataToHira, hiraToKata, baseCharMode, effectiveLast, effectiveFirst,
  defaultSettings, sanitizeSettings, buildDeck, deckCounts, shuffle,
  cardLabel, cardSub, fieldStartDesc, validateWord, cpuFindPlay, KANJI_CANDIDATES,
  CPU_LEVELS, CPU_LEVEL_LIST, DEFAULT_CPU_LEVEL, sanitizeCpuLevel, cpuIntervalMs,
};
