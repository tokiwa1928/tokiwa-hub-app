// 速い中継（Cloudflare Workers）── FAST-5 ／ HUBDB-1（11/21）: Hub のデータ（D1）からも返す
//   Hub の受注入力（tools/fm-juchu-hub.html）から fm-bridge.js 経由で呼ばれる。
//   Apps Script の中継と同じ呼び方（POST JSON { action, idToken, ... }）・同じ返事（{ ok, user, data } / { ok:false, error }）。
//   受けるのは FileMaker を「読む」だけ: 画面_読み込み（軽く）・画面_recordIdで読む。それ以外は { ok:false, fallback:true } を返し、画面は Apps Script へ回す。

import { 行にする, 列名, UPSERT, 配る列, 日付数 } from './rows.js';

const mem = { idTok: null, idTokAt: 0, session: null, sessionAt: 0, fields: null, fieldsAt: 0, users: new Map() };

export default {
  async fetch(request, env, ctx) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    // VIEWKEY-1（12/1）: 開発が本物のデータで画面を確かめるための「見るだけの鍵」を Hub（Apps Script）へ取り次ぐ。
    //   鍵はヘッダー x-hub-view-key で届く（Claude の環境の安全な入力画面に入れたものを、環境が付ける）。ここでは持たない・確かめない。
    //   通すかどうか・読む操作に限ることは Hub 側（36_view_key.js）が決める。
    if (new URL(request.url).pathname === '/hubview') {
      const vk = request.headers.get('x-hub-view-key') || '';
      if (!vk) return json({ success: false, error: 'view_key_missing' }, 401);
      let body = {};
      if (request.method === 'POST') { try { body = JSON.parse(await request.text() || '{}'); } catch (e) { return json({ success: false, error: 'invalid_json' }, 400); } }
      else new URL(request.url).searchParams.forEach((v, k) => { body[k] = v; });
      delete body.idToken; delete body.accessToken; delete body.apiKey; body.viewKey = vk;
      const hub = env.HUB_URL || 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec';
      const r = await fetch(hub + '?action=' + encodeURIComponent(String(body.action || '')), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' });
      return new Response(await r.text(), { status: 200, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (request.method === 'GET') return json({ ok: true, who: 'tokiwa-fm-fast', actions: ['画面_読み込み', '画面_recordIdで読む'].concat(env.DB ? D1の操作 : []), d1: !!env.DB, t: new Date().toISOString() });
    let req = {};
    try { req = JSON.parse(await request.text() || '{}'); } catch (e) { return json({ ok: false, error: '中身が JSON ではありません' }, 400); }
    const t0 = Date.now();
    try {
      // VIEWKEY-2（12/2 本多さん「FileMaker の伝票も見られたほうがいい」）: 見るだけの鍵では、読む操作だけ通す
      const vk = request.headers.get('x-hub-view-key') || '';
      const who = (vk && !req.idToken) ? await 鍵で見る(vk, req, env) : await authorize(req, env);
      const tAuth = Date.now() - t0;
      let data;
      if (env.DB && D1の操作.indexOf(req.action) >= 0) {   // HUBDB-1
        const out = await D1で(env, req, who);
        if (out && out.fallback) return json({ ok: false, fallback: true, error: out.error || 'fallback' });
        if (out && out.生) return new Response('{"ok":true,"user":' + JSON.stringify(who.email) + ',"data":' + out.生 + '}', { headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
        return json({ ok: true, user: who.email, data: out });
      }
      if (req.action === '画面_読み込み') data = await 画面_読み込み(env, String(req['番号'] || ''), req['軽く'] === true || req['軽く'] === 'true');
      else if (req.action === '画面_recordIdで読む') data = await 画面_recordIdで読む(env, String(req.recordId || ''));
      else return json({ ok: false, fallback: true, error: 'この中継では受けない操作です: ' + req.action });
      if (data && data.fallback) return json({ ok: false, fallback: true, error: data.error || 'fallback' });
      data.計時 = Object.assign({}, data.計時 || {}, { 認証: tAuth, 中継合計: Date.now() - t0, 速い中継: true });
      return json({ ok: true, user: who.email, data });
    } catch (e) {
      const msg = String((e && e.message) || e);
      return json({ ok: false, error: msg, fallback: /^FB:/.test(msg) ? true : undefined });
    }
  }
};

// ------------------------------------------------------------ 見るだけの鍵（VIEWKEY-2）
//   鍵が合っているかは Hub（Apps Script の hubViewCheck）に聞く。合っていたら 10 分おぼえる。書く操作（D1_更新 など）は通さない。
const 鍵で読める = ['画面_読み込み', '画面_recordIdで読む', '写し_索引を配る', '写し_差分', '画面_一覧', '写し_一覧', '写し_読み込み', 'D1_状態'];
async function 鍵で見る(vk, req, env) {
  if (鍵で読める.indexOf(req.action) < 0) throw new Error('見るだけの鍵ではできない操作です: ' + req.action);
  const key = 'vk:' + await sha256(vk), hit = mem.users.get(key);
  if (hit && hit.exp > Date.now()) return hit;
  const hub = env.HUB_URL || 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec';
  const r = await fetch(hub + '?action=hubViewCheck', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'hubViewCheck', viewKey: vk }), redirect: 'follow' });
  const j = await r.json().catch(() => ({}));
  if (!j || !j.success || !j.view) throw new Error('見るだけの鍵が違うか、止められています');
  const who = { email: 'view-key', exp: Date.now() + 10 * 60 * 1000 };
  mem.users.set(key, who);
  return who;
}

// ------------------------------------------------------------ 誰が呼んだか（Apps Script の authorize_ と同じ判定）
async function authorize(req, env) {
  const domains = String(env.ALLOWED_DOMAIN || 'tokiwap-group.com,tokiwap.co.jp').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  // BOXLOGIN-1（12/12）: Box でログインした人の通行証。Hub（会社 GAS）に確かめてもらう
  if (req.hubSession && !req.idToken) {
    const hk = 'hs:' + await sha256(String(req.hubSession)), h0 = mem.users.get(hk);
    if (h0 && h0.exp > Date.now()) return h0;
    const hub = env.HUB_URL || 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec';
    const r = await fetch(hub + '?action=hubSessionCheck', { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action: 'hubSessionCheck', hubSession: req.hubSession }), redirect: 'follow' });
    const j = await r.json().catch(() => ({}));
    if (!j || !j.success || !j.email) throw new Error('サインインが必要です（Box のログインが切れました）');
    const who = { email: String(j.email).toLowerCase(), exp: Math.min(Number(j.exp || 0), Date.now() + 30 * 60 * 1000) };
    mem.users.set(hk, who);
    return who;
  }
  if (!req.idToken) throw new Error('サインインが必要です');
  if (String(env.GOOGLE_LOGIN || '').toLowerCase() !== 'on') throw new Error('サインインが必要です（Box でログインしてください）');   // BOXONLY-1: Hub に入るのは Box だけ
  const key = await sha256(String(req.idToken));
  const hit = mem.users.get(key);
  if (hit && hit.exp > Date.now()) return hit;
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(req.idToken));
  const info = await r.json().catch(() => ({}));
  if (!r.ok || info.error) throw new Error('サインインを確認できませんでした');
  const email = String(info.email || '').toLowerCase();
  if (info.email_verified !== true && info.email_verified !== 'true') throw new Error('メールアドレスが確認されていません');
  if (env.WEB_CLIENT_ID && String(info.aud || '') !== env.WEB_CLIENT_ID) throw new Error('この画面あてのサインインではありません');
  const at = email.lastIndexOf('@');
  if (at < 0 || domains.indexOf(email.slice(at + 1)) < 0) throw new Error('社内のアカウントでサインインしてください');
  const who = { email, exp: Math.min(Number(info.exp || 0) * 1000, Date.now() + 50 * 60 * 1000) };
  if (mem.users.size > 500) mem.users.clear();
  mem.users.set(key, who);
  return who;
}
async function sha256(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return Array.from(new Uint8Array(b)).map(x => x.toString(16).padStart(2, '0')).join(''); }

