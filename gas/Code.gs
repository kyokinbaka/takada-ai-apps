/**
 * 高田産業 AI業務アプリ（試作）の裏側
 *
 * 役割
 *   1. 合言葉の確認（合言葉のない人には何も返さない）
 *   2. Claude API の呼び出し（APIキーはスクリプトプロパティに置き、画面には出さない）
 *   3. データの保存（このスプレッドシートの「_data」シート。受注台帳は「受注台帳」シートにも書き出す）
 *
 * スクリプトプロパティ（プロジェクトの設定 → スクリプト プロパティ）
 *   ANTHROPIC_API_KEY  必須  Claude API のキー
 *   ACCESS_KEY         必須  合言葉（長めのランダムな文字列）
 *   AI_LIMIT_PER_DAY   任意  1日のAI呼び出し上限（既定 150）
 *   AI_EFFORT          任意  low / medium / high（既定 low。高いほど丁寧だが遅く高い）
 */

const MODEL = 'claude-opus-5-5';
const APPS = ['juchu', 'yosan', 'shinsei'];
const SYNC_APPS = ['juchu', 'yosan']; // shinsei は利用者さんの情報を保存しない
const CHUNK = 40000; // セル1つの上限（5万文字）より小さく分けて保存する

function doGet() {
  return out_({ ok: true, app: 'takada-ai', time: new Date().toISOString() });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out_({ ok: false, error: 'bad_request' }); }

  const P = PropertiesService.getScriptProperties();
  const access = P.getProperty('ACCESS_KEY');
  if (!access || req.key !== access) return out_({ ok: false, error: 'unauthorized' });
  if (APPS.indexOf(req.app) < 0) return out_({ ok: false, error: 'bad_app' });

  try {
    switch (req.action) {
      case 'ping': return out_({ ok: true });
      case 'ai':   return out_({ ok: true, result: ai_(req) });
      case 'load': return out_(load_(req.app));
      case 'save': return out_(save_(req.app, req.base, req.json));
      default:     return out_({ ok: false, error: 'bad_action' });
    }
  } catch (err) {
    log_('error', req.app, req.action, String(err && err.message || err));
    return out_({ ok: false, error: err.code || 'server_error', message: String(err && err.message || err) });
  }
}

/* ---------------- AI ---------------- */

const SYSTEM =
  'あなたは長野県の小さな会社（設備工事・介護福祉用具）の事務を手伝うアシスタントです。' +
  'ユーザーの指示にある「形」のJSONだけを返してください。前後に説明文やコードブロックの記号を付けないでください。' +
  '書かれていないことは推測で埋めず、空文字や null にしてください。';

function ai_(req) {
  const P = PropertiesService.getScriptProperties();
  const apiKey = P.getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) throw err_('no_api_key', 'ANTHROPIC_API_KEY が設定されていません');
  if (typeof req.prompt !== 'string' || !req.prompt || req.prompt.length > 20000) throw err_('bad_prompt', 'prompt が不正です');
  const images = (req.images || []).slice(0, 4);

  countToday_(+P.getProperty('AI_LIMIT_PER_DAY') || 150);

  const content = images.map(function (im) {
    return { type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/jpeg', data: im.data } };
  });
  content.push({ type: 'text', text: req.prompt });

  const body = {
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: P.getProperty('AI_EFFORT') || 'low' },
    fallbacks: 'default', // 安全判定で断られたとき、別のモデルで続ける
    messages: [{ role: 'user', content: content }],
  };

  const started = Date.now();
  const res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2026-10-21',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
    },
    payload: JSON.stringify(body),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  const j = JSON.parse(res.getContentText() || '{}');
  const usage = j.usage || {};
  log_('ai', req.app, code + ' ' + (j.stop_reason || (j.error && j.error.type) || ''),
       'in=' + (usage.input_tokens || 0) + ' out=' + (usage.output_tokens || 0) + ' ms=' + (Date.now() - started));

  if (code === 429 || code === 529) throw err_('busy', 'AIが混み合っています。少し待ってからもう一度お試しください');
  if (code !== 200) throw err_('api_error', (j.error && j.error.message) || ('HTTP ' + code));
  if (j.stop_reason === 'refusal') throw err_('refusal', 'AIがこの内容の処理を断りました');
  if (j.stop_reason === 'max_tokens') throw err_('too_long', '結果が長すぎて途中で切れました');

  const text = (j.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  return parseJson_(text);
}

