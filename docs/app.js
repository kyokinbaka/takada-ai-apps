/*
 * 高田産業 AI業務アプリ（試作）共通スクリプト
 * - AIの呼び出し（Google Apps Script 経由。APIキーは画面に置かない）
 * - 音声入力（ブラウザの音声認識）
 * - データの保存と共有（Apps Script のスプレッドシートに保存。端末にも控えを残す）
 * 各ページの <head> で config.js の後に読み込む。
 *   <script src="../app.js" data-app="juchu" data-sync="takada-juchu-v1"></script>
 */
(function () {
  const CFG = window.TAKADA_CONFIG || {};
  const API = (CFG.API_URL || '').trim();
  const LIVE = /^https:\/\/script\.google\.com\//.test(API);
  const me = document.currentScript;
  const APP = me?.dataset.app || '';
  const SKEY = me?.dataset.sync || '';
  const REVKEY = SKEY + ':rev';
  const KEYKEY = 'takada-key';

  window.AI_LIVE = LIVE;

  /* ---------- 合言葉 ---------- */
  const url = new URL(location.href);
  if (url.searchParams.get('k')) {
    localStorage.setItem(KEYKEY, url.searchParams.get('k'));
    url.searchParams.delete('k');
    history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
  }
  const key = () => localStorage.getItem(KEYKEY) || '';

  /* ---------- 画面下の小さな表示 ---------- */
  let bar;
  function status(text, kind) {
    if (!bar) {
      bar = document.createElement('div');
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:50;max-width:calc(100vw - 24px);padding:8px 14px;border-radius:10px;font:700 13px "Noto Sans JP",sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.15);transition:opacity .3s';
      (document.body || document.documentElement).appendChild(bar);
    }
    const c = { ok: ['#d8f3e0', '#0b5d34'], busy: ['#eee', '#333'], warn: ['#fff1c2', '#6b5000'], err: ['#fde2e2', '#8a0000'] }[kind || 'ok'];
    bar.style.background = c[0]; bar.style.color = c[1]; bar.textContent = text; bar.style.opacity = 1;
    clearTimeout(bar._t);
    if (kind === 'ok') bar._t = setTimeout(() => (bar.style.opacity = 0), 2500);
  }
  window.takadaStatus = status;

  /* ---------- Apps Script 呼び出し ---------- */
  async function call(action, body) {
    if (!LIVE) throw Object.assign(new Error('demo'), { code: 'demo' });
    if (!key()) { askKey(); throw Object.assign(new Error('合言葉が入っていません'), { code: 'no_key' }); }
    // text/plain にすると、ブラウザが事前確認（CORS preflight）をしない
    const res = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, app: APP, key: key(), ...body }) });
    const j = await res.json();
    if (!j.ok) {
      if (j.error === 'unauthorized') { localStorage.removeItem(KEYKEY); askKey(); }
      throw Object.assign(new Error(j.message || j.error), { code: j.error, data: j });
    }
    return j;
  }
  window.takadaCall = call;

  function askKey() {
    if (document.getElementById('keybox')) return;
    const show = () => {
      const d = document.createElement('div');
      d.id = 'keybox';
      d.style.cssText = 'position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.45);display:grid;place-items:center;padding:16px';
      d.innerHTML = '<form style="background:#fff;color:#111;border-radius:16px;padding:22px;max-width:420px;width:100%;font-family:\'Noto Sans JP\',sans-serif"><h2 style="margin:0 0 8px;font-size:20px">合言葉を入れてください</h2><p style="font-size:14px;color:#555;margin:0 0 12px">湯川から届いた合言葉です。この端末に一度入れれば、次からは不要です。</p><input name="k" autocomplete="off" style="width:100%;font-size:18px;padding:10px;border:1.5px solid #ccc;border-radius:10px;box-sizing:border-box" required><button style="margin-top:12px;width:100%;min-height:48px;border:0;border-radius:12px;background:#111;color:#fff;font:700 16px \'Noto Sans JP\'">はじめる</button></form>';
      d.querySelector('form').onsubmit = e => { e.preventDefault(); localStorage.setItem(KEYKEY, e.target.k.value.trim()); location.reload(); };
      document.body.appendChild(d);
    };
    document.body ? show() : addEventListener('DOMContentLoaded', show);
  }

  /* ---------- 画像を小さくして base64 に ---------- */
  async function toImage(blob) {
    const img = await createImageBitmap(blob);
    const s = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const data = c.toDataURL('image/jpeg', 0.85).split(',')[1];
    return { media_type: 'image/jpeg', data };
  }

  /* ---------- AI（ページ側からは window.claude.use('sample') で使う） ---------- */
  const sample = {
    async json(prompt, opts = {}) {
      const images = await Promise.all((opts.images || []).map(toImage));
      const j = await call('ai', { prompt, images });
      return j.result;
    },
    async limits() { return { images: true } },
  };

  /* ---------- 音声入力（ブラウザの音声認識。使えない端末ではマイクを出さない） ---------- */
  function dictation() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    let rec = null;
    const h = { p() {}, f() {}, s() {} };
    return {
      onPartial(f) { h.p = f }, onFinal(f) { h.f = f }, onState(f) { h.s = f },
      start() {
        return new Promise((resolve, reject) => {
          rec = new SR();
          rec.lang = 'ja-JP'; rec.interimResults = true; rec.continuous = true;
          rec.onstart = () => { h.s({ state: 'listening' }); resolve(); };
          rec.onresult = e => {
            let interim = '';
            for (let i = e.resultIndex; i < e.results.length; i++) {
              const r = e.results[i];
              if (r.isFinal) h.f({ text: r[0].transcript }); else interim += r[0].transcript;
            }
            if (interim) h.p({ text: interim });
          };
          rec.onerror = e => { h.s({ state: 'idle' }); if (e.error === 'not-allowed' || e.error === 'service-not-allowed') reject({ code: 'not_granted' }); };
          rec.onend = () => h.s({ state: 'idle' });
          try { rec.start(); } catch (err) { reject(err); }
        });
      },
      stop() { try { rec && rec.stop(); } catch (e) {} return Promise.resolve(); },
    };
  }

  window.claude = {
    use(name) {
      if (name === 'sample') return Promise.resolve(LIVE ? sample : null);
      if (name === 'dictation') return Promise.resolve(dictation());
      return Promise.resolve(null);
    },
  };

  /* AIが失敗したとき（本番では見本の結果に差し替えない） */
  window.aiFail = function (e) {
    const m = {
      no_key: '合言葉を入れてから、もう一度押してください。',
      limit: '今日のAIの利用回数の上限に達しました。明日またお試しください。',
      refusal: 'AIがこの内容の処理を断りました。言い回しを変えて試してください。',
      timeout: 'AIの応答に時間がかかりすぎました。もう一度押してください。',
      busy: 'AIが混み合っています。少し待ってからもう一度押してください。',
    }[e && e.code] || 'AIの呼び出しに失敗しました（' + ((e && e.message) || '通信エラー') + '）。もう一度押してください。';
    status(m, 'err');
    alert(m);
  };

  /* ---------- 保存と共有 ---------- */
  if (!LIVE) {
    addEventListener('DOMContentLoaded', () => status('デモモード：AIは見本の結果、データはこの端末だけに保存', 'warn'));
    return;
  }
  if (!key()) askKey();
  if (!SKEY) return;

  const origSet = Storage.prototype.setItem;
  let applying = false, timer = null, pushing = false, dirty = localStorage.getItem(SKEY + ':dirty') === '1';
  const localRev = () => +(localStorage.getItem(REVKEY) || 0);
  const setRaw = (k, v) => origSet.call(localStorage, k, v);

  Storage.prototype.setItem = function (k, v) {
    origSet.call(this, k, v);
    if (this === localStorage && k === SKEY && !applying) {
      dirty = true; setRaw(SKEY + ':dirty', '1');
      status('保存しています…', 'busy');
      clearTimeout(timer); timer = setTimeout(push, 800);
    }
  };

  function applyServer(rev, json, msg) {
    applying = true;
    setRaw(SKEY, json); setRaw(REVKEY, String(rev)); setRaw(SKEY + ':dirty', '0');
    if (msg) sessionStorage.setItem('takada-msg', msg);
    location.reload();
  }

  async function push() {
    if (pushing) { clearTimeout(timer); timer = setTimeout(push, 800); return; }
    pushing = true;
    const json = localStorage.getItem(SKEY);
    try {
      const j = await call('save', { base: localRev(), json });
      setRaw(REVKEY, String(j.rev));
      if (localStorage.getItem(SKEY) === json) { dirty = false; setRaw(SKEY + ':dirty', '0'); }
      status('保存しました ✓', 'ok');
    } catch (e) {
      if (e.code === 'conflict') {
        applyServer(e.data.rev, e.data.json, '同じ時間に別の人が更新していたため、最新の内容を読み込み直しました。直前に入れた内容が入っているか確かめてください。');
      } else {
        status('保存できていません（通信を確認中）。このまま閉じずにお待ちください', 'err');
        clearTimeout(timer); timer = setTimeout(push, 15000);
      }
    } finally { pushing = false; }
  }

  async function pull() {
    if (dirty) { push(); return; }
    try {
      const j = await call('load', {});
      if (j.rev > localRev() && j.json && j.json !== localStorage.getItem(SKEY)) applyServer(j.rev, j.json);
      else setRaw(REVKEY, String(Math.max(j.rev, 0)));
    } catch (e) { if (e.code !== 'no_key') status('最新の内容を読み込めませんでした（通信）', 'warn'); }
  }

  addEventListener('DOMContentLoaded', () => {
    const m = sessionStorage.getItem('takada-msg');
    if (m) { sessionStorage.removeItem('takada-msg'); status(m, 'warn'); }
    pull();
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pull(); });
  addEventListener('beforeunload', e => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });
})();