// ------------------------------------------------------------ FileMaker Data API（Apps Script の fmIdToken_ / fmSession_ / fmCall_ と同じ）
function base(env) { return 'https://' + env.FM_HOST + '/fmi/data/vLatest/databases/' + encodeURIComponent(env.FM_DB); }
async function fmIdToken(env) {
  if (mem.idTok && Date.now() - mem.idTokAt < 55 * 60 * 1000) return mem.idTok;
  if (!env.FM_REFRESH_TOKEN) throw new Error('FM_REFRESH_TOKEN が設定されていません（GitHub の secret）');
  const r = await fetch(env.COGNITO, { method: 'POST', headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
    body: JSON.stringify({ AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: env.CLIENT_ID, AuthParameters: { REFRESH_TOKEN: env.FM_REFRESH_TOKEN } }) });
  if (!r.ok) throw new Error('Claris のトークンを更新できません（更新トークンの入れ直しが要ります）: ' + (await r.text()).slice(0, 200));
  const j = await r.json(); mem.idTok = j.AuthenticationResult.IdToken; mem.idTokAt = Date.now(); return mem.idTok;
}
async function fmSession(env) {
  if (mem.session && Date.now() - mem.sessionAt < 13 * 60 * 1000) return mem.session;
  const r = await fetch(base(env) + '/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'FMID ' + await fmIdToken(env) }, body: '{}' });
  const body = await r.json().catch(() => ({})); const msg = (body.messages || [{}])[0];
  if (msg.code !== '0') { if (msg.code === '212' || msg.code === '213') { mem.idTok = null; } throw new Error('FileMaker に接続できません (' + msg.code + ') ' + msg.message); }
  mem.session = body.response.token; mem.sessionAt = Date.now(); return mem.session;
}
async function fmCall(env, path, method, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const opt = { method: method || 'GET', headers: { Authorization: 'Bearer ' + await fmSession(env) } };
    if (payload !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(payload); }
    const r = await fetch(base(env) + path, opt); const body = await r.json().catch(() => ({})); const msg = (body.messages || [{}])[0];
    if (msg.code === '952' && attempt === 0) { mem.session = null; continue; }
    return { code: msg.code, message: msg.message, response: body.response || {} };
  }
}
async function find(env, layout, query, limit) {
  const r = await fmCall(env, '/layouts/' + encodeURIComponent(layout) + '/_find', 'POST', { query, limit: String(limit || 20), offset: '1' });
  if (r.code === '401') return { total: 0, records: [] };
  if (r.code !== '0') throw new Error('検索に失敗 (' + r.code + ') ' + r.message);
  return { total: (r.response.dataInfo || {}).foundCount || 0, records: (r.response.data || []).map(d => ({ recordId: d.recordId, modId: d.modId, fields: d.fieldData })) };
}
async function fieldInfo(env, layout) {
  if (mem.fields && Date.now() - mem.fieldsAt < 30 * 60 * 1000) return mem.fields;
  const r = await fmCall(env, '/layouts/' + encodeURIComponent(layout));
  if (r.code !== '0') throw new Error('項目一覧を取れません (' + r.code + ') ' + r.message);
  const writable = [], readonly = [];
  (r.response.fieldMetaData || []).forEach(f => { if (f.result === 'container') return; (f.type === 'calculation' || f.type === 'summary' ? readonly : writable).push(f.name); });
  mem.fields = { layout, writable, readonly }; mem.fieldsAt = Date.now(); return mem.fields;
}