function parseJson_(text) {
  let t = String(text).replace(/```(?:json)?/g, '').trim();
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s < 0 || e < s) throw err_('bad_json', 'AIの返事を読み取れませんでした');
  try { return JSON.parse(t.slice(s, e + 1)); } catch (x) { throw err_('bad_json', 'AIの返事を読み取れませんでした'); }
}

function countToday_(limit) {
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const P = PropertiesService.getScriptProperties();
    const k = 'count_' + Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd');
    const n = +P.getProperty(k) || 0;
    if (n >= limit) throw err_('limit', '今日のAIの利用回数の上限に達しました');
    P.setProperty(k, String(n + 1));
  } finally { lock.releaseLock(); }
}

/* ---------------- 保存 ---------------- */

function sheet_(name, header) {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); if (header) sh.appendRow(header); }
  return sh;
}

function find_(app) {
  const sh = sheet_('_data', ['app', 'rev', 'updated', 'chunks...']);
  const vals = sh.getRange(1, 1, sh.getLastRow(), 3).getValues();
  for (let i = 1; i < vals.length; i++) if (vals[i][0] === app) return { sh: sh, row: i + 1, rev: +vals[i][1] || 0 };
  return { sh: sh, row: 0, rev: 0 };
}

function load_(app) {
  if (SYNC_APPS.indexOf(app) < 0) return { ok: true, rev: 0, json: null };
  const f = find_(app);
  if (!f.row) return { ok: true, rev: 0, json: null };
  const last = f.sh.getLastColumn();
  const parts = last >= 4 ? f.sh.getRange(f.row, 4, 1, last - 3).getValues()[0] : [];
  return { ok: true, rev: f.rev, json: parts.join('') || null };
}

function save_(app, base, json) {
  if (SYNC_APPS.indexOf(app) < 0) throw err_('bad_app', 'このアプリは保存しません');
  if (typeof json !== 'string') throw err_('bad_json', 'json が不正です');
  JSON.parse(json); // 壊れたデータは保存しない
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const f = find_(app);
    if ((+base || 0) !== f.rev) {
      const cur = load_(app);
      return { ok: false, error: 'conflict', rev: cur.rev, json: cur.json };
    }
    const rev = f.rev + 1;
    const parts = [];
    for (let i = 0; i < json.length; i += CHUNK) parts.push(json.slice(i, i + CHUNK));
    const row = f.row || f.sh.getLastRow() + 1;
    const width = Math.max(f.sh.getLastColumn(), 3 + parts.length);
    const vals = [app, rev, new Date()].concat(parts);
    while (vals.length < width) vals.push('');
    f.sh.getRange(row, 1, 1, width).setValues([vals]);
    if (app === 'juchu') exportJuchu_(JSON.parse(json));
    if (app === 'yosan') exportYosan_(JSON.parse(json));
    backup_(app, json);
    return { ok: true, rev: rev };
  } finally { lock.releaseLock(); }
}

/* 事務員さんがスプレッドシートでも見られるように書き出す（見るだけ。ここを直しても画面には戻らない） */
function exportJuchu_(S) {
  const head = ['No', '受付日', '件名', '依頼主', '担当', '見積', '金額', '現地確認日', '施工日', '請求日', '入金日', '無償', 'メモ'];
  const rows = (S.rows || []).slice().sort(function (a, b) { return b.no - a.no; }).map(function (r) {
    return [r.no, r.uke || '', r.name || '', r.cli || '', r.tan || '', r.mit || '', r.amt === '' ? '' : r.amt, r.gen || '', r.sek || '', r.sei || '', r.nyu || '', r.svc ? '無償' : '', r.memo || ''];
  });
  writeView_('受注台帳（見るだけ）', head, rows);
}

function exportYosan_(S) {
  const head = ['No', '工事', '種類', '請負(税抜)', '予算(原価)', '実績', '消化率', '予定粗利率'];
  const rows = (S.ps || []).map(function (p) {
    const B = (p.budget || []).reduce(function (a, l) { return a + l.q * l.p; }, 0);
    const A = (p.actual || []).reduce(function (a, l) { return a + (+l.a || 0); }, 0);
    return [p.no, p.name, p.kind, p.contract, B || '', A, B ? A / B : '', B ? (p.contract - B) / p.contract : ''];
  });
  writeView_('実行予算一覧（見るだけ）', head, rows);
}

function writeView_(name, head, rows) {
  const sh = sheet_(name);
  sh.clearContents();
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (rows.length) sh.getRange(2, 1, rows.length, head.length).setValues(rows);
  sh.setFrozenRows(1);
}

/* 1日1回、その日の最初の保存の前の状態を残す（7日分） */
function backup_(app, json) {
  const P = PropertiesService.getScriptProperties();
  const day = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd');
  if (P.getProperty('backup_' + app) === day) return;
  P.setProperty('backup_' + app, day);
  const sh = sheet_('_backup', ['day', 'app', 'json(先頭のみ)']);
  sh.appendRow([day, app, json.slice(0, CHUNK)]);
  if (sh.getLastRow() > 30) sh.deleteRow(2);
}

/* ---------------- 共通 ---------------- */

function log_(kind, app, a, b) {
  try {
    const sh = sheet_('_log', ['time', 'kind', 'app', 'detail', 'detail2']);
    sh.appendRow([new Date(), kind, app, a, b || '']);
    if (sh.getLastRow() > 2000) sh.deleteRows(2, 500);
  } catch (e) {}
}

function err_(code, message) { const e = new Error(message); e.code = code; return e; }

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* 設定の確認用：エディタで選んで「実行」すると、AIに1回だけ短い問い合わせをする */
function testAi() {
  const P = PropertiesService.getScriptProperties();
  const r = ai_({ app: 'juchu', prompt: '{"ok":true,"msg":"一言あいさつ"} の形で返してください', images: [] });
  Logger.log(JSON.stringify(r));
  Logger.log('合言葉が設定済み: ' + !!P.getProperty('ACCESS_KEY'));
}
