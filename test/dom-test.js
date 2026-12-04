'use strict';
/* 実DOMクリック検証 (jsdom)。本物の index.html / app.js を読み込み、本物のサーバーにつないで
   クリック操作だけでロビー→完走まで進むことを確認する。あわせて:
   - トグル20回連打後も選択が保たれ確定できること (回帰テスト)
   - 手札バーをたたんでもサマリーが残ること
   - ルールモーダルが開閉 (ボタン/背景/Esc) できること、下部ルールと同一ソースなこと
   - ステータス行がテーブル外の専用行にあること
   - 履歴が構造化カードで表示され、左パネルに出した言葉の一覧が出ること
   - 古いセッションの自動再接続失敗ではトップに赤字が出ず、手動join失敗では出ること (回帰テスト)
   テスト高速化と固定配札のため、create にだけ fast:true と rig を差し込む WebSocket ラッパを使う。 */
const { spawn } = require('child_process');
const path = require('path');
let JSDOM, WS;
try { ({ JSDOM } = require('jsdom')); } catch { console.log('SKIP: jsdom が無いので DOM 検証をスキップします'); process.exit(0); }
WS = require('ws');

const PORT = 3232;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0;
function ok(cond, label) {
  if (cond) console.log(`  PASS: ${label}`);
  else { failures++; console.log(`  FAIL: ${label}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(120); }
  throw new Error(`timeout: ${label}`);
}
const char = c => ({ type: 'char', char: c });

async function main() {
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), WB_TEST_RIG: '1' },
    stdio: 'pipe',
  });
  server.stderr.on('data', d => process.stderr.write(`[server] ${d}`));
  await sleep(900);

  let nextRig = null;
  class TestWS extends WS {
    send(data) {
      try {
        const o = JSON.parse(data);
        if (o && o.type === 'create') {
          o.fast = true;
          if (nextRig) { o.rig = nextRig; nextRig = null; }
          data = JSON.stringify(o);
        }
      } catch {}
      super.send(data);
    }
  }
  const openPage = () => JSDOM.fromURL(BASE + '/', {
    resources: 'usable', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) { window.WebSocket = TestWS; },
  });

  try {
    console.log('== 回帰テスト: 古いセッションの自動再接続失敗は赤字を出さない / 手動join失敗では出す ==');
    {
      const domB = await openPage();
      const docB = domB.window.document;
      await waitFor(() => { try { return domB.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページBの接続');
      domB.window.eval(`session = { code: 'ZZZZ', token: 'stale-token' }; localStorage.setItem('wordbasket-session', JSON.stringify(session)); autoReconnecting = true; send({ type: 'reconnect', code: 'ZZZZ', token: 'stale-token' });`);
      await waitFor(() => domB.window.eval('localStorage.getItem("wordbasket-session")') === null, '古いセッションが破棄される', 15000);
      await sleep(600);
      ok(!docB.querySelector('#homeError').textContent.includes('部屋が見つかりません'), '自動再接続の失敗ではトップ画面に赤字エラーが出ない');
      ok(docB.querySelector('#homeError').textContent.trim() === '', 'トップ画面のエラー欄は空のまま');
      docB.querySelector('#inpCode').value = 'ZZZZ';
      docB.querySelector('#btnJoin').click();
      await waitFor(() => docB.querySelector('#homeError').textContent.includes('部屋が見つかりません'), '手動join失敗でエラー表示', 15000);
      ok(true, '手動でコードを入力して参加に失敗した場合は赤字エラーが出る');
      domB.window.close();
    }

    console.log('== クリックだけでロビー→完走 ==');
    nextRig = { hands: [[char('み'), char('さ')], [char('あ'), char('い')]], field: char('こ'), deck: [char('う'), char('え')] };
    const dom = await openPage();
    const doc = dom.window.document;
    await waitFor(() => { try { return dom.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページの接続');
    doc.querySelector('#inpName').value = 'テスト';
    doc.querySelector('#btnCreate').click();
    await waitFor(() => !doc.querySelector('#screen-lobby').classList.contains('hidden'), 'ロビーが開く');
    ok(/^[A-Z2-9]{4}$/.test(doc.querySelector('#lobbyCode').textContent.trim()), `4文字ルームコードが発行される (${doc.querySelector('#lobbyCode').textContent.trim()})`);
    ok(doc.querySelectorAll('#charRowChips .chip-btn').length === 10, 'ロビー設定: 文字カードの行チップが10個ある');
    ok(doc.querySelectorAll('#numWildChips .chip-btn').length === 8, 'ロビー設定: 数字ワイルドのチップが8個ある');
    ok(doc.querySelector('#setSummary').textContent.includes('60枚'), '設定サマリーにデフォルト60枚が出る');
    // 2人目は別ページから参加させる (CPUだと自動で場が変わって検証が競合するため)
    const domB2 = await openPage();
    const docB2 = domB2.window.document;
    await waitFor(() => { try { return domB2.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページB2の接続');
    docB2.querySelector('#inpName').value = '相手';
    docB2.querySelector('#inpCode').value = doc.querySelector('#lobbyCode').textContent.trim();
    docB2.querySelector('#btnJoin').click();
    await waitFor(() => doc.querySelectorAll('#lobbyPlayers li').length === 2, '2人目が参加する');
    doc.querySelector('#btnStart').click();
    await waitFor(() => !doc.querySelector('#screen-game').classList.contains('hidden'), 'ゲーム画面が開く');
    ok(doc.querySelector('#screen-game #gameStatusRow') !== null && doc.querySelector('#table #gameStatusRow') === null, 'ステータス表示はテーブル外の専用行にある');
    ok(doc.querySelector('#basketCard').textContent.includes('こ'), '場札「こ」がバスケットに大きく表示される');
    ok(doc.querySelectorAll('#handCards .mini-card').length === 2, '自分の手札が下部バーに常時表示される (2枚)');
    ok(doc.querySelectorAll('#table .slot').length === 2, 'テーブルに人数分のスロットがある');

    // 1手目: み を選んで こづつみ
    const miCard = [...doc.querySelectorAll('#handCards .mini-card')].find(el => el.textContent.includes('み'));
    miCard.click();
    ok(doc.querySelector('#handCards .mini-card.selected') !== null, '手札カードが選択できる');
    doc.querySelector('#wordInput').value = 'こづつみ';
    doc.querySelector('#btnSubmit').click();
    await waitFor(() => doc.querySelector('#basketCard').textContent.includes('み'), '辞書OKの言葉で場札が「み」に変わる');
    ok(doc.querySelector('#spotBody').textContent.includes('こづつみ'), 'スポットライトに出した言葉が大きく表示される');
    ok(doc.querySelector('#historyPanel .hist-item') && doc.querySelector('#historyPanel .hist-item').textContent.includes('こづつみ'), 'プレイ履歴が構造化カードで表示される');
    ok(doc.querySelector('#playerPanel').textContent.includes('こづつみ'), '左パネルに出した言葉の一覧が出る');

    console.log('== 判定レポートパネル (開いても履歴が全部見える) ==');
    await waitFor(() => { try { return dom.window.eval('state && (state.reports || []).length') >= 1; } catch { return false; } }, '判定レポートがstateに届く');
    const histCountBefore = doc.querySelectorAll('#historyPanel .hist-item').length;
    ok(histCountBefore >= 1, `レポートを開く前から履歴が ${histCountBefore} 件ある`);
    doc.querySelector('#btnReportToggle').click();
    ok(!doc.querySelector('#reportPanel').classList.contains('hidden'), 'ボタンでレポートパネルが開く');
    ok(dom.window.__WB.isReportOpen() === true, 'レポートパネルが開いた状態になる');
    const repItem = doc.querySelector('#reportList .report-item');
    ok(repItem && repItem.textContent.includes('こづつみ'), 'レポートに判定された言葉が出る');
    ok(repItem && repItem.textContent.includes('内蔵辞書') && repItem.textContent.includes('OK'), 'レポートに判定段階 (内蔵辞書) と結果 (OK) が出る');
    ok(repItem && repItem.textContent.includes('要約'), 'レポートに要約欄 (取得中/取得済み/取得不可のいずれか) が出る');
    // 絶対条件: パネルを開いた状態でも履歴の全件がDOM上に表示されたまま
    const histItemsOpen = doc.querySelectorAll('#historyPanel .hist-item');
    const histTotal = dom.window.eval('state.history.length');
    ok(histItemsOpen.length === histTotal && histTotal === histCountBefore, `レポートを開いても履歴の全件 (${histTotal}件) がDOM上に残っている`);
    ok(!doc.querySelector('#historyPanel').classList.contains('hidden') && doc.querySelector('#historyPanel').closest('.hidden') === null, '履歴パネル自体も隠れていない (排他的切替ではない)');
    doc.querySelector('#btnReportToggle').click();
    ok(doc.querySelector('#reportPanel').classList.contains('hidden'), 'ボタンでレポートパネルが閉じられる');
    ok(doc.querySelectorAll('#historyPanel .hist-item').length === histTotal, 'レポートを閉じても履歴はそのまま');

    console.log('== 手札バーの折りたたみ ==');
    doc.querySelector('#btnHandToggle').click();
    ok(doc.querySelector('#handBar').classList.contains('collapsed'), '手札バーがたためる');
    ok(doc.querySelector('#handSummary').textContent.includes('手札'), 'たたんでもカード名サマリーが残る');
    doc.querySelector('#btnHandToggle').click();
    ok(!doc.querySelector('#handBar').classList.contains('collapsed'), '手札バーが開き直せる');

    console.log('== ルールモーダル ==');
    doc.querySelector('#btnRules').click();
    ok(!doc.querySelector('#rulesModal').classList.contains('hidden'), 'ルールボタンでモーダルが開く');
    ok(doc.querySelector('#rulesModalBody').textContent === doc.querySelector('#gameRules').textContent, 'モーダルと下部ルールの文面が同一');
    doc.querySelector('#btnRulesClose').click();
    ok(doc.querySelector('#rulesModal').classList.contains('hidden'), '閉じるボタンで閉じる');
    doc.querySelector('#btnRules').click();
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    ok(doc.querySelector('#rulesModal').classList.contains('hidden'), 'Escで閉じる');
    doc.querySelector('#btnRules').click();
    doc.querySelector('#rulesModal').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    ok(doc.querySelector('#rulesModal').classList.contains('hidden'), '背景クリックで閉じる');

    console.log('== トグル20回連打の回帰テスト ==');
    const saCard = [...doc.querySelectorAll('#handCards .mini-card')].find(el => el.textContent.includes('さ'));
    saCard.click();
    const selId = dom.window.__WB.getSelected();
    ok(selId != null, '2手目のカードを選択');
    for (let i = 0; i < 20; i++) doc.querySelector('#uiToggle').click();
    ok(dom.window.__WB.getSelected() === selId, 'トグル20回連打後も選択状態が保たれる');
    ok(doc.querySelector('#handCards .mini-card.selected') !== null, '連打後も選択ハイライトが残る');
    doc.querySelector('#wordInput').value = 'みちくさ';
    doc.querySelector('#btnSubmit').click();
    await waitFor(() => !doc.querySelector('#endPanel').classList.contains('hidden'), '連打後も確定できてゲームが決着する', 30000);
    ok(doc.querySelector('#endTitle').textContent.includes('勝ち'), '最後の1枚を出して勝利表示が出る');
    dom.window.close();
    domB2.window.close();

    console.log('== ロビー: CPUごとのレベル変更UI ==');
    {
      const domC = await openPage();
      const docC = domC.window.document;
      await waitFor(() => { try { return domC.window.eval('ws && ws.readyState') === 1; } catch { return false; } }, 'ページCの接続');
      docC.querySelector('#inpName').value = 'ホストC';
      docC.querySelector('#btnCreate').click();
      await waitFor(() => !docC.querySelector('#screen-lobby').classList.contains('hidden'), 'ロビーCが開く');
      docC.querySelector('#btnAddCpu').click();
      docC.querySelector('#btnAddCpu').click();
      await waitFor(() => docC.querySelectorAll('.cpu-level-select').length === 2, 'CPU2席それぞれにレベルセレクタが出る');
      const sel = docC.querySelector('.cpu-level-select');
      const values = [...sel.options].map(o => o.value);
      ok(JSON.stringify(values) === JSON.stringify(['1', '2', '3', '4', '5', '10']), `レベル選択肢は 1,2,3,4,5,10 のみ (実際: ${values.join(',')})`);
      ok(sel.value === '3', '追加時のデフォルトはLv3');
      ok([...sel.options].some(o => o.textContent.includes('従来の速さ')), 'Lv5に「従来の速さ」の注記がある');
      ok([...sel.options].some(o => o.textContent.includes('ネタ枠')), 'Lv10に「ネタ枠」のラベルがある');
      ok(docC.querySelector('#cpuLevelNote').textContent.includes('Lv5'), 'ロビーにレベルと秒数の目安表記がある');
      // 片方だけLv10に変える (個別設定がサーバー往復で反映される)
      sel.value = '10';
      sel.dispatchEvent(new domC.window.Event('change', { bubbles: true }));
      await waitFor(() => {
        const sels = docC.querySelectorAll('.cpu-level-select');
        return sels.length === 2 && sels[0].value === '10' && sels[1].value === '3';
      }, '個別に変更したレベルがサーバーから戻って反映される');
      ok(true, '複数CPUで片方だけレベルを変えられる (もう片方はLv3のまま)');
      domC.window.close();
    }
  } finally {
    server.kill();
  }
  console.log(failures ? `\n${failures} 件の失敗` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