// ------------------------------------------------------------ 画面
const Hub番号か = no => /^P\d{3,}-(YM|M)\d{2,}$/i.test(String(no || '').trim());
const HubP番号か = id => /^P\d{3,}$/i.test(String(id || '').trim());

async function 画面_読み込み(env, 番号, 軽く) {
  番号 = String(番号 || '').trim();
  if (!番号) throw new Error('番号を入れてください');
  if (Hub番号か(番号) || HubP番号か(番号)) return { fallback: true, error: 'Hub の見積は Apps Script で' };
  if (!軽く) return { fallback: true, error: '軽く=true 以外は Apps Script で' };
  const lay = env.LAYOUT, t = Date.now();
  let rows = await find(env, lay, [{ '伝票番号': '==' + 番号 }], 1);
  if (!rows.records.length) rows = await find(env, lay, [{ '見積番号': '==' + 番号 }], 1);
  const t伝票 = Date.now() - t; const rec = rows.records[0] || null;
  const tf = Date.now(); const wr = (await fieldInfo(env, lay)).writable; const t項目 = Date.now() - tf;
  return { ok: true, writable: wr, record: rec, 付属で: true, 参考: null, 差分: [], 前段階: null, 前段階差分: [], 前回原価: null, 履歴: [], 計時: { 伝票検索: t伝票, 項目一覧: t項目 } };
}
async function 画面_recordIdで読む(env, recordId) {
  if (/^hub:/i.test(recordId) || /^no:/.test(recordId) || !/^\d+$/.test(recordId)) return { fallback: true, error: 'Apps Script で' };
  const lay = env.LAYOUT, t = Date.now();
  const r = await fmCall(env, '/layouts/' + encodeURIComponent(lay) + '/records/' + recordId);
  if (r.code !== '0') throw new Error('読み込みに失敗 (' + r.code + ') ' + r.message);
  const d = (r.response.data || [])[0]; if (!d) throw new Error('レコードが見つかりません');
  const t伝票 = Date.now() - t;
  return { ok: true, writable: (await fieldInfo(env, lay)).writable, record: { recordId: d.recordId, modId: d.modId, fields: d.fieldData }, 付属で: true, 履歴: [], 計時: { 伝票検索: t伝票 } };
}

// ============================================================ HUBDB-1: Hub のデータ（Cloudflare D1）から返す
//   取り込みは GitHub Actions「Hub DB 同期」（tools/fm-fast/sync.mjs）。10 分おきの差分＋保存直後の D1_更新 で新しくなる。
//   返り値は Apps Script の中継（写し_索引を配る・写し_差分・画面_一覧・写し_一覧・写し_読み込み）と同じ形。
const D1の操作 = ['写し_索引を配る', '写し_差分', '画面_一覧', '写し_一覧', '写し_読み込み', 'D1_更新', 'D1_状態', '製造_重なり'];

async function D1で(env, req, who) {
  const db = env.DB, t0 = Date.now();
  if (req.action === 'D1_状態') {
    const n = await db.prepare('SELECT COUNT(*) AS n, MAX(synced_at) AS last FROM juchu').first();
    const logs = await db.prepare('SELECT * FROM sync_log ORDER BY at DESC LIMIT 5').all();
    const idx = await db.prepare("SELECT made, COUNT(*) AS parts FROM blob WHERE name='index' GROUP BY made").first();
    return { ok: true, 件数: n && n.n, 最後の書き込み: n && n.last, 索引: idx, 記録: logs.results };
  }
  // KASANARI-1（12/12 本多さん「個々の時間の積み上げではなく、実績ベースの推論で。通し数・工程数・数量で重なりを見て、ずらして内製を増やす」）
  //   受注を 1 件 1 行の小さな形にして返す（全項目は重いので D1 の中で数える）。まだ納品していないもの＋過去 1 年の納品済み（実績の線を出すため）
  if (req.action === '製造_重なり') {
    const x = new Date(Date.now() + 9 * 3600 * 1000 - 400 * 86400000);
    const from = Number(x.getUTCFullYear() + String(x.getUTCMonth() + 1).padStart(2, '0') + String(x.getUTCDate()).padStart(2, '0'));
    // 全項目の JSON は重いので、要る項目だけを D1 の中で取り出す（Worker の CPU を使わない）
    const 頭 = ['伝票番号', '得意先コード', 'ユーザー名', '製品名', '品種', '起票日', '納期', '納品日', 'ロット契約単位', '合計数1', '外注コード', '製本加工'];
    const 部 = []; for (let i = 0; i <= 9; i++) 部.push('実用数' + i, '色数' + i, '色MAX' + i, '紙質' + i, 'サイズ' + i, '横ミシン' + i, '縦ミシン' + i, 'ファイル穴' + i);
    const 全 = 頭.concat(部);
    const sel = 全.map((c, k) => "json_extract(fields, '$.\"" + c + "\"') AS c" + k).join(', ');
    const r = await db.prepare("SELECT " + sel + " FROM juchu WHERE kihyo_n >= ? AND (kubun = '受注' OR kubun IS NULL OR kubun = '') AND fields NOT LIKE '%_大きすぎ%'").bind(from).all();
    const n = v => { const k = Number(String(v == null ? '' : v).replace(/[,，\s]/g, '')); return isFinite(k) ? k : 0; };
    const 有 = v => { v = String(v == null ? '' : v).trim(); return !!v && v !== '0' && v !== '無' && v !== 'なし'; };
    const 列 = ['伝票番号', '得意先コード', 'ユーザー名', '製品名', '品種', '起票日', '納期', '納品日', '数量', '通し', '版', '工程', '外注', '紙'];
    const 行 = [];
    for (const row of (r.results || [])) {
      const f = {}; 全.forEach((c, k) => { f[c] = row['c' + k]; });
      let 通し = 0, 版 = 0, 工程 = 0; const 紙 = [];
      for (let i = 0; i <= 9; i++) {
        const 実 = n(f['実用数' + i]), 色 = n(f['色数' + i]), 色裏 = n(f['色MAX' + i]), 紙質 = String(f['紙質' + i] || '').trim();
        if (!(実 || 色 || 紙質)) continue;
        通し += 実; 版 += 色 + 色裏; 工程 += 1;   // パーツ 1 つ＝印刷 1 工程
        ['横ミシン', '縦ミシン', 'ファイル穴'].forEach(c => { if (有(f[c + i])) 工程 += 1; });
        if (紙質) 紙.push(紙質 + (f['サイズ' + i] ? ' ' + String(f['サイズ' + i]).split(/\r|\n/)[0] : ''));
      }
      if (有(f['製本加工'])) 工程 += 1;
      行.push([f['伝票番号'] || '', f['得意先コード'] || '', f['ユーザー名'] || '', f['製品名'] || '', f['品種'] || '', f['起票日'] || '', f['納期'] || '', f['納品日'] || '',
        n(f['ロット契約単位']) || n(f['合計数1']), 通し, 版, 工程, 有(f['外注コード']) ? 1 : 0, 紙.slice(0, 3).join(' / ')]);
    }
    return { ok: true, 源: 'D1', 列, 行, 件数: 行.length, ミリ秒: Date.now() - t0 };
  }
  if (req.action === '写し_索引を配る') {
    const r = await db.prepare("SELECT data FROM blob WHERE name='index' ORDER BY part").all();
    if (!r.results || !r.results.length) return { fallback: true, error: 'D1 の索引がまだありません' };
    return { 生: r.results.map(x => x.data).join('') };
  }
  if (req.action === '写し_差分') {
    const d = /^\d\d\/\d\d\/\d{4}$/.test(String(req['日付'] || '')) ? String(req['日付']) : null;
    const 以降 = d || (() => { const x = new Date(Date.now() - 15 * 3600 * 1000); return String(x.getUTCMonth() + 1).padStart(2, '0') + '/' + String(x.getUTCDate()).padStart(2, '0') + '/' + x.getUTCFullYear(); })();
    const r = await db.prepare('SELECT idx FROM juchu WHERE shusei_n >= ? ORDER BY recordId').bind(日付数(以降)).all();
    const rows = (r.results || []).map(x => x.idx);
    return { 生: '{"ok":true,"列":' + JSON.stringify(配る列) + ',"行":[' + rows.join(',') + '],"件数":' + rows.length + ',"以降":' + JSON.stringify(以降) + ',"取った":' + JSON.stringify(new Date().toISOString()) + ',"源":"D1"}' };
  }
  if (req.action === '画面_一覧' || req.action === '写し_一覧') {
    const c = req['条件'] || {};
    let 件数 = Number(c['件数'] || 50); if (!(件数 > 0)) 件数 = 50; if (件数 > 200) 件数 = 200;
    let kw = String(c['キーワード'] || '').trim(), 番号 = String(c['伝票番号'] || '').trim();
    const cust = String(c['得意先コード'] || '').trim(), 段階 = String(c['段階'] || '').trim();
    let 日数 = Number(c['日数']); if (isNaN(日数)) 日数 = 90;
    if (!番号 && /^[a-zA-Z]\d{3,}$/.test(kw)) { 番号 = kw; kw = ''; }
    const w = [], b = [];
    if (番号) { w.push('denpyo LIKE ?'); b.push(番号 + '%'); }
    if (kw) { w.push('seihin LIKE ?'); b.push('%' + kw + '%'); }
    if (cust) { w.push('tokui = ?'); b.push(cust); }
    if (段階) { w.push('kubun = ?'); b.push(段階); }
    if (!w.length && !(日数 > 0)) 日数 = 90;
    if (日数 > 0) { const x = new Date(Date.now() + 9 * 3600 * 1000 - 日数 * 86400000); w.push('kihyo_n >= ?'); b.push(Number(x.getUTCFullYear() + String(x.getUTCMonth() + 1).padStart(2, '0') + String(x.getUTCDate()).padStart(2, '0'))); }
    const where = w.length ? ' WHERE ' + w.join(' AND ') : '';
    const order = 番号 ? ' ORDER BY denpyo ASC' : ' ORDER BY kihyo_n DESC, recordId DESC';
    const [rows, cnt] = await db.batch([db.prepare('SELECT ichiran FROM juchu' + where + order + ' LIMIT ' + 件数).bind(...b), db.prepare('SELECT COUNT(*) AS n FROM juchu' + where).bind(...b)]);
    const list = (rows.results || []).map(x => x.ichiran);
    return { 生: '{"ok":true,"件数":' + list.length + ',"全体":' + ((cnt.results[0] || {}).n || 0) + ',"日数":' + 日数 + ',"ミリ秒":' + (Date.now() - t0) + ',"源":"D1","行":[' + list.join(',') + ']}' };
  }
  if (req.action === '写し_読み込み') {
    const 番号 = String(req['番号'] || '').trim(); if (!番号) throw new Error('番号を入れてください');
    const r = await db.prepare('SELECT recordId, modId, fields, anken_id FROM juchu WHERE denpyo = ? OR mitsumori = ? LIMIT 1').bind(番号, 番号).first();
    if (!r) return { ok: true, record: null, 履歴: [], 源: 'D1' };
    if (/_大きすぎ/.test(r.fields)) return { fallback: true, error: '大きい伝票は Apps Script で' };
    let 履歴 = [];
    if (r.anken_id) {
      const h = await db.prepare('SELECT recordId, kubun, denpyo, mitsumori, kihyo, kihyo_n, ichiran FROM juchu WHERE anken_id = ? ORDER BY kihyo_n, recordId').bind(r.anken_id).all();
      履歴 = (h.results || []).map(x => { const o = JSON.parse(x.ichiran || '{}'); return { recordId: String(x.recordId), 区分: x.kubun || '（従来の受注）', 番号: x.mitsumori || x.denpyo || '', 起票日: x.kihyo || '', 合計金額: o['合計金額'], 売価金額: o['売価金額'] }; });
    }
    return { 生: '{"ok":true,"writable":[],"源":"D1","record":{"recordId":' + JSON.stringify(String(r.recordId)) + ',"modId":' + JSON.stringify(String(r.modId)) + ',"fields":' + r.fields + '},"履歴":' + JSON.stringify(履歴) + '}' };
  }
  if (req.action === 'D1_更新') {   // 画面が保存した直後に呼ぶ: FileMaker から 1 件読み直して D1 へ
    const ids = [].concat(req.recordId || req['recordIds'] || []).map(String).filter(x => /^\d+$/.test(x)).slice(0, 20);
    const 番号 = String(req['番号'] || '').trim();
    const recs = [];
    for (const id of ids) {
      const r = await fmCall(env, '/layouts/' + encodeURIComponent(env.LAYOUT) + '/records/' + id);
      if (r.code === '0' && r.response.data && r.response.data[0]) { const d = r.response.data[0]; recs.push({ recordId: d.recordId, modId: d.modId, fields: d.fieldData }); }
      else if (r.code === '101') await db.prepare('DELETE FROM juchu WHERE recordId = ?').bind(Number(id)).run();   // 消された伝票
    }
    if (番号) { const f = await find(env, env.LAYOUT, [{ '伝票番号': '==' + 番号 }], 5); recs.push(...f.records); }
    if (recs.length) await db.batch(recs.map(rec => { const row = 行にする(rec); return db.prepare(UPSERT).bind(...列名.map(c => row[c])); }));
    return { ok: true, 更新: recs.length };
  }
  return { fallback: true, error: '知らない操作' };
}
