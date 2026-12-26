/**
 * FileMaker 中継（Tokiwa Hub → FileMaker Cloud Data API）
 *
 *   Hub の画面から FileMaker のデータを直接読み書きするための中継。
 *   データベースを二重に持たないので、同期ズレも二重更新の衝突も起きない。
 *
 *   Hub（ブラウザ）→ ここ（GAS）→ FileMaker Cloud Data API → トキワ印刷DB
 *
 * 安全のための決まりごと
 *   ・Google のサインインを必須にする。@tokiwap-group.com 以外は全部拒否する
 *   ・書き込めるのは「入力可の項目」だけ。計算フィールドと伝票番号は書けない
 *   ・書き込みには必ず modId を付ける。誰かが先に更新していたら FileMaker が弾く
 *   ・Claris の更新トークンはスクリプトプロパティに置く。コードには書かない
 *
 * スクリプトプロパティ（設置時に入れる）
 *   FM_REFRESH_TOKEN  Claris ID の更新トークン（有効1年）
 *   ALLOWED_DOMAIN    許すドメイン。複数あればカンマ区切り
 *                     例: tokiwap-group.com,tokiwap.co.jp
 *   LOG_SHEET_ID      （任意）書き込み記録を残すスプレッドシート
 *   WEB_CLIENT_ID     Hub のページから呼ぶときの Google OAuth クライアントID
 *                     （秘密ではない。入れておくと他サイト発行のトークンを弾ける）
 *   DEV_KEY           （任意）開発中だけ使う抜け道。実運用前に必ず消す
 */

var FM_HOST   = 'tokiwa.account.filemaker-cloud.com';
var FM_DB     = 'トキワ印刷DB';
var COGNITO   = 'https://cognito-idp.us-west-2.amazonaws.com/';
var CLIENT_ID = '4l9rvl4mv5es1eep1qe97cautn';

var LAYOUTS = {          // Hub の画面 → FileMaker のレイアウト
  juchu: 'Hub受注'
};

/**
 * 段階を写すときに使うレイアウト。
 *
 *   Hub受注（262項目）は「画面が使う項目」であって、金額を動かす入力を
 *   全部は含んでいない（箱数などが無く、写すと梱包代・配送代・印刷代が消えた）。
 *   複製用は 受注データ の入力項目 597 をすべて載せ、計算は1つも載せていない。
 *   計算が無いので速く（1件 0.17秒）、写しても取りこぼしが起きない。
 */
var COPY_LAYOUT = 'Hub受注_複製用';

var NEVER_WRITE = [];   // 計算フィールドは自動で除外される

/**
 * 段階と番号の決まりごと
 *
 *   新規レコードを作ると no が a108193 のように自動採番される。
 *   それをそのまま案件番号にする（既存の「受注データ新規作成」が
 *   伝票番号 = no としているのと同じ考え方）。
 *
 *     案件ID     a108193
 *     予算見積    見積番号 = a108193-YM01、2件目は -YM02
 *     見積       見積番号 = a108193-M01、 2件目は -M02
 *     受注       伝票番号 = a108193（＝案件ID。今までと同じ形）
 *     失注       番号はそのまま、案件区分だけ変える
 *
 *   見積レコードの no は空にする。受注化したときに
 *   「伝票番号 = no = 案件ID」という今までの形を保てるようにするため。
 *
 *   分割納品で既に使われている -A / -B とはぶつからない記号を選んである。
 */
var 段階 = {
  '予算見積': { 記号: 'YM', 欄: '見積番号' },
  '見積':    { 記号: 'M',  欄: '見積番号' },
  '受注':    { 記号: '',   欄: '伝票番号' },
  '失注':    { 記号: '',   欄: '' }
};

/** 見積は既存業務に出さない。伝票作成区分・納品書作成区分をこう置く */
var 段階の初期値 = {
  '予算見積': { '伝票作成区分': '予算見積', 'no': '' },
  '見積':    { '伝票作成区分': '見積',    'no': '' },
  '受注':    {},
  '失注':    { '伝票作成区分': '失注' }
};

var BASE = 'https://' + FM_HOST + '/fmi/data/vLatest/databases/' + encodeURIComponent(FM_DB);


// ------------------------------------------------------------------ 入口

function doPost(e) {
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    // SEIZO-7: 製造指示書の QR 確認は誰でも（返すのは「最新かどうか」と回数・日時だけ。伝票の中身は返さない）
    if (req.action === '指示書_確認') return json_({ ok: true, user: 'public', data: 指示書_確認(req['伝票番号'], req['記録id'], req['kind']) });
    // MENZUKE-1: 面付ツール（関連会社へ公開）。社内ドメインの確認は通さず、menzuke.js が「登録してある人か」を自分で確かめる。FileMaker にはさわらない
    if (/^面付_/.test(String(req.action || ''))) return json_({ ok: true, user: '', data: 面付_入口_(req) });
    var who = authorize_(req);
    いま呼んでいる人 = who;              // 画面_* が Session を使わずに済むように
    try {
      var out = handle_(req.action, req, who);
    } finally {
      いま呼んでいる人 = null;
    }
    return json_({ ok: true, user: who.email, data: out });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/**
 * 画面を配信する。
 *   ここから配ると、社内アカウントでないとページ自体が開けない。
 *   合鍵も OAuth クライアントIDも要らず、CORS の問題も起きない。
 */
function doGet(e) {
  var screen = (e && e.parameter && e.parameter.screen) || 'juchu';
  var file = { juchu: 'juchu' }[screen];
  if (!file) return json_({ ok: true, note: '知らない画面です: ' + screen });

  var html = HtmlService.createHtmlOutputFromFile(file).getContent();

  // ?no=a108193 のように番号を渡せる。
  // HtmlService の画面は入れ子の枠で動くので、ページ側からは URL が見えない。
  // だから中に書き込んでおく。
  var no = (e && e.parameter && e.parameter.no) || '';
  if (no) {
    html += '\n<script>window.FM初期番号 = '
          + JSON.stringify(String(no)) + ';<\/script>';
  }

  return HtmlService.createHtmlOutput(html)
    .setTitle('受注入力（FileMaker）')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}


// ------------------------------------------------ 画面から呼ばれるもの

/** いま開いている人。組織内配信なので取得できる */
var いま呼んでいる人 = null;   // doPost が authorize_ の結果を入れる。1リクエストのあいだだけ

function 画面_利用者_() {
  if (いま呼んでいる人) return いま呼んでいる人;   // Hub のページから fetch で来た場合
  var mail = '';
  try { mail = Session.getActiveUser().getEmail() || ''; } catch (err) {}
  if (!mail) throw new Error('サインイン情報を取得できません。'
                             + '社内の Google アカウントで開いてください。');
  return { email: mail };
}

/** 一覧に出す列。ここに無いものは返さない（1件あたりを軽くするため） */
var 一覧の列 = [
  '伝票番号', '見積番号', '案件区分', '案件ID', '起票日', '納品日', '納品書番号',
  '得意先コード', 'ユーザー名', '担当者コード', '製品名', '品種',
  '合計数1', '単位', '売価単価', '売価金額', '合計金額', '注残数', '注文書No', 'ロット契約単位',   // LOT-1: 数量＝ロット契約単位
  '納期'   // NOUKI-KUBUN: 案件管理表に納期の列を出す
];

/** FileMaker の日付は MM/DD/YYYY で渡す */
function 日付_(d) {
  function z(n) { return (n < 10 ? '0' : '') + n; }
  return z(d.getMonth() + 1) + '/' + z(d.getDate()) + '/' + d.getFullYear();
}

/**
 * 条件で探して一覧を返す。
 *   { キーワード, 得意先コード, 段階, 日数, 件数 }
 *   ・キーワードは製品名の部分一致
 *   ・段階は 案件区分（予算見積/見積/受注/失注）。空なら全部
 *   ・日数は起票日の遡り。0 は「すべて」
 *
 * 【速さの話】遅いのはレイアウトの重さではなく「並べ替える件数」。実測:
 *     条件なし（73,578件）45秒 ／ 品名で2,124件 1.2秒 ／ 得意先で6件 0.36秒
 *   なので、絞り込みが何も無いときは起票日で区切って件数を減らす。
 */
function 画面_一覧(条件) {
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  条件 = 条件 || {};

  var 件数 = Number(条件['件数'] || 50);
  if (!(件数 > 0)) 件数 = 50;
  if (件数 > 200) 件数 = 200;   // 1件が重いので上限を切る

  var q = {};
  var キーワード = String(条件['キーワード'] || '').trim();
  var 得意先 = String(条件['得意先コード'] || '').trim();
  var 段階 = String(条件['段階'] || '').trim();
  var 日数 = Number(条件['日数']);
  if (isNaN(日数)) 日数 = 90;

  // a10000 のような番号を入れたら、伝票番号の前方一致で探す（品名ではなく）
  var 番号 = String(条件['伝票番号'] || '').trim();
  if (!番号 && /^[a-zA-Z]\d{3,}$/.test(キーワード)) { 番号 = キーワード; キーワード = ''; }
  if (番号)      q['伝票番号'] = 番号 + '*';
  if (キーワード) q['製品名'] = '*' + キーワード + '*';
  if (得意先)    q['得意先コード'] = '==' + 得意先;
  if (段階)      q['案件区分'] = '==' + 段階;

  // 何も絞られていないのに全件を並べ替えると45秒かかる。既定で直近3か月に区切る
  if (!Object.keys(q).length && !(日数 > 0)) 日数 = 90;
  if (日数 > 0) {
    var から = new Date();
    から.setDate(から.getDate() - 日数);
    q['起票日'] = '>=' + 日付_(から);
  }

  var sort = [{ fieldName: 番号 ? '伝票番号' : '起票日', sortOrder: 番号 ? 'ascend' : 'descend' }];
  var t0 = new Date();
  var rows = find_(lay, [q], 件数, 1, sort);

  return {
    ok: true,
    user: who.email,
    件数: rows.records.length,
    全体: rows.total,
    日数: 日数,
    ミリ秒: new Date() - t0,
    行: rows.records.map(function (r) {
      var o = { recordId: r.recordId };
      一覧の列.forEach(function (c) {
        if (r.fields[c] !== undefined) o[c] = r.fields[c];
      });
      return o;
    })
  };
}

/**
 * 番号で1件読む。伝票番号でも見積番号でも引ける。
 * 同じ案件の他の段階も一緒に返す（画面上部の履歴に出すため）。
 */
function 画面_読み込み(番号, 軽く) {
  var who = 画面_利用者_(); var t0 = Date.now();
  var lay = LAYOUTS.juchu;
  番号 = String(番号 || '').trim();
  if (!番号) throw new Error('番号を入れてください');
  if (Hub番号か_(番号) || HubP番号か_(番号)) return 見積_読み込み_(番号);   // HUBMITSU-1: Hub の見積（P0042-M01 ／ P0042 は一番新しい段階）

  var rows = find_(lay, [{ '伝票番号': '==' + 番号 }], 1, 1, null);
  if (!rows.records.length) rows = find_(lay, [{ '見積番号': '==' + 番号 }], 1, 1, null);
  var t伝票 = Date.now() - t0;
  var rec = rows.records[0] || null;
  var 足し = 軽く ? null : 案件の付け足し_(lay, rec);   // FAST-4: 画面からは 軽く=true（付け足しは 画面_付属 で）
  var 足し2 = 足し || { 参考: null, 差分: [], 前段階: null, 前段階差分: [], 前回原価: null, 履歴: [], 計時: {} };
  var tf = Date.now(); var wr = fieldInfo_(lay).writable; 足し2.計時.項目一覧 = Date.now() - tf; 足し2.計時.伝票検索 = t伝票; 足し2.計時.中継合計 = Date.now() - t0;
  return {
    ok: true,
    user: who.email,
    writable: wr,
    record: rec,
    付属で: !!軽く,   // FAST-4: 参考・前段階・前回原価・履歴は 画面_付属 で届く
    参考: 足し2.参考,
    差分: 足し2.差分,
    前段階: 足し2.前段階,
    前段階差分: 足し2.前段階差分,
    前回原価: 足し2.前回原価,
    履歴: 足し2.履歴,
    計時: 足し2.計時
  };
}

/** FAST-4（11/4）: 伝票を開いたあとに足す情報（前回との差・前段階・前回原価・履歴）。案件 ID の検索が重いので、画面_読み込み とは別の往復（画面_付属）で返す */
function 案件の付け足し_(lay, rec, 渡された案件行, 履歴の代わり) {
  // FAST-1（11/4）: 同じ案件の伝票は 1 回だけ FileMaker に聞き、前回・前段階・前回原価・履歴はその中から選ぶ（前は 4〜5 回続けて検索していた）
  var 計時 = {}, t = Date.now(); var 案件行 = [];
  if (渡された案件行) { 案件行 = 渡された案件行; 計時.索引から = true; }   // DIFF-1: Hub の索引（写し）から選んだ伝票だけ取ってある → 案件 ID の重い検索をしない
  else { try { if (rec && rec.fields['案件ID']) 案件行 = find_(lay, [{ '案件ID': '==' + String(rec.fields['案件ID']) }], 500, 1, null).records; } catch (e) { 案件行 = []; } }
  計時.案件検索 = Date.now() - t; t = Date.now();
  var 案件内 = function (q) { return { total: 案件行.length, records: 案件行.filter(q) }; };
  // YOY-1: 同じ段階の前回（前年の予算見積／見積／受注）との差分を、読み込むたびに返す（昨年比の注意）
  var 参考 = null, 差分 = [];
  try {
    var kb = rec ? String(rec.fields['案件区分'] || '') : ''; var aid = rec ? String(rec.fields['案件ID'] || '') : '';
    if (rec && aid && kb) { var p = 同じ段階の前回_(lay, aid, kb, rec.recordId, 案件内(function (r) { return String(r.fields['案件区分'] || '') === kb; })); if (p) { 参考 = { recordId: p.recordId, 番号: p.fields['見積番号'] || p.fields['伝票番号'] || '', 起票日: p.fields['起票日'] || '', 合計金額: p.fields['合計金額'], 売価金額: p.fields['売価金額'] }; 差分 = 差分_(p.fields, rec.fields); } }
  } catch (e) { 参考 = null; 差分 = []; }
  // YOY-2: 前段階（同じ案件で、この伝票より前に起こした 1 つ下の段階。受注なら今年の見積、見積なら今年の予算見積）との差分
  var 前段階 = null, 前段階差分 = [];
  try {
    var 順 = { '予算見積': 1, '見積': 2, '受注': 3 }; var kb2 = rec ? String(rec.fields['案件区分'] || '') : ''; var aid2 = rec ? String(rec.fields['案件ID'] || '') : '';
    if (rec && aid2 && 順[kb2] > 1) {
      var rows2 = 案件内(function () { return true; }); var best = null; var my = String(rec.fields['起票日'] || '');
      rows2.records.forEach(function (r) { if (String(r.recordId) === String(rec.recordId)) return; var k2 = String(r.fields['案件区分'] || ''); if (!順[k2] || 順[k2] >= 順[kb2]) return; var d = String(r.fields['起票日'] || ''); if (my && 日付数_(d) > 日付数_(my)) return; if (!best || 日付数_(d) > 日付数_(String(best.fields['起票日'] || '')) || (日付数_(d) === 日付数_(String(best.fields['起票日'] || '')) && 順[k2] > 順[String(best.fields['案件区分'] || '')])) best = r; });
      if (best) { 前段階 = { recordId: best.recordId, 番号: best.fields['見積番号'] || best.fields['伝票番号'] || '', 起票日: best.fields['起票日'] || '', 区分: String(best.fields['案件区分'] || '') }; 前段階差分 = 差分_(best.fields, rec.fields); }
    }
  } catch (e) { 前段階 = null; 前段階差分 = []; }
  // COST-1: 前回の受注（前回伝票番号、無ければ同じ案件の前の受注）の原価内訳。原価差の助言に使う
  var 前回原価 = null;
  try {
    if (rec) {
      var pv = null; var pno = String(rec.fields['前回伝票番号'] || '').trim();
      if (pno) { pv = 案件行.filter(function (r) { return String(r.fields['伝票番号'] || '') === pno; })[0] || null; if (!pv) { var f1 = find_(lay, [{ '伝票番号': '==' + pno }], 1, 1, null); pv = f1.records[0] || null; } }
      if (!pv && rec.fields['案件ID']) { var f2 = 案件内(function (r) { return String(r.fields['案件区分'] || '') === '受注'; }); var my2 = 日付数_(String(rec.fields['起票日'] || '')); var bestp = null;
        f2.records.forEach(function (r) { if (String(r.recordId) === String(rec.recordId)) return; var d = 日付数_(String(r.fields['起票日'] || '')); if (my2 && d > my2) return; if (!bestp || d > 日付数_(String(bestp.fields['起票日'] || ''))) bestp = r; }); pv = bestp; }
      if (pv) { var cols = ['伝票番号', '起票日', '売価金額', '売価単価', '合計数1', '用紙代', '印刷代', '加工賃', '人件費', '梱包代', '版代', '配送代', '合計金額', '用紙単価1', '紙質1', '品名1']; 前回原価 = {}; cols.forEach(function (c) { 前回原価[c] = pv.fields[c] === undefined ? '' : pv.fields[c]; }); }
    }
  } catch (e) { 前回原価 = null; }

  計時.選別 = Date.now() - t;
  return { 参考: 参考, 差分: 差分, 前段階: 前段階, 前段階差分: 前段階差分, 前回原価: 前回原価, 履歴: 履歴の代わり || (rec ? 案件の履歴_(lay, rec.fields['案件ID'], 案件行) : []), 計時: 計時 };
}

// DIFF-1（11/4 本多さん「検索したら差分更新の設計に。すでに書き出されているものは変更不要でそのまま使える」）
//   Hub が持つ索引（毎晩の写し＋30 分ごとの差分）から、同じ案件の伝票一覧（候補）を画面がよこす。
//   中継はその中から「前回の同じ段階」「前段階」「前回の受注」の 2〜3 枚を選び、伝票番号（索引が効く）で 1 回だけ取る。
//   候補: [{ 番号, recordId, 区分, 起票日, 合計金額, 売価金額 }]
function 案件行_候補から_(lay, rec, 候補) {
  var 順 = { '予算見積': 1, '見積': 2, '受注': 3 }; var kb = String(rec.fields['案件区分'] || ''); var my = 日付数_(String(rec.fields['起票日'] || '')); var me = String(rec.recordId);
  var 他 = (候補 || []).filter(function (c) { return c && c.番号 && String(c.recordId) !== me && !/^hub:/i.test(String(c.番号)); });
  var 後の方 = function (a, b) { var da = 日付数_(a.起票日), db = 日付数_(b.起票日); return da !== db ? da - db : (Number(a.recordId) - Number(b.recordId)); };
  var 欲しい = {};
  var 同じ = 他.filter(function (c) { return String(c.区分 || '') === kb; }).sort(後の方); if (同じ.length) 欲しい[同じ[同じ.length - 1].番号] = 1;   // 同じ段階の前回（一番新しいもの）
  if (順[kb] > 1) { var 前 = 他.filter(function (c) { var k = String(c.区分 || ''); return 順[k] && 順[k] < 順[kb] && (!my || 日付数_(c.起票日) <= my); }).sort(function (a, b) { var d = 日付数_(a.起票日) - 日付数_(b.起票日); return d || (順[String(a.区分)] - 順[String(b.区分)]); }); if (前.length) 欲しい[前[前.length - 1].番号] = 1; }
  var pno = String(rec.fields['前回伝票番号'] || '').trim(); if (pno) 欲しい[pno] = 1;
  else { var 受 = 他.filter(function (c) { return String(c.区分 || '') === '受注' && (!my || 日付数_(c.起票日) <= my); }).sort(後の方); if (受.length) 欲しい[受[受.length - 1].番号] = 1; }
  var nos = Object.keys(欲しい); if (!nos.length) return [];
  var q = nos.map(function (n) { return { '伝票番号': '==' + n }; });
  var got = find_(lay, q, 20, 1, null).records;
  var miss = nos.filter(function (n) { return !got.some(function (r) { return String(r.fields['伝票番号'] || '') === n; }); });
  if (miss.length) { try { got = got.concat(find_(lay, miss.map(function (n) { return { '見積番号': '==' + n }; }), 20, 1, null).records); } catch (e) {} }
  return got;
}
function 履歴_候補から_(rec, 候補) {
  var list = (候補 || []).filter(function (c) { return c && c.番号; }).map(function (c) { return { recordId: c.recordId, 区分: c.区分 || '（従来の受注）', 番号: c.番号, 起票日: c.起票日 || '', 合計金額: c.合計金額, 売価金額: c.売価金額 }; });
  if (rec && !list.some(function (h) { return String(h.recordId) === String(rec.recordId); })) list.push({ recordId: rec.recordId, 区分: rec.fields['案件区分'] || '（従来の受注）', 番号: rec.fields['見積番号'] || rec.fields['伝票番号'] || '', 起票日: rec.fields['起票日'] || '', 合計金額: rec.fields['合計金額'], 売価金額: rec.fields['売価金額'] });
  return list.sort(function (a, b) { if (a.起票日 !== b.起票日) return 日付数_(a.起票日) < 日付数_(b.起票日) ? -1 : 1; return Number(a.recordId) - Number(b.recordId); });
}

/** FAST-2（11/4）: 読み込みのあとに画面が別々に取りに来ていた 3 つ（外注・変更履歴・関連会社売価）を 1 往復で返す。どれかが失敗しても他は返す */
function 画面_付属(伝票番号, recordId, 候補) {
  var who = 画面_利用者_(); var out = { ok: true, user: who.email }; var 計時 = {}, t0 = Date.now(), t = Date.now();
  if (typeof 候補 === 'string') { try { 候補 = JSON.parse(候補); } catch (e) { 候補 = null; } }
  if (候補 && !Array.isArray(候補)) 候補 = null;
  // FAST-4: 伝票そのもの（recordId で 1 回）→ 案件の付け足し（前回・前段階・前回原価・履歴）
  try {
    if (recordId && !HubのrecordIdか_(recordId) && !/^no:/.test(String(recordId))) {
      var g = fmCall_('/layouts/' + encodeURIComponent(LAYOUTS.juchu) + '/records/' + recordId); var d = (g.response.data || [])[0];
      計時.伝票 = Date.now() - t; t = Date.now();
      if (d) { var rec0 = { recordId: d.recordId, modId: d.modId, fields: d.fieldData };
        if (候補) { var rows0 = 案件行_候補から_(LAYOUTS.juchu, rec0, 候補); 計時.候補取得 = Date.now() - t; t = Date.now(); out.案件 = 案件の付け足し_(LAYOUTS.juchu, rec0, rows0.concat([rec0]), 履歴_候補から_(rec0, 候補)); out.案件.索引から = true; }
        else out.案件 = 案件の付け足し_(LAYOUTS.juchu, rec0);
        計時.案件 = Date.now() - t; t = Date.now(); }
    }
  } catch (e) { out.案件エラー = String(e.message || e); }
  try { out.外注 = 伝票番号 ? 画面_外注(伝票番号) : { 外注: [] }; } catch (e) { out.外注エラー = String(e.message || e); }
  try { out.履歴 = recordId ? 画面_履歴(recordId, 伝票番号) : { 行: [] }; } catch (e) { out.履歴エラー = String(e.message || e); }
  try { out.先方売価 = 伝票番号 ? 先方売価_読む(伝票番号) : { 行: [] }; } catch (e) { out.先方売価エラー = String(e.message || e); }
  try { if (伝票番号) out.手配 = 手配_読む(伝票番号); } catch (e) { out.手配エラー = String(e.message || e); }       // 無ければ画面が自分で取りに行く
  try { if (伝票番号) out.仕様書 = 仕様書_一覧(伝票番号); } catch (e) { out.仕様書エラー = String(e.message || e); }
  try { if (伝票番号) out.予定 = 予定_探す(伝票番号); } catch (e) { out.予定エラー = String(e.message || e); }
  計時.外注など = Date.now() - t; 計時.中継合計 = Date.now() - t0; out.計時 = 計時;
  return out;
}

/** 同じ案件の段階を、古い順に並べて返す */
function 案件の履歴_(lay, 案件ID, 既に) {
  if (!案件ID) return [];
  var rows = 既に ? { records: 既に } : find_(lay, [{ '案件ID': '==' + 案件ID }], 500, 1, null);   // FAST-1: 取ってあればそれを使う
  return rows.records.map(function (r) {
    return {
      recordId: r.recordId,
      区分: r.fields['案件区分'] || '（従来の受注）',
      番号: r.fields['見積番号'] || r.fields['伝票番号'] || '',
      起票日: r.fields['起票日'] || '',
      合計金額: r.fields['合計金額'],
      売価金額: r.fields['売価金額']
    };
  }).sort(function (a, b) {
    if (a.起票日 !== b.起票日) return a.起票日 < b.起票日 ? -1 : 1;
    return Number(a.recordId) - Number(b.recordId);
  });
}

/** 履歴の1件を開く */
function 画面_recordIdで読む(recordId) {
  if (HubのrecordIdか_(recordId)) return 見積_読み込み_(String(recordId).slice(4));   // HUBMITSU-1
  if (/^no:/.test(String(recordId || ''))) return 画面_読み込み(String(recordId).slice(3));   // 履歴欄の「受注」（受注化した伝票）
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  var r = fmCall_('/layouts/' + encodeURIComponent(lay) + '/records/' + recordId);
  if (r.code !== '0') throw new Error('読み込みに失敗 (' + r.code + ') ' + r.message);
  var d = (r.response.data || [])[0];
  if (!d) throw new Error('レコードが見つかりません');
  var rec = { recordId: d.recordId, modId: d.modId, fields: d.fieldData };
  return {
    ok: true, user: who.email,
    writable: fieldInfo_(lay).writable,
    record: rec,
    履歴: 案件の履歴_(lay, rec.fields['案件ID'])
  };
}

/** 画面で変わった分だけを書く */
/**
 * 保存。別の人が先に直していても（306）、同じ項目を触っていなければ最新の上に重ねて保存する。
 *   元   … 画面を読み込んだときの値（fields と同じ鍵）。同じ項目を相手も直したかの判定に使う
 *   強制 … true なら相手の値を見ずに自分の値で上書き
 */
function 画面_保存(recordId, modId, fields, 元, 強制) {
  if (HubのrecordIdか_(recordId)) return 見積_保存_(String(recordId).slice(4), modId, fields, 元, 強制);   // HUBMITSU-1
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  var r = update_(lay, recordId, modId, fields, who);
  if (!r.conflict) { r.ok = true; return r; }
  // 相手が先に保存している。最新を読む
  var g = fmCall_('/layouts/' + encodeURIComponent(lay) + '/records/' + recordId);
  if (g.code !== '0') throw new Error('読み直せませんでした (' + g.code + ') ' + g.message);
  var d = (g.response.data || [])[0]; var 今 = d.fieldData || {};
  var 衝突 = {};
  if (!強制 && 元) {
    Object.keys(fields).forEach(function (k) {
      if (!(k in 元)) return;
      if (String(今[k] == null ? '' : 今[k]) !== String(元[k] == null ? '' : 元[k])) 衝突[k] = { 相手: 今[k], あなた: fields[k] };
    });
  }
  if (Object.keys(衝突).length) {
    return { ok: true, conflict: true, 衝突: 衝突, recordId: d.recordId, modId: d.modId, fields: 今,
             message: '同じ項目を別の人も直しています: ' + Object.keys(衝突).join('、') };
  }
  var r2 = update_(lay, recordId, d.modId, fields, who);
  if (r2.conflict) return r2;
  r2.ok = true; r2.合流 = true;
  return r2;
}

/** 次の段階に引き継がないもの（番号・段階・進み具合・実績） */
var 引き継がない = [
  '伝票番号', '見積番号', '案件区分', '案件ID', 'no',
  '伝票作成区分', '納品書作成区分', '伝票チェック', '納品書チェック',
  '起票日', '納品日', '注残数'
];

/**
 * まっさらな案件を起こす。
 *   レコードを作ると no が自動採番されるので、それを案件番号にする。
 */
function 画面_新規案件(種別, 初期値) {
  if (段階[種別] && 段階[種別].記号) return 見積_新規案件_(種別, 初期値);   // HUBMITSU-1: 予算見積・見積は Hub に（FileMaker は受注だけ）
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  if (!段階[種別]) throw new Error('知らない段階です: ' + 種別);

  // MASSARA-102（11/18）: 初期値には Hub 用の P番号・P番号ヒント・問い合わせID・案件名が入ってくる。
  // FileMaker の「Hub受注_複製用」にはその項目がなく、そのまま送ると 102 Field is missing で作れない。
  // 続き・流用新規と同じく、FileMaker には Hub 用の項目を送らない。
  var rec = 作成_(COPY_LAYOUT, 見積_初期値を分ける_(初期値).fields);
  var 案件ID = String(rec.fields['no'] || '');
  if (!案件ID) {
    削除_(lay, rec.recordId);
    throw new Error('番号が自動採番されませんでした。作成を取り消しました。');
  }
  var r = 番号と段階を入れる_(lay, rec, 案件ID, 種別, who);
  return { ok: true, 案件ID: 案件ID, record: r, 参考: null, 差分: [],
           writable: fieldInfo_(lay).writable, 履歴: 案件の履歴_(lay, 案件ID) };
}

/** RYUYO-1: 読み込んでいる伝票の内容を写して、別の案件（新しい案件ID）として 種別 を起こす。似た案件の流用 */
function 画面_流用新規(recordId, 種別, 同じ案件, 初期値) {
  var hb = 見積_流用新規_(recordId, 種別, 同じ案件, 初期値); if (hb) return hb;   // HUBMITSU-1: 予算見積・見積は Hub に。Hub の見積から受注は受注化   // STAGE-1: 同じ案件=true なら 前回伝票番号・前回起票日 を付ける（翌年の予算見積など。Hub の P 番号がつながる）
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  if (!段階[種別]) throw new Error('知らない段階です: ' + 種別);
  if (!recordId) throw new Error('recordId がありません');
  var 種の全部 = getByDenpyo_複製用_({ recordId: recordId });
  var 除く = {}; 引き継がない.concat(['前回伝票番号', '前回起票日', '修正日']).forEach(function (n) { 除く[n] = true; });
  var base = {};
  Object.keys(種の全部).forEach(function (k) { if (除く[k]) return; var v = 種の全部[k]; if (v === null || v === undefined || v === '') return; base[k] = String(v); });
  base['起票日'] = 日付_(new Date());
  if (同じ案件 === true || 同じ案件 === 'true' || 同じ案件 === 1) { base['前回伝票番号'] = String(種の全部['伝票番号'] || 種の全部['見積番号'] || ''); base['前回起票日'] = String(種の全部['起票日'] || ''); }
  var rec = 作成_(COPY_LAYOUT, base);
  var 案件ID = String(rec.fields['no'] || '');
  if (!案件ID) { 削除_(lay, rec.recordId); throw new Error('番号が自動採番されませんでした。作成を取り消しました。'); }
  var r = 番号と段階を入れる_(lay, rec, 案件ID, 種別, who);
  log_(who, lay, rec.recordId, { '流用新規': '元 ' + String(種の全部['伝票番号'] || 種の全部['見積番号'] || '') + ' → ' + 案件ID + '（' + 種別 + '）' }, {});
  return { ok: true, 案件ID: 案件ID, record: r, 参考: null, 差分: [], 流用元: String(種の全部['伝票番号'] || 種の全部['見積番号'] || ''),
           writable: fieldInfo_(lay).writable, 履歴: 案件の履歴_(lay, 案件ID) };
}

/**
 * 既にある案件の、次の段階を起こす。
 *   ・内容は「その案件のいちばん新しい1件」から引き継ぐ（段階は問わない）
 *   ・前回の同じ段階を参考として返し、そこからの差分も返す
 *     （前年の予算見積の金額を見ながら、仕様の変化に気づけるように）
 */
function 画面_新規段階(案件ID, 種別, 初期値) {
  var hb = 見積_新規段階_(案件ID, 種別, 初期値); if (hb) return hb;   // HUBMITSU-1: P番号の続き／予算見積・見積は Hub に
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  if (!段階[種別]) throw new Error('知らない段階です: ' + 種別);
  if (!案件ID) throw new Error('案件IDがありません');

  var 種 = 最新_(lay, 案件ID);
  if (!種) throw new Error('案件 ' + 案件ID + ' が見つかりません');

  // 写しは複製用レイアウトで行う。画面用のレイアウトだと入力を取りこぼす
  var 種の全部 = getByDenpyo_複製用_(種);
  var 除く = {};
  引き継がない.forEach(function (n) { 除く[n] = true; });

  var base = {};
  Object.keys(種の全部).forEach(function (k) {
    if (除く[k]) return;
    var v = 種の全部[k];
    if (v === null || v === undefined || v === '') return;
    base[k] = String(v);
  });

  var rec = 作成_(COPY_LAYOUT, base);
  var r = 番号と段階を入れる_(lay, rec, 案件ID, 種別, who);

  var 参考 = 同じ段階の前回_(lay, 案件ID, 種別, rec.recordId);
  return {
    ok: true,
    案件ID: 案件ID,
    record: r,
    種: { recordId: 種.recordId, 区分: 種.fields['案件区分'] || '（従来の受注）',
          番号: 種.fields['伝票番号'] || 種.fields['見積番号'] || '',
          起票日: 種.fields['起票日'] || '' },
    参考: 参考 ? { recordId: 参考.recordId, 番号: 参考.fields['見積番号'] || 参考.fields['伝票番号'] || '',
                  起票日: 参考.fields['起票日'] || '',
                  合計金額: 参考.fields['合計金額'], 売価金額: 参考.fields['売価金額'] } : null,
    差分: 参考 ? 差分_(参考.fields, r.fields) : [],
    writable: fieldInfo_(lay).writable,
    履歴: 案件の履歴_(lay, 案件ID)
  };
}

/**
 * Repeat 登録（FileMaker の「Repeat登録」ボタンと同じ狙い）。
 *   読み込んでいる伝票を種に、新しい受注を起こす。番号・日付・注残などは引き継がず、
 *   前回伝票番号・前回起票日に種の番号と起票日を入れる。
 */
function 画面_Repeat登録(recordId) {
  if (HubのrecordIdか_(recordId)) return 見積_受注化(String(recordId).slice(4));   // HUBMITSU-1: Hub の見積からの Repeat（受注）＝受注化
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  if (!recordId) throw new Error('recordId がありません');
  var 種の全部 = getByDenpyo_複製用_({ recordId: recordId });
  var 除く = {};
  引き継がない.forEach(function (n) { 除く[n] = true; });
  var base = {};
  Object.keys(種の全部).forEach(function (k) {
    if (除く[k]) return;
    var v = 種の全部[k];
    if (v === null || v === undefined || v === '') return;
    base[k] = String(v);
  });
  base['前回伝票番号'] = String(種の全部['伝票番号'] || 種の全部['見積番号'] || '');   // STAGE-1: 予算見積・見積からの Repeat は見積番号
  base['前回起票日'] = String(種の全部['起票日'] || '');
  base['起票日'] = 日付_(new Date());

  var rec = 作成_(COPY_LAYOUT, base);
  var 案件ID = String(rec.fields['no'] || '');
  if (!案件ID) { 削除_(lay, rec.recordId); throw new Error('番号が自動採番されませんでした。作成を取り消しました。'); }
  var r = 番号と段階を入れる_(lay, rec, 案件ID, '受注', who);
  log_(who, lay, rec.recordId, { 'Repeat登録': '元 ' + base['前回伝票番号'] + ' → ' + 案件ID }, {});
  // 外注データ（別テーブル）も写す。合計は 数量×単価 で置き直す
  var 外注件数 = 0;
  try { 外注件数 = 外注_写す_(base['前回伝票番号'], 案件ID, who); } catch (e) { log_(who, 外注LAYOUT, '', { 'Repeat登録_外注_失敗': String(e.message || e) }, {}); }
  // 外注を写したあとの金額で読み直す
  var again = fmCall_('/layouts/' + encodeURIComponent(lay) + '/records/' + rec.recordId);
  if (again.code === '0' && again.response.data && again.response.data[0]) { var d2 = again.response.data[0]; r = { recordId: d2.recordId, modId: d2.modId, fields: d2.fieldData }; }
  return { ok: true, 案件ID: 案件ID, record: r, 参考: null, 差分: [], 外注件数: 外注件数,
           writable: fieldInfo_(lay).writable, 履歴: 案件の履歴_(lay, 案件ID) };
}

// ------------------------------------------------------------ 外注データ（別テーブル。伝票番号ごとに外注先 4 件まで）
var 外注LAYOUT = '外注データ';
var 外注の欄 = ['外注コード', '会社名', '発注内容', '数量', '単価'];   // 1 件目は添字なし、2〜4 件目は 2,3,4 を付ける
function 外注_添字_(i) { return i === 1 ? '' : String(i); }

/** 伝票番号の外注データ（1 レコード＝最大 4 行）を、画面向けの行の配列にして返す */
function 外注_読む_(伝票番号) {
  var r = find_(外注LAYOUT, [{ '伝票番号': '==' + 伝票番号 }], 5, 1, null);
  return r.records.map(function (rec) {
    var f = rec.fields, 行 = [];
    for (var i = 1; i <= 4; i++) {
      var s = 外注_添字_(i);
      if (!f['外注コード' + s] && !f['会社名' + s] && !f['数量' + s]) continue;
      行.push({ 番: i, 外注コード: f['外注コード' + s] || '', 会社名: f['会社名' + s] || '', 発注内容: f['発注内容' + s] || '',
                数量: f['数量' + s], 単価: f['単価' + s], 合計: f['合計' + s] });
    }
    return { recordId: rec.recordId, modId: rec.modId, 外注合計: f['外注合計'], 作成者: f['作成者'] || '', 行: 行 };
  });
}

/** 元の伝票の外注データを、新しい伝票番号で写す。合計は 数量×単価 で置き直す */
function 外注_写す_(元伝票番号, 新伝票番号, who) {
  var 元 = 外注_読む_(元伝票番号);
  var 写した = 0;
  元.forEach(function (o) {
    if (!o.行.length) return;
    var id = 外注_作る_(新伝票番号, o.行, who);
    log_(who, 外注LAYOUT, id, { 'Repeat登録_外注': 元伝票番号 + ' → ' + 新伝票番号 }, {});
    写した++;
  });
  return 写した;
}

/** 外注データを 1 レコード作る（行は最大 4）。合計は FileMaker の計算に任せる */
function 外注_作る_(伝票番号, 行, who) {
  var fields = { '伝票番号': 伝票番号, '作成者': who.email };
  行.forEach(function (x, idx) {
    var s = 外注_添字_(Number(x.番) || (idx + 1));
    fields['外注コード' + s] = String(x.外注コード || '');
    fields['会社名' + s] = String(x.会社名 || '');
    if (x.発注内容) fields['発注内容' + s] = String(x.発注内容);
    fields['数量' + s] = Number(x.数量 || 0); fields['単価' + s] = Number(x.単価 || 0);
  });
  var allow = {}; fieldInfo_(外注LAYOUT).writable.forEach(function (n) { allow[n] = true; });
  Object.keys(fields).forEach(function (k) { if (!allow[k]) delete fields[k]; });
  // 「変更禁止」の自動入力（作成者など）は項目一覧では分からないので、弾かれたら外して入れ直す
  var 外した = [];
  var r = fmCall_('/layouts/' + encodeURIComponent(外注LAYOUT) + '/records', 'post', { fieldData: fields });
  var 疑い = ['作成者', '会社名', '会社名2', '会社名3', '会社名4', '発注内容', '発注内容2', '発注内容3', '発注内容4'];
  while (r.code === '201' && 疑い.length) {
    var k0 = 疑い.shift(); if (!(k0 in fields)) continue;
    delete fields[k0]; 外した.push(k0);
    r = fmCall_('/layouts/' + encodeURIComponent(外注LAYOUT) + '/records', 'post', { fieldData: fields });
  }
  if (r.code !== '0') throw new Error('外注データを作れませんでした (' + r.code + ') ' + r.message + ' 外した: ' + 外した.join(','));
  return r.response.recordId;
}

// ------------------------------------------------------------ GAICHU-CODE-2: 外注コード ⇔ 会社名 を外注先マスタでそろえる
function 外注_名寄せ_(n) { return String(n || '').normalize('NFKC').replace(/[\s　]/g, '').replace(/\(株\)|株式会社|㈱/g, '㈱').replace(/\(有\)|有限会社|㈲/g, '㈲').toLowerCase(); }
/** 外注先マスタ（コード⇔会社名）。6 時間キャッシュ */
function 外注_マスタ表_() {
  var c = CacheService.getScriptCache(), key = 'gc_master_v1'; var j = null; try { j = JSON.parse(c.get(key) || 'null'); } catch (e) {}
  if (!j) { var m = マスタ_読む_('外注先マスタ'); var byCode = {}, byName = {};
    (m.行 || []).forEach(function (r) { var cd = String(r['コード'] || '').trim(), nm = String(r['会社名'] || '').trim(); if (cd) byCode[cd] = nm; if (nm) byName[外注_名寄せ_(nm)] = cd; });
    j = { byCode: byCode, byName: byName }; try { c.put(key, JSON.stringify(j), 6 * 3600); } catch (e) {} }
  return j;
}
/** 会社名からコード。名寄せで一致 → ㈱㈲の有無だけ違う会社が 1 つ → 片方が片方を含む会社が 1 つ。それ以外は '' */
function 外注_コードを引く_(name, M) {
  var k = 外注_名寄せ_(name); if (!k) return ''; if (M.byName[k]) return M.byName[k];
  var 素 = function (x) { return x.replace(/[㈱㈲]/g, ''); }, ks = 素(k); if (!ks) return '';
  var hit = Object.keys(M.byName).filter(function (x) { return 素(x) === ks; }); if (hit.length === 1) return M.byName[hit[0]];
  hit = Object.keys(M.byName).filter(function (x) { var xs = 素(x); return xs.indexOf(ks) >= 0 || ks.indexOf(xs) >= 0; }); return hit.length === 1 ? M.byName[hit[0]] : '';
}
/** 1 行ぶん（{外注コード, 会社名}）をそろえる。直したら true
 *  GAICHU-CODE-3: コードが本物。FileMaker の 受注データA「外注先」「社名で検索」はコードだけを書き換えるので、会社名はコードに合わせる。
 *  コードが空・マスタに無い（古いコード）ときは触らない */
function 外注_行をそろえる_(o, M) {
  var cd = String(o.外注コード || '').trim(), nm = String(o.会社名 || '').trim(), before = cd + '|' + nm;
  if (cd && M.byCode[cd]) { if (外注_名寄せ_(M.byCode[cd]) !== 外注_名寄せ_(nm)) o.会社名 = M.byCode[cd]; }
  // コードが空の行は触らない（FileMaker の「クリア」でコードを消した直後に、Hub がコードを入れ直さないため。10/1）
  return (String(o.外注コード || '') + '|' + String(o.会社名 || '')) !== before;
}
/** GAICHU-CODE-3: 15 分ごとの見回り。新しい伝票 300 件の外注データで、コードと会社名が食い違っていればそろえる（FileMaker で直した分を Hub を開かなくても追いかける） */
function 外注_見回り() {
  var M; try { M = 外注_マスタ表_(); } catch (e) { Logger.log('外注_見回り: マスタが読めない ' + e.message); return; }
  if (!Object.keys(M.byCode).length) return;
  var r = find_(外注LAYOUT, [{ '伝票番号': '*' }], 300, 1, [{ fieldName: '伝票番号', sortOrder: 'descend' }]);
  var 直した = [];
  r.records.forEach(function (rec) {
    var f = rec.fields, upd = {}, memo = [];
    for (var i = 1; i <= 4; i++) { var sfx = 外注_添字_(i); var o = { 外注コード: f['外注コード' + sfx] || '', 会社名: f['会社名' + sfx] || '' }; if (!o.外注コード && !o.会社名) continue;
      var b = o.外注コード + '|' + o.会社名; if (!外注_行をそろえる_(o, M)) continue;
      ['外注コード', '会社名'].forEach(function (k) { if (String(o[k]) !== String(f[k + sfx] || '')) upd[k + sfx] = o[k]; });
      memo.push(i + ' 行目: ' + b.replace('|', '／') + ' → ' + o.外注コード + '／' + o.会社名); }
    if (!Object.keys(upd).length) return;
    try { var u = update_(外注LAYOUT, rec.recordId, rec.modId, upd, { email: 'hub-mimawari' }); if (!u.conflict) 直した.push(String(f['伝票番号'] || rec.recordId) + '（' + memo.join('・') + '）'); } catch (e) { Logger.log('外注_見回り ' + f['伝票番号'] + ': ' + e.message); }
  });
  if (直した.length) Logger.log('外注_見回り: ' + 直した.length + ' 伝票をそろえた ' + 直した.join(' / '));
  return 直した;
}
/** 見回りのトリガーが無ければ入れる（画面_外注 のついでに 6 時間に 1 回だけ確かめる） */
function 外注_見回りを入れる_() {
  var c = CacheService.getScriptCache(), key = 'gc_patrol_v1'; if (c.get(key)) return; try { c.put(key, '1', 6 * 3600); } catch (e) {}
  var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === '外注_見回り'; });
  if (!has) { ScriptApp.newTrigger('外注_見回り').timeBased().everyMinutes(15).create(); Logger.log('外注_見回り を 15 分ごとに入れた'); }
}
/** 伝票番号の外注データ（FileMaker）を読んで、食い違いがあれば書き戻す。戻り値: 直した行の説明（無ければ []） */
function 外注_そろえる_(伝票番号, who) {
  var out = []; if (!伝票番号) return out;
  var M; try { M = 外注_マスタ表_(); } catch (e) { return out; }
  if (!Object.keys(M.byCode).length) return out;
  var r = find_(外注LAYOUT, [{ '伝票番号': '==' + 伝票番号 }], 5, 1, null);
  r.records.forEach(function (rec) {
    var f = rec.fields, upd = {}, 前 = {};
    for (var i = 1; i <= 4; i++) { var sfx = 外注_添字_(i); var o = { 外注コード: f['外注コード' + sfx] || '', 会社名: f['会社名' + sfx] || '' }; if (!o.外注コード && !o.会社名) continue;
      var b = o.外注コード + '|' + o.会社名; if (!外注_行をそろえる_(o, M)) continue;
      ['外注コード', '会社名'].forEach(function (k) { if (String(o[k]) !== String(f[k + sfx] || '')) { upd[k + sfx] = o[k]; 前[k + sfx] = f[k + sfx] || ''; } });
      out.push(i + ' 行目: ' + b.replace('|', '／') + ' → ' + o.外注コード + '／' + o.会社名); }
    if (Object.keys(upd).length) { var u = update_(外注LAYOUT, rec.recordId, rec.modId, upd, who || { email: 'hub-auto' }); if (u.conflict) throw new Error('外注データが同時に直されました。読み直してください'); }
  });
  return out;
}
/** 画面用: 外注データを新しく作る */
function 画面_外注作成(伝票番号, 行) {
  var who = 画面_利用者_();
  if (!伝票番号) throw new Error('伝票番号がありません');
  if (外注_読む_(伝票番号).length) throw new Error('この伝票の外注データは既にあります。読み直してください');
  var id = 外注_作る_(伝票番号, 行 || [], who);
  log_(who, 外注LAYOUT, id, { '外注作成': 伝票番号 }, {});
  return { ok: true, 外注: 外注_読む_(伝票番号) };
}

/** 画面用: 伝票番号の外注データ */
function 画面_外注(伝票番号) {
  var who = 画面_利用者_();
  if (!伝票番号) throw new Error('伝票番号がありません');
  var 直した = []; try { 直した = 外注_そろえる_(伝票番号, who); } catch (e) { 直した = ['そろえられませんでした: ' + String(e.message || e)]; }   // GAICHU-CODE-2: FileMaker 側で食い違っていれば、読む前に直す
  try { 外注_見回りを入れる_(); } catch (e) {}   // GAICHU-CODE-3
  return { ok: true, user: who.email, 伝票番号: 伝票番号, 外注: 外注_読む_(伝票番号), 書けない: fieldInfo_(外注LAYOUT).readonly, 直した: 直した };
}

/** 画面用: 外注データの行を直す（数量・単価・発注内容・外注先）。合計は 数量×単価 で置き直す */
function 画面_外注保存(recordId, modId, 行) {
  var who = 画面_利用者_();
  if (!recordId) throw new Error('recordId がありません');
  var got = fmCall_('/layouts/' + encodeURIComponent(外注LAYOUT) + '/records/' + recordId);
  if (got.code !== '0') throw new Error('外注データを読めません (' + got.code + ') ' + got.message);
  var d = (got.response.data || [])[0]; var f = d.fieldData || {};
  var upd = {}, 前 = {}, 総 = 0;
  var M0 = null; try { M0 = 外注_マスタ表_(); } catch (e) {}   // GAICHU-CODE-2: 保存の前に コード⇔会社名 をそろえる
  for (var i = 1; i <= 4; i++) {
    var s = 外注_添字_(i);
    var x = (行 || []).filter(function (y) { return Number(y.番) === i; })[0];
    if (x && M0) { try { 外注_行をそろえる_(x, M0); } catch (e) {} }
    if (x) {
      ['外注コード', '会社名', '発注内容'].forEach(function (k) { if (x[k] !== undefined && String(x[k]) !== String(f[k + s] || '')) { upd[k + s] = String(x[k]); 前[k + s] = f[k + s]; } });
      var 数 = Number(x.数量 || 0), 単 = Number(x.単価 || 0), 計 = Math.round(数 * 単);
      if (String(数) !== String(f['数量' + s] || '')) { upd['数量' + s] = 数; 前['数量' + s] = f['数量' + s]; }
      if (String(単) !== String(f['単価' + s] || '')) { upd['単価' + s] = 単; 前['単価' + s] = f['単価' + s]; }
      if (String(計) !== String(f['合計' + s] || '')) { upd['合計' + s] = 計; 前['合計' + s] = f['合計' + s]; }
      総 += 計;
    } else if (f['外注コード' + s] || f['会社名' + s] || f['数量' + s]) {
      // 画面で消した行は空にする
      ['外注コード', '会社名', '発注内容', '数量', '単価', '合計'].forEach(function (k) { 前[k + s] = f[k + s]; upd[k + s] = ''; });
    }
  }
  if (String(総) !== String(f['外注合計'] || '')) { upd['外注合計'] = 総; 前['外注合計'] = f['外注合計']; }
  if (!Object.keys(upd).length) return { ok: true, 変更なし: true, 外注: 外注_読む_(String(f['伝票番号'] || '')) };
  var r = update_(外注LAYOUT, recordId, modId || d.modId, upd, who);
  if (r.conflict) throw new Error('読み込んだあとに誰かが直しています。読み直してください');
  return { ok: true, 外注: 外注_読む_(String(f['伝票番号'] || '')) };
}

/** 伝票を FileMaker から消す（画面の「データ削除」）。消す前の内容を記録に残す */
function 画面_削除(recordId, modId) {
  if (HubのrecordIdか_(recordId)) return 見積_消す_(recordId, modId);   // HUBMITSU-1
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  if (!recordId) throw new Error('recordId がありません');
  var r = fmCall_('/layouts/' + encodeURIComponent(lay) + '/records/' + recordId);
  if (r.code !== '0') throw new Error('読み込みに失敗 (' + r.code + ') ' + r.message);
  var d = (r.response.data || [])[0];
  if (!d) throw new Error('レコードが見つかりません');
  if (modId && String(d.modId) !== String(modId)) throw new Error('読み込んだあとに誰かが直しています。読み直してから消してください');
  var f = d.fieldData || {};
  var 前 = {}; ['伝票番号', '案件ID', '起票日', '得意先コード', 'ユーザー名', '製品名', '合計数1', '売価金額', '合計金額', '納品日'].forEach(function (k) { 前[k] = f[k]; });
  var del = 削除_(lay, recordId);
  if (del.code !== '0') throw new Error('削除に失敗 (' + del.code + ') ' + del.message);
  log_(who, lay, recordId, { '削除': String(f['伝票番号'] || '') }, 前);
  // その伝票の外注データも消す（残すと宙に浮く）
  var 外注消した = 0;
  try {
    外注_読む_(String(f['伝票番号'] || '')).forEach(function (o) {
      var d2 = 削除_(外注LAYOUT, o.recordId);
      if (d2.code === '0') { 外注消した++; log_(who, 外注LAYOUT, o.recordId, { '削除_外注': String(f['伝票番号'] || '') }, { 行: o.行, 外注合計: o.外注合計 }); }
    });
  } catch (e) {}
  return { ok: true, 伝票番号: String(f['伝票番号'] || ''), 外注消した: 外注消した };
}

// ------------------------------------------------------------ 小さなマスタ
var 配れるマスタ = ['得意先マスタ', '社員マスタ', '用紙マスタ', '外注先マスタ', '内装備考マスタ', '製品品目マスタ', '物品品目マスタ', '担当作業者マスタ'];
var マスタの重い列 = { '得意先マスタ': ['買上額', '入金額', '消費税額', '売掛', 'g集計用_開始日', 'g集計用_終了日', '集計用_売上'] };
function マスタ_読む_(layout) {
  if (配れるマスタ.indexOf(layout) < 0) throw new Error('そのマスタは配れません: ' + layout);
  var 落とす = {}; (マスタの重い列[layout] || []).forEach(function (c) { 落とす[c] = true; });
  var all = [], off = 1, lim = 1000;
  for (var guard = 0; guard < 50; guard++) {
    var g = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records?_limit=' + lim + '&_offset=' + off);
    if (g.code === '401') break;
    if (g.code !== '0') throw new Error(g.message);
    var data = g.response.data || [];
    data.forEach(function (d) { var f = {}; Object.keys(d.fieldData).forEach(function (k) { if (!落とす[k]) f[k] = d.fieldData[k]; }); f._recordId = d.recordId; all.push(f); });
    if (data.length < lim) break;
    off += lim;
  }
  return { layout: layout, 件数: all.length, 行: all, 読んだ: new Date().toISOString() };
}

/** 画面用: 伝票の入力項目を全部（複製用レイアウト 597 項目。作業指示書などの印刷に使う） */
function 画面_全項目(recordId) {
  var who = 画面_利用者_();
  if (!recordId) throw new Error('recordId がありません');
  if (HubのrecordIdか_(recordId)) { var o0 = 見積_探す_(String(recordId).slice(4)); if (!o0) throw new Error('見積が保管庫にありません'); return { ok: true, user: who.email, fields: 見積_fields_(o0) }; }   // HUBMITSU-1
  return { ok: true, user: who.email, fields: getByDenpyo_複製用_({ recordId: recordId }) };
}

// ------------------------------------------------------------ 用紙注文書（FileMaker のテーブル。FileMaker と同じ入れ物に書く）
var 用紙注文LAYOUT = '用紙注文書';

/** 新しい順に一覧（注文先・日付・発注番号・分類・行数） */
function 用紙注文_一覧(件数) {
  var who = 画面_利用者_();
  var r = find_(用紙注文LAYOUT, [{ '発注番号': 'y*' }], Number(件数 || 50), 1, [{ fieldName: '発注番号', sortOrder: 'descend' }]);
  return { ok: true, user: who.email, 全体: r.total, 行: r.records.map(function (x) {
    var f = x.fields, n = 0; for (var i = 1; i <= 9; i++) if (f['伝票番号' + i] || f['品名' + i]) n++;
    return { recordId: x.recordId, modId: x.modId, 発注番号: f['発注番号'], 日付: f['日付'], 注文先: f['注文先'], 発注分類: f['発注分類'], 担当者: f['担当者'], 行数: n, 先頭: f['伝票番号1'] || f['品名1'] || '' };
  }) };
}
function 用紙注文_読む(発注番号) {
  var who = 画面_利用者_();
  var r = find_(用紙注文LAYOUT, [{ '発注番号': '==' + 発注番号 }], 1, 1, null);
  if (!r.records.length) throw new Error('見つかりません: ' + 発注番号);
  var x = r.records[0];
  return { ok: true, user: who.email, recordId: x.recordId, modId: x.modId, fields: x.fields };
}
/** 作る。発注番号は FileMaker の自動採番に任せる（付かなければ y の続きを付ける） */
function 用紙注文_作る(fields) {
  var who = 画面_利用者_();
  fields = fields || {};
  var allow = {}; fieldInfo_(用紙注文LAYOUT).writable.forEach(function (n) { allow[n] = true; });
  var send = {}; Object.keys(fields).forEach(function (k) { if (allow[k] && fields[k] !== undefined && fields[k] !== null) send[k] = String(fields[k]); });
  if (!send['日付']) send['日付'] = 日付_(new Date());
  if (!send['書名']) send['書名'] = '用紙注文書';
  var r = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records', 'post', { fieldData: send });
  if (r.code !== '0') throw new Error('作れませんでした (' + r.code + ') ' + r.message);
  var id = r.response.recordId;
  var got = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records/' + id);
  var d = got.response.data[0];
  if (!d.fieldData['発注番号']) {
    // 自動採番でなければ、いちばん大きい y 番号の続き
    var last = find_(用紙注文LAYOUT, [{ '発注番号': 'y*' }], 1, 1, [{ fieldName: '発注番号', sortOrder: 'descend' }]);
    var mx = 0; if (last.records.length) { var mm = /^y(\d+)$/.exec(String(last.records[0].fields['発注番号'] || '')); if (mm) mx = Number(mm[1]); }
    var no = 'y' + String(mx + 1).padStart(6, '0');
    var u = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records/' + id, 'patch', { fieldData: { '発注番号': no } });
    if (u.code !== '0') throw new Error('番号を付けられませんでした (' + u.code + ') ' + u.message);
    got = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records/' + id); d = got.response.data[0];
  }
  log_(who, 用紙注文LAYOUT, id, { '用紙注文書_作成': d.fieldData['発注番号'] }, {});
  return { ok: true, user: who.email, recordId: d.recordId, modId: d.modId, fields: d.fieldData };
}
function 用紙注文_保存(recordId, modId, fields) {
  var who = 画面_利用者_();
  var r = update_(用紙注文LAYOUT, recordId, modId, fields, who);
  if (r.conflict) throw new Error('読み込んだあとに誰かが直しています。読み直してください');
  var got = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records/' + recordId); var d = got.response.data[0];
  return { ok: true, user: who.email, recordId: d.recordId, modId: d.modId, fields: d.fieldData };
}
function 用紙注文_削除(recordId) {
  var who = 画面_利用者_();
  var got = fmCall_('/layouts/' + encodeURIComponent(用紙注文LAYOUT) + '/records/' + recordId);
  if (got.code !== '0') throw new Error('読めません (' + got.code + ') ' + got.message);
  var f = got.response.data[0].fieldData;
  var d = 削除_(用紙注文LAYOUT, recordId);
  if (d.code !== '0') throw new Error('削除に失敗 (' + d.code + ') ' + d.message);
  log_(who, 用紙注文LAYOUT, recordId, { '用紙注文書_削除': String(f['発注番号'] || '') }, { 注文先: f['注文先'], 伝票番号1: f['伝票番号1'], 品名1: f['品名1'] });
  return { ok: true, 発注番号: f['発注番号'] };
}

// ------------------------------------------------------------ 配送カレンダー（FileMaker の「予定」テーブル）
var 予定LAYOUT = '予定';
function 予定_行_(x) { var f = x.fields; return { recordId: x.recordId, modId: x.modId, kp: f['kp予定'], 日付: f['日付'], 時刻: f['時刻'], タイトル: f['予定タイトル'] || '', 内容: f['予定内容'] || '' }; }
/** 期間の予定（日付 MM/DD/YYYY） */
function 予定_一覧(開始, 終了) {
  var who = 画面_利用者_();
  var r = find_(予定LAYOUT, [{ '日付': 開始 + '...' + 終了 }], 2000, 1, [{ fieldName: '日付', sortOrder: 'ascend' }, { fieldName: 'kp予定', sortOrder: 'ascend' }]);
  return { ok: true, user: who.email, 開始: 開始, 終了: 終了, 行: r.records.map(予定_行_) };
}
function 予定_作る(日付, タイトル, 時刻) {
  var who = 画面_利用者_();
  if (!日付 || !タイトル) throw new Error('日付とタイトルが要ります');
  var fields = { '日付': 日付, '予定タイトル': String(タイトル) }; if (時刻) fields['時刻'] = String(時刻);
  var r = fmCall_('/layouts/' + encodeURIComponent(予定LAYOUT) + '/records', 'post', { fieldData: fields });
  if (r.code !== '0') throw new Error('予定を作れませんでした (' + r.code + ') ' + r.message);
  var got = fmCall_('/layouts/' + encodeURIComponent(予定LAYOUT) + '/records/' + r.response.recordId);
  log_(who, 予定LAYOUT, r.response.recordId, { '予定_作成': 日付 + ' ' + String(タイトル).split(/\r?\n/)[0] }, {});
  return { ok: true, user: who.email, 行: 予定_行_({ recordId: got.response.data[0].recordId, modId: got.response.data[0].modId, fields: got.response.data[0].fieldData }) };
}
function 予定_保存(recordId, modId, fields) {
  var who = 画面_利用者_();
  var r = update_(予定LAYOUT, recordId, modId, fields, who);
  if (r.conflict) throw new Error('別の人が先に直しています。読み直してください');
  return { ok: true, user: who.email, 行: 予定_行_({ recordId: r.recordId, modId: r.modId, fields: r.fields }) };
}
function 予定_削除(recordId) {
  var who = 画面_利用者_();
  var got = fmCall_('/layouts/' + encodeURIComponent(予定LAYOUT) + '/records/' + recordId);
  if (got.code !== '0') throw new Error('読めません (' + got.code + ') ' + got.message);
  var f = got.response.data[0].fieldData;
  var d = 削除_(予定LAYOUT, recordId);
  if (d.code !== '0') throw new Error('削除に失敗 (' + d.code + ') ' + d.message);
  log_(who, 予定LAYOUT, recordId, { '予定_削除': String(f['日付'] || '') + ' ' + String(f['予定タイトル'] || '').split(/\r?\n/)[0] }, { タイトル: f['予定タイトル'] });
  return { ok: true };
}
/**
 * 受注入力の「配送」ボタン。予定を作り（1 行目: 伝票番号 得意先 品名 担当、2 行目以降: メモ）、
 * 受注の 配送予定日・配送担当者・配送有無 も入れる（これらは複製用レイアウトにしか無い）。
 */
/** YOTEI-1: 伝票番号（見積番号）で予定を探す。伝票の側に「この伝票の予定・記録」を並べるため（読むだけ） */
function 予定_探す(キーワード) {
  var who = 画面_利用者_(); var k = String(キーワード || '').trim(); if (k.length < 4) throw new Error('探す言葉（伝票番号など）が短すぎます');
  var r = find_(予定LAYOUT, [{ '予定タイトル': k }], 200, 1, [{ fieldName: '日付', sortOrder: 'descend' }]);
  var rows = r.records.map(予定_行_).filter(function (x) { return String(x.タイトル || '').indexOf(k) >= 0; });
  return { ok: true, user: who.email, 行: rows };
}
function 画面_配送登録(recordId, 担当, 日付, メモ, 印, 分類) {
  var who = 画面_利用者_();
  if (!recordId) throw new Error('recordId がありません');
  if (!日付) throw new Error('配送予定日を入れてください');
  var all = getByDenpyo_複製用_({ recordId: recordId });
  var 得意先 = '';
  try { var g = find_('得意先マスタ', [{ '得意先コード': '==' + String(all['得意先コード'] || '') }], 1, 1, null); if (g.records.length) 得意先 = g.records[0].fields['得意先名'] || ''; } catch (e) {}
  var 印0 = String(印 || '').replace(/[^●★]/g, ''); var 分類0 = String(分類 || '').trim(); if (分類0 === '自社便' || 分類0 === '納品') 分類0 = '';   // YOTEI-1: ●＝領収書、★＝請求書 を持っていく印は担当のあとに
  var 題 = [String(all['伝票番号'] || ''), 得意先, String(all['製品名'] || ''), String(担当 || '') + 印0, 分類0].filter(function (x) { return x; }).join(' ');
  if (メモ) 題 += '\r' + String(メモ);
  var made = 予定_作る(日付, 題, '');
  var upd = { '配送予定日': 日付, '配送担当者': String(担当 || ''), '配送有無': '有' };
  var allow = {}; fieldInfo_(COPY_LAYOUT).writable.forEach(function (n) { allow[n] = true; });
  var send = {}; Object.keys(upd).forEach(function (k) { if (allow[k]) send[k] = upd[k]; });
  var cur = fmCall_('/layouts/' + encodeURIComponent(COPY_LAYOUT) + '/records/' + recordId);
  var modId = cur.code === '0' ? cur.response.data[0].modId : '';
  var u = fmCall_('/layouts/' + encodeURIComponent(COPY_LAYOUT) + '/records/' + recordId, 'patch', { fieldData: send, modId: String(modId) });
  if (u.code !== '0') log_(who, COPY_LAYOUT, recordId, { '配送登録_受注側_失敗': u.message }, {});
  else log_(who, COPY_LAYOUT, recordId, send, {});
  return { ok: true, user: who.email, 予定: made.行, 受注側: u.code === '0' };
}

/** 種レコードの入力項目を、複製用レイアウトから全部読む */
function getByDenpyo_複製用_(種) {
  var r = fmCall_('/layouts/' + encodeURIComponent(COPY_LAYOUT) + '/records/' + 種.recordId);
  if (r.code !== '0') throw new Error('複製用の読み取りに失敗 (' + r.code + ') ' + r.message);
  var d = (r.response.data || [])[0];
  if (!d) throw new Error('複製用に種レコードが見つかりません');
  return d.fieldData || {};
}

/**
 * 選んだ伝票を 1 つの案件にまとめる（案件ID を揃える）。FileMaker 側で作った古い伝票には 案件ID が無いので、これで後からくくる。
 *   recordIds: まとめる伝票の recordId の配列
 *   案件ID:    空なら自動。いちばん古い「受注」の伝票番号（受注が無ければいちばん古い伝票の番号から -YM01/-M01 を除いたもの）
 *   確認:      1 なら書かずに「この案件IDでこう揃える」案だけ返す
 */
function 画面_案件にまとめる(recordIds, 案件ID, 確認) {
  var who = 画面_利用者_();
  var lay = LAYOUTS.juchu;
  var ids = (recordIds || []).map(String).filter(Boolean);
  if (!ids.length) throw new Error('まとめる伝票を選んでください');
  // GROUP-1: 伝票番号（a108355 の形）で来たら recordId に引き直す（本体の案件管理から呼ぶとき）
  ids = ids.map(function (id) {
    if (!/^[a-zA-Z]\d{3,}$/.test(id)) return id;
    var f = find_(lay, [{ '伝票番号': '==' + id }], 1, 1, null);
    if (!f.records.length) throw new Error('見つかりません: ' + id);
    return String(f.records[0].recordId);
  });
  var recs = ids.map(function (id) {
    var r = fmCall_('/layouts/' + encodeURIComponent(lay) + '/records/' + id);
    if (r.code !== '0') throw new Error('読み込みに失敗 (' + r.code + ') ' + id);
    var d = (r.response.data || [])[0]; if (!d) throw new Error('レコードが見つかりません: ' + id);
    return { recordId: d.recordId, modId: d.modId, fields: d.fieldData };
  });
  function 日(s) { var m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(String(s || '')); return m ? Number(m[3] + m[1] + m[2]) : 99999999; }
  var sorted = recs.slice().sort(function (a, b) { return 日(a.fields['起票日']) - 日(b.fields['起票日']); });
  案件ID = String(案件ID || '').trim();
  if (!案件ID) {
    var ju = sorted.filter(function (r) { return !r.fields['案件区分'] || r.fields['案件区分'] === '受注'; });
    var base = ju[0] || sorted[0];
    案件ID = String(base.fields['案件ID'] || base.fields['伝票番号'] || String(base.fields['見積番号'] || '').replace(/-(YM|M)\d+$/, '')).trim();
  }
  if (!案件ID) throw new Error('案件IDが決められません（伝票番号も見積番号も空）');
  var 案 = recs.map(function (r) { return { recordId: r.recordId, 番号: r.fields['伝票番号'] || r.fields['見積番号'] || '', 区分: r.fields['案件区分'] || '', 起票日: r.fields['起票日'] || '', 今: r.fields['案件ID'] || '', 変える: String(r.fields['案件ID'] || '') !== 案件ID }; });
  if (確認 === 1 || 確認 === '1' || 確認 === true) return { ok: true, 案件ID: 案件ID, 確認: true, 案: 案 };
  var n = 0;
  recs.forEach(function (r) {
    if (String(r.fields['案件ID'] || '') === 案件ID) return;
    var up = update_(lay, r.recordId, r.modId, { '案件ID': 案件ID }, who);
    if (up.conflict) throw new Error('だれかが同時に直しています: ' + (r.fields['伝票番号'] || r.recordId));
    n++;
  });
  log_(who, lay, ids.join(','), { '案件にまとめる': 案件ID, 件数: n }, { 伝票: 案.map(function (x) { return x.番号; }).join(' ') });
  return { ok: true, 案件ID: 案件ID, 更新: n, 案: 案, 履歴: 案件の履歴_(lay, 案件ID) };
}

/** 伝票ごとの変更履歴（中継が保存のたびに記録している「前の値」と「送った値」から、項目単位で組む）GRP-1 */
function 画面_履歴(recordId, 伝票番号) {
  var who = 画面_利用者_(); var lay = HubのrecordIdか_(recordId) ? 'Hub見積' : LAYOUTS.juchu;   // HUBMITSU-1: Hub の見積の記録も
  var sh = 記録の置き場_().getSheets()[0]; var last = sh.getLastRow(); if (last < 2) return { ok: true, user: who.email, 行: [] };
  var from = Math.max(2, last - 4000 + 1);
  var v = sh.getRange(from, 1, last - from + 1, 7).getValues(); var out = [];
  for (var i = v.length - 1; i >= 0; i--) {
    var r = v[i]; if (String(r[3]) !== String(recordId) || String(r[2]) !== lay) continue;
    var sent = {}, 前 = {}; try { sent = JSON.parse(r[5] || '{}'); } catch (e) {} try { 前 = JSON.parse(r[6] || '{}'); } catch (e) {}
    var 日時 = (r[0] instanceof Date) ? r[0].toISOString() : String(r[0]);
    Object.keys(sent).forEach(function (k) { out.push({ 日時: 日時, 誰: String(r[1] || ''), 項目: k, 前: (前[k] === undefined ? null : 前[k]), 後: sent[k] }); });
    if (out.length > 300) break;
  }
  out.sort(function (a, b) { return String(b.日時) < String(a.日時) ? -1 : String(b.日時) > String(a.日時) ? 1 : 0; });   // FMLOG-1: FileMaker の分は翌朝まとめて入るので、時刻順に並べ直す
  return { ok: true, user: who.email, 行: out };
}
/** 関連会社の売価（FileMaker に項目が無いので Hub 側＝保管庫の「関連会社売価」シートに持つ）GRP-1 */
var 先方売価列 = ['伝票番号', '会社', '先方売価単価', '先方売価金額', '更新者', '更新日', 'メモ'];
function 先方売価_帳簿_() { return 写し_帳簿_('関連会社売価', 先方売価列).getSheets()[0]; }
function 先方売価_読む(伝票番号) {
  var who = 画面_利用者_(); var sh = 先方売価_帳簿_(); var v = sh.getDataRange().getValues(); var out = [];
  for (var i = 1; i < v.length; i++) { if (String(v[i][0]) !== String(伝票番号)) continue;
    out.push({ 会社: v[i][1], 単価: v[i][2], 金額: v[i][3], 更新者: v[i][4], 更新日: (v[i][5] instanceof Date) ? v[i][5].toISOString() : String(v[i][5] || ''), メモ: v[i][6] }); }
  return { ok: true, user: who.email, 行: out };
}
// ------------------------------------------------------- TEHAI-1: 手配（保管庫「手配」。伝票番号ごとに JSON 1 つ）
//   { 用紙:{1:{k:'仕入'|'在庫'|'外注', who:''}}, 印刷:{1:{k:'社内'|'外注', who:''}}, 加工:{…}, 発送:{how:'', who:''}, 箱:{perbox:0, boxes:0} }
var 手配列 = ['伝票番号', 'json', 'at', 'by'];
function 手配_帳簿_() { return 写し_帳簿_('手配', 手配列).getSheets()[0]; }
function 手配_読む(伝票番号) {
  var who = 画面_利用者_(); var no = String(伝票番号 || '').trim(); if (!no) throw new Error('伝票番号がありません');
  var sh = 手配_帳簿_(); var v = sh.getDataRange().getValues();
  for (var i = 1; i < v.length; i++) {
    if (String(v[i][0]) !== no) continue;
    var o = {}; try { o = JSON.parse(v[i][1] || '{}') || {}; } catch (e) { o = {}; }
    return { ok: true, user: who.email, 手配: o, at: (v[i][2] instanceof Date) ? v[i][2].toISOString() : String(v[i][2] || ''), by: String(v[i][3] || '') };
  }
  return { ok: true, user: who.email, 手配: null };
}
/** MITEI-1: 全伝票の 仕様未確定の理由・未発注の数（案件管理表の列と絞り用。小さい） */
function 手配_一覧() {
  var who = 画面_利用者_(); var sh = 手配_帳簿_(); var v = sh.getDataRange().getValues(); var out = {};
  for (var i = 1; i < v.length; i++) {
    var no = String(v[i][0] || ''); if (!no) continue; var o = {}; try { o = JSON.parse(v[i][1] || '{}') || {}; } catch (e) { continue; }
    var mt = o.未確定 || {}; var ks = Object.keys(mt).filter(function (x) { return x !== 'memo' && mt[x]; }); var nb = 0;
    ['用紙', '印刷', '加工'].forEach(function (g) { Object.keys(o[g] || {}).forEach(function (n) { var x = o[g][n]; if (x && ((g === '用紙' && x.k !== '在庫') || x.k === '外注') && !(x.ord && x.ord.done)) nb++; }); });
    var jz = o.事前 || {};
    // SHIIRE-1: 用紙の 仕入／外注 行（紙の写しがあるもの）を Hub の仕入発注へ
    var 用紙 = []; Object.keys(o.用紙 || {}).forEach(function (n) { var x = o.用紙[n]; if (!x || x.k === '在庫' || !x.紙) return; 用紙.push({ n: n, k: x.k, who: x.who || '', 紙: x.紙, ord: x.ord || null }); });
    // GAICHU-2: 外注の行（写しがあるもの）を Hub の外注発注へ
    var 外注 = []; Object.keys(o.外注 || {}).forEach(function (i2) { var x = o.外注[i2]; if (!x || !x.写し || !(x.写し.会社名 || x.写し.発注内容)) return; 外注.push({ i: i2, 写し: x.写し, ord: x.ord || null }); });
    if (ks.length || nb || (mt.memo && String(mt.memo).trim()) || jz.依頼ID || 用紙.length || 外注.length || o.製造区分 || o.納期区分) out[no] = { 未確定: ks, memo: mt.memo || '', 未発注: nb, 依頼ID: jz.依頼ID || '', 用紙: 用紙, 外注: 外注, 案件: o.案件 || null, 製造区分: o.製造区分 || '', 納期区分: o.納期区分 || '', 先方: o.先方 || null, at: (v[i][2] instanceof Date) ? v[i][2].toISOString() : String(v[i][2] || '') };
  }
  return { ok: true, user: who.email, 一覧: out };
}
/** SHIIRE-1: Hub の仕入発注から 発注済／取り消し を手配に書く（用紙[n].ord）。誰が・いつ */
function 手配_発注済(伝票番号, 種, n, done) {
  var who = 画面_利用者_(); 伝票番号 = String(伝票番号 || '').trim(); 種 = String(種 || '用紙'); n = String(n || ''); if (!伝票番号 || !n) throw new Error('伝票番号と n がありません');
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var sh = 手配_帳簿_(); var v = sh.getDataRange().getValues(); var at = -1, o = {};
    for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === 伝票番号) { at = i + 1; try { o = JSON.parse(v[i][1] || '{}') || {}; } catch (e) { o = {}; } break; } }
    o[種] = o[種] || {}; o[種][n] = o[種][n] || { k: 種 === '用紙' ? '仕入' : '外注', who: '' };
    o[種][n].ord = (done === false || done === 'false' || done === 0) ? null : { done: true, at: new Date().toISOString(), by: who.email || '', hub: true };
    var js = JSON.stringify(o), now = new Date().toISOString();
    if (at > 0) sh.getRange(at, 2, 1, 3).setValues([[js, now, who.email || '']]); else sh.appendRow([伝票番号, js, now, who.email || '']);
    return { ok: true, user: who.email, 手配: o };
  } finally { lock.releaseLock(); }
}
// ═══════════ MASTER-1: マスタ ═══════════
// FileMaker のマスタ（用紙マスタ・得意先マスタ）を Hub から直す。本多さん・福永さんだけ。何を直したかは log_ に残す
var 書けるマスタ = ['用紙マスタ', '得意先マスタ'];
var マスタ管理者 = ['honda@tokiwap.co.jp', 'fukunaga@tokiwap.co.jp'];
function マスタ管理者か_(who) { if (マスタ管理者.indexOf(String(who.email || '').toLowerCase()) < 0) throw new Error('マスタの書き込みは本多さん・福永さんだけです'); }
function マスタ_書く(layout, recordId, 項目, 前) {
  var who = 画面_利用者_(); マスタ管理者か_(who);
  if (書けるマスタ.indexOf(layout) < 0) throw new Error('そのマスタは書けません: ' + layout);
  if (!recordId) throw new Error('recordId がありません'); 項目 = 項目 || {}; if (!Object.keys(項目).length) throw new Error('直す内容がありません');
  var got = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records/' + recordId); if (got.code !== '0') throw new Error('読めません (' + got.code + ') ' + got.message);
  var d = (got.response.data || [])[0]; if (!d) throw new Error('見つかりません');
  var r = update_(layout, recordId, d.modId, 項目, who); if (r.conflict) throw new Error('読み込んだあとに誰かが直しています。読み直してください');
  // 用紙の単価を直したら履歴に残す
  try { if (layout === '用紙マスタ' && 項目['単価'] !== undefined && String(項目['単価']) !== String(d.fieldData['単価'] || '')) Hubマスタ_書く('用紙単価履歴', { 品名: d.fieldData['品名'] || '', 種類: d.fieldData['種類'] || '', メーカー: d.fieldData['メーカー'] || '', 旧単価: d.fieldData['単価'] || '', 新単価: 項目['単価'], 有効日: 項目['有効日'] || 日付_(new Date()), 誰が: who.email, 日時: new Date().toISOString() }); } catch (e) {}
  // PAPERM-1: 配っているマスタの写し（Drive の json）も同じ値にしておく（次に開く人が古い単価を見ないように）
  try { var it = 写し_フォルダ_().getFilesByName(マスタ_json名_(layout)); if (it.hasNext()) { var fj = it.next(); var j = JSON.parse(fj.getBlob().getDataAsString('UTF-8')); (j.行 || []).forEach(function (r) { if (String(r._recordId) === String(recordId)) Object.keys(項目).forEach(function (k) { r[k] = String(項目[k]); }); }); fj.setContent(JSON.stringify(j)); } } catch (e) { Logger.log('マスタ json: ' + e.message); }
  return { ok: true, user: who.email, recordId: recordId };
}
function マスタ_作る(layout, 項目) {
  var who = 画面_利用者_(); マスタ管理者か_(who);
  if (書けるマスタ.indexOf(layout) < 0) throw new Error('そのマスタは書けません: ' + layout);
  var send = {}; Object.keys(項目 || {}).forEach(function (k) { if (項目[k] !== '' && 項目[k] != null) send[k] = String(項目[k]); });
  if (!Object.keys(send).length) throw new Error('内容がありません');
  var r = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records', 'post', { fieldData: send });
  if (r.code !== '0') throw new Error('作成に失敗 (' + r.code + ') ' + r.message);
  log_(who, layout, r.response.recordId, send, {});
  return { ok: true, user: who.email, recordId: r.response.recordId };
}
// Hub だけのマスタ（封筒・ユーザー名・基本原価・用紙単価履歴）。保管庫「Hubマスタ_<名>」に 1 行＝1 件（id, json, at, by）
var Hubマスタ名 = ['封筒', 'ユーザー名', '基本原価', '用紙単価履歴', '原価テーブル', '画面項目', '用紙在庫', '先方担当', '持参書類', '用紙統合', '表示マスタ', '用紙廃版'];   // DISP-1: 表示マスタ（品目ごとに出す・隠す欄）   // PAPERM-1: 用紙統合（同じ紙の重複を「正」にまとめる。FileMaker のマスタは消さない）   // TANTO-1: 先方担当（得意先→ユーザー名→部・課・係→氏名）   // ZAIKO-1: 用紙在庫（主要用紙のおおまかな在庫）   // KAKAKU-2: 原価テーブル（価格ガイド）／HIDE-1: 画面項目（退避と使われ方）
var Hubマスタ列 = ['id', 'json', 'at', 'by', '消'];
function Hubマスタ_帳簿_(名) { if (Hubマスタ名.indexOf(名) < 0) throw new Error('知らないマスタです: ' + 名); return 写し_帳簿_('Hubマスタ_' + 名, Hubマスタ列).getSheets()[0]; }
function Hubマスタ_一覧(名) {
  var who = 画面_利用者_(); var sh = Hubマスタ_帳簿_(名); var v = sh.getDataRange().getValues(); var out = [];
  for (var i = 1; i < v.length; i++) { if (v[i][4]) continue; var o = {}; try { o = JSON.parse(v[i][1] || '{}') || {}; } catch (e) { continue; } o.id = String(v[i][0]); o.at = (v[i][2] instanceof Date) ? v[i][2].toISOString() : String(v[i][2] || ''); out.push(o); }
  return { ok: true, user: who.email, 名: 名, 行: out };
}
function Hubマスタ_書く(名, 行) {
  var who = 画面_利用者_(); var sh = Hubマスタ_帳簿_(名); 行 = 行 || {}; var id = String(行.id || '').trim() || ('H' + Date.now() + Math.floor(Math.random() * 1000));
  var o = {}; Object.keys(行).forEach(function (k) { if (k !== 'id' && k !== 'at') o[k] = 行[k]; }); var js = JSON.stringify(o); var now = new Date().toISOString();
  var v = sh.getDataRange().getValues();
  for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === id) { sh.getRange(i + 1, 2, 1, 4).setValues([[js, now, who.email || '', '']]); return { ok: true, user: who.email, id: id, 更新: true }; } }
  sh.appendRow([id, js, now, who.email || '', '']); return { ok: true, user: who.email, id: id, 更新: false };
}
function Hubマスタ_まとめて書く(名, 行s) {
  var who = 画面_利用者_(); var sh = Hubマスタ_帳簿_(名); 行s = 行s || []; var v = sh.getDataRange().getValues(); var pos = {}; for (var i = 1; i < v.length; i++) pos[String(v[i][0])] = i + 1;
  var now = new Date().toISOString(); var add = [], upd = 0;
  行s.forEach(function (行) { var id = String(行.id || '').trim() || ('H' + Date.now() + Math.floor(Math.random() * 100000)); var o = {}; Object.keys(行).forEach(function (k) { if (k !== 'id' && k !== 'at') o[k] = 行[k]; }); var js = JSON.stringify(o);
    if (pos[id]) { sh.getRange(pos[id], 2, 1, 4).setValues([[js, now, who.email || '', '']]); upd++; } else add.push([id, js, now, who.email || '', '']); });
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 5).setValues(add);
  return { ok: true, user: who.email, 追加: add.length, 更新: upd };
}
function Hubマスタ_消す(名, id) {
  var who = 画面_利用者_(); var sh = Hubマスタ_帳簿_(名); var v = sh.getDataRange().getValues();
  for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === String(id)) { sh.getRange(i + 1, 5).setValue('消 ' + who.email + ' ' + new Date().toISOString()); return { ok: true, user: who.email }; } }
  return { ok: true, user: who.email, 無い: true };
}

/** HIDE-1: 画面項目の退避・戻す・削除。1 行＝1 項目 { id, label, 状態(表示|退避|削除), 退避日, 戻し日, 削除日, 履歴[], 入力数, 変更数, 最終入力, 最終使用 } */
function 画面項目_退避(id, label, 状態) {
  var who = 画面_利用者_(); id = String(id || '').trim(); if (!id) throw new Error('id がありません');
  if (['表示', '退避', '削除'].indexOf(状態) < 0) throw new Error('状態は 表示／退避／削除 のどれか');
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var rows = Hubマスタ_一覧('画面項目').行; var cur = null; rows.forEach(function (r) { if (String(r.id) === id) cur = r; });
    cur = cur || { id: id, label: label || id, 履歴: [] }; if (label) cur.label = label;
    var d = new Date().toISOString(); cur.状態 = 状態;
    if (状態 === '退避') cur.退避日 = d; else if (状態 === '表示') cur.戻し日 = d; else cur.削除日 = d;
    (cur.履歴 = cur.履歴 || []).push({ 状態: 状態, 日: d, 誰: who.email || '' }); if (cur.履歴.length > 50) cur.履歴 = cur.履歴.slice(-50);
    Hubマスタ_書く('画面項目', cur); return { ok: true, user: who.email, 行: cur };
  } finally { lock.releaseLock(); }
}
/** HIDE-1: 使われ方を足す。rows = [{ id, label, 入力, 変更 }]。日付は今日 */
function 画面項目_使った(rows) {
  var who = 画面_利用者_(); rows = rows || []; if (!rows.length) return { ok: true, user: who.email, 件数: 0 };
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var all = Hubマスタ_一覧('画面項目').行; var by = {}; all.forEach(function (r) { by[String(r.id)] = r; });
    var d = new Date().toISOString().slice(0, 10); var out = [];
    rows.forEach(function (u) { var id = String(u.id || '').trim(); if (!id) return; var r = by[id] || { id: id, label: u.label || id, 状態: '表示' }; if (!r.label && u.label) r.label = u.label;
      var a = Number(u.入力) || 0, b = Number(u.変更) || 0; if (!a && !b) return;
      r.入力数 = (Number(r.入力数) || 0) + a; r.変更数 = (Number(r.変更数) || 0) + b; r.最終使用 = d; if (a) r.最終入力 = d; if (!r.記録開始) r.記録開始 = d; by[id] = r; out.push(r); });
    if (out.length) Hubマスタ_まとめて書く('画面項目', out);
    return { ok: true, user: who.email, 件数: out.length };
  } finally { lock.releaseLock(); }
}

/** TANKA-1: 過去 N 年の受注（写し 受注_<年>）から、単価分析に要る列だけ返す。列は固定・行は配列（軽くするため） */
var 単価列 = ['伝票番号', '起票日', '得意先コード', '製品名', '品種', 'サイズ横', 'サイズ縦', '色数1', '色MAX1', 'パーツ数', '紙質1', '製本加工', '横ミシン1', '縦ミシン1', '合計数1', '売価金額', '売価単価', '用紙代', '版代', '梱包代', '配送代', '印刷代', '加工賃', '人件費', '合計金額', '案件区分', 'マージナルパンチa1', 'ファイル穴1', '種類1', '中間横ミシン1'];
function 単価_集計(年数) {
  var who = 画面_利用者_(); var n = Math.max(1, Math.min(5, Number(年数) || 3)); var y0 = new Date().getFullYear();
  var out = [];
  for (var y = y0 - n + 1; y <= y0; y++) {
    var sh; try { sh = 写し_開く_(写し.年別名 + y); } catch (e) { continue; }
    var last = sh.getLastRow(); if (last < 2) continue;
    var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String); var pos = 単価列.map(function (c) { return head.indexOf(c); });
    var cols = {}; pos.forEach(function (ci, i) { if (ci < 0) return; cols[i] = sh.getRange(2, ci + 1, last - 1, 1).getValues(); });
    for (var r = 0; r < last - 1; r++) {
      var row = 単価列.map(function (c, i) { var v = cols[i] ? cols[i][r][0] : ''; if (v instanceof Date) v = 日付_(v); return v === null || v === undefined ? '' : (typeof v === 'number' ? v : String(v)); });
      var kb = String(row[25] || ''); if (kb && kb !== '受注') continue;
      if (!Number(row[15]) || !Number(row[14])) continue;   // 売価金額・数量が無いものは除く
      out.push(row);
    }
  }
  return { ok: true, user: who.email, 列: 単価列, 行: out, 件数: out.length, 年: n };
}
/** SPEC-1: 手配（事前情報・未確定・手配）を 元 → 先 に写す。先に既にあれば触らない */
function 手配_写す(元, 先) {
  var who = 画面_利用者_(); var a = String(元 || '').trim(), b = String(先 || '').trim(); if (!a || !b || a === b) return { ok: true, user: who.email, 写した: false };
  var sh = 手配_帳簿_(); var v = sh.getDataRange().getValues(); var src = null, has = false;
  for (var i = 1; i < v.length; i++) { var no = String(v[i][0]); if (no === a) src = v[i][1]; if (no === b) has = true; }
  if (!src || has) return { ok: true, user: who.email, 写した: false, 理由: has ? '先に既にある' : '元に無い' };
  var o = {}; try { o = JSON.parse(src || '{}') || {}; } catch (e) { o = {}; }
  // 発注済みの印は新しい番号では消す（また発注するので）
  ['用紙', '印刷', '加工'].forEach(function (g) { Object.keys(o[g] || {}).forEach(function (n) { if (o[g][n]) delete o[g][n].ord; }); }); delete o.外注;
  o.写し元 = a;
  sh.appendRow([b, JSON.stringify(o), new Date().toISOString(), who.email]);
  return { ok: true, user: who.email, 写した: true };
}
/** SPEC-1: 仕様書（お客様の仕様書・見積依頼書）を Drive に置く。写しフォルダ/仕様書/<番号 or 依頼ID>/ */
function 仕様書_フォルダ_(番号) {
  var f = 写し_フォルダ_(); var it = f.getFoldersByName('仕様書'); var s = it.hasNext() ? it.next() : f.createFolder('仕様書');
  var nm = String(番号 || '').replace(/[\\\/:*?"<>|]/g, '_').trim() || '不明'; var it2 = s.getFoldersByName(nm); return it2.hasNext() ? it2.next() : s.createFolder(nm);
}
function 仕様書_置く(番号, 名, mime, base64) {
  var who = 画面_利用者_(); if (!番号 || !base64) throw new Error('番号とファイルが要ります');
  var bytes = Utilities.base64Decode(base64); if (bytes.length > 25 * 1024 * 1024) throw new Error('25MB を超えています');
  var folder = 仕様書_フォルダ_(番号); var nm = String(名 || 'file').replace(/[\\\/:*?"<>|]/g, '_');
  var base = nm.replace(/(\.[^.]+)$/, ''), ext = (nm.match(/(\.[^.]+)$/) || ['', ''])[1], k = 1, fin = nm;
  while (folder.getFilesByName(fin).hasNext()) { k++; fin = base + ' (' + k + ')' + ext; }
  var f = folder.createFile(Utilities.newBlob(bytes, mime || 'application/octet-stream', fin));
  return { ok: true, user: who.email, file: { id: f.getId(), name: f.getName(), url: f.getUrl(), size: f.getSize(), at: new Date().toISOString() }, folderUrl: folder.getUrl() };
}
function 仕様書_一覧(番号) {
  var who = 画面_利用者_(); if (!番号) return { ok: true, user: who.email, files: [] };
  var f = 写し_フォルダ_(); var it = f.getFoldersByName('仕様書'); if (!it.hasNext()) return { ok: true, user: who.email, files: [] };
  var nm = String(番号).replace(/[\\\/:*?"<>|]/g, '_').trim(); var it2 = it.next().getFoldersByName(nm); if (!it2.hasNext()) return { ok: true, user: who.email, files: [] };
  var folder = it2.next(); var fs = folder.getFiles(), out = [];
  while (fs.hasNext() && out.length < 50) { var x = fs.next(); out.push({ id: x.getId(), name: x.getName(), url: x.getUrl(), size: x.getSize(), at: x.getLastUpdated().toISOString() }); }
  out.sort(function (a, b) { return a.at < b.at ? 1 : -1; });
  return { ok: true, user: who.email, files: out, folderUrl: folder.getUrl() };
}
function 手配_書く(伝票番号, 手配) {
  var who = 画面_利用者_(); var no = String(伝票番号 || '').trim(); if (!no) throw new Error('伝票番号がありません');
  var js = JSON.stringify(手配 || {}); if (js.length > 40000) throw new Error('手配が大きすぎます');
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var sh = 手配_帳簿_(); var v = sh.getDataRange().getValues(); var now = new Date().toISOString();
    for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === no) { sh.getRange(i + 1, 2, 1, 3).setValues([[js, now, who.email]]); return { ok: true, user: who.email, 更新: true }; } }
    sh.appendRow([no, js, now, who.email]); return { ok: true, user: who.email, 更新: false };
  } finally { lock.releaseLock(); }
}
// ------------------------------------------------------- SEIZO-7: 製造指示書の出力記録（QR の確認用。保管庫「製造指示書出力」）
var 指示書列 = ['id', '伝票番号', 'n', 'at', 'by', 'pc', 'comment', 'kind'];   // QR-2: kind = seizo（製造）／gaichu（外注）。空は seizo
function 指示書_帳簿_() { return 写し_帳簿_('製造指示書出力', 指示書列).getSheets()[0]; }
function 指示書_記録(記録) {
  var who = 画面_利用者_(); 記録 = 記録 || {};
  var no = String(記録['伝票番号'] || 記録.fmNo || '').trim(); var id = String(記録.id || '').trim();
  if (!no || !id) throw new Error('伝票番号と id が要ります');
  var sh = 指示書_帳簿_(); var v = sh.getDataRange().getValues();
  for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === id) return { ok: true, user: who.email, 既に: true }; }
  sh.appendRow([id, no, Number(記録.n || 0), String(記録.at || new Date().toISOString()), String(記録.by || who.email || ''), String(記録.pc || ''), String(記録.comment || '').slice(0, 500), String(記録.kind || 'seizo')]);
  return { ok: true, user: who.email };
}
function 指示書_確認(伝票番号, 記録id, kind) {
  var no = String(伝票番号 || '').trim(); var id = String(記録id || 'latest').trim(); kind = String(kind || 'seizo');
  if (!no) return { status: 'none', why: '伝票番号がありません' };
  var sh = 指示書_帳簿_(); var v = sh.getDataRange().getValues(); var recs = [];
  for (var i = 1; i < v.length; i++) { if (String(v[i][1]) !== no) continue; if (String(v[i][7] || 'seizo') !== kind) continue; recs.push({ id: String(v[i][0]), n: Number(v[i][2] || 0), at: (v[i][3] instanceof Date) ? v[i][3].toISOString() : String(v[i][3] || ''), pc: String(v[i][5] || '') }); }
  recs.sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : 0; });
  var last = recs[recs.length - 1] || null;
  if (!last) return { status: 'none', 伝票番号: no, why: 'まだ' + (kind === 'gaichu' ? '外注' : '製造') + '指示書を出していません' };
  var mine = id === 'latest' ? last : (recs.filter(function (r) { return r.id === id; })[0] || null);
  if (!mine) return { status: 'old', 伝票番号: no, lastN: last.n, lastAt: last.at, why: 'この紙の出力記録が見つかりません。最新は 第' + last.n + '回' };
  if (mine.id !== last.id) return { status: 'old', 伝票番号: no, n: mine.n, at: mine.at, lastN: last.n, lastAt: last.at, why: 'この紙は 第' + mine.n + '回。最新は 第' + last.n + '回' };
  // 出力のあとに直っているか: FileMaker の修正日（日付）と、Hub からの変更の記録（日時）
  var lay = LAYOUTS.juchu; var at = new Date(last.at); var 出力日 = new Date(at.getFullYear(), at.getMonth(), at.getDate());
  var why = '';
  try {
    var f = find_(lay, [{ '伝票番号': '==' + no }], 1, 1, null);
    if (f.records.length) {
      var rec = f.records[0]; var m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(String(rec.fields['修正日'] || ''));
      if (m) { var d = new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])); if (d > 出力日) why = 'FileMaker の修正日 ' + rec.fields['修正日'] + ' が出力（' + 日付_(at) + '）より後'; }
      if (!why) {
        var h = 画面_履歴_誰でも_(rec.recordId); var after = h.filter(function (x) { return new Date(x.日時) > at; });
        if (after.length) why = 'Hub で ' + after.length + ' 項目が出力より後に直っています';
      }
    }
  } catch (e) { why = ''; }
  if (why) return { status: 'stale', 伝票番号: no, n: mine.n, at: mine.at, why: why };
  return { status: 'ok', 伝票番号: no, n: mine.n, at: mine.at, pc: mine.pc };
}
/** 画面_履歴 のサインイン不要版（項目名と日時だけ。値は返さない） */
function 画面_履歴_誰でも_(recordId) {
  var lay = LAYOUTS.juchu; var sh = 記録の置き場_().getSheets()[0]; var last = sh.getLastRow(); if (last < 2) return [];
  var from = Math.max(2, last - 4000 + 1); var v = sh.getRange(from, 1, last - from + 1, 7).getValues(); var out = [];
  for (var i = v.length - 1; i >= 0; i--) { var r = v[i]; if (String(r[3]) !== String(recordId) || String(r[2]) !== lay) continue;
    var sent = {}; try { sent = JSON.parse(r[5] || '{}'); } catch (e) {}
    var 日時 = (r[0] instanceof Date) ? r[0].toISOString() : String(r[0]);
    Object.keys(sent).forEach(function (k) { out.push({ 日時: 日時, 項目: k }); }); if (out.length > 300) break; }
  return out;
}
/** GRP-2: 関連会社売価の全行（案件管理表の列に出す用。伝票番号 → 会社ごとの単価・金額） */
function 先方売価_一覧() {
  var who = 画面_利用者_(); var sh = 先方売価_帳簿_(); var v = sh.getDataRange().getValues(); var out = [];
  for (var i = 1; i < v.length; i++) { if (!v[i][0]) continue;
    out.push({ 伝票番号: String(v[i][0]), 会社: v[i][1], 単価: v[i][2], 金額: v[i][3], 更新者: String(v[i][4] || '').split('@')[0], 更新日: (v[i][5] instanceof Date) ? v[i][5].toISOString() : String(v[i][5] || '') }); }
  return { ok: true, user: who.email, 行: out };
}
function 先方売価_書く(伝票番号, 会社, 単価, 金額, メモ) {
  var who = 画面_利用者_();
  // SPLOCK-1（12/6）: 直せるのは その関連会社（自社のアカウント）と 本多・福永。トキワ印刷（@tokiwap.co.jp）のほかの人は見るだけ
  var em_ = String(who.email || '').toLowerCase();
  if (/@tokiwap\.co\.jp$/.test(em_) && マスタ管理者.indexOf(em_) < 0) throw new Error('参考価格（関連会社の売価）を直せるのはその関連会社と本多さん・福永さんだけです'); 伝票番号 = String(伝票番号 || '').trim(); if (!伝票番号) throw new Error('伝票番号が要ります');
  var sh = 先方売価_帳簿_(); var v = sh.getDataRange().getValues(); var at = 0;
  for (var i = 1; i < v.length; i++) { if (String(v[i][0]) === 伝票番号 && String(v[i][1]) === String(会社 || '')) { at = i + 1; break; } }
  var n = function (x) { return (x === '' || x === null || x === undefined) ? '' : Number(String(x).replace(/,/g, '')); };
  var row = [伝票番号, String(会社 || ''), n(単価), n(金額), who.email, new Date(), String(メモ || '')];
  if (at) sh.getRange(at, 1, 1, row.length).setValues([row]); else sh.appendRow(row);
  log_(who, '関連会社売価', 伝票番号, { 会社: 会社, 先方売価単価: n(単価), 先方売価金額: n(金額) }, {});
  return { ok: true, user: who.email };
}

function 番号と段階を入れる_(lay, rec, 案件ID, 種別, who) {
  var upd = { '案件ID': 案件ID, '案件区分': 種別 };
  var def = 段階[種別];
  if (def.欄) upd[def.欄] = 次の番号_(lay, 案件ID, 種別);
  var ini = 段階の初期値[種別] || {};
  Object.keys(ini).forEach(function (k) { upd[k] = ini[k]; });

  var r = update_(lay, rec.recordId, rec.modId, upd, who);
  if (r.conflict) throw new Error('番号を入れる途中で衝突しました');
  return r;
}

function handle_(action, req, who) {
  if (/^やること_/.test(String(action || ''))) return やること_入口_(action, req, who);   // YARUKOTO-1: 定期のやること・来たらやること・案件（yarukoto.js。FileMaker にはさわらない）
  switch (action) {
    case 'ping':   return { db: FM_DB, screens: Object.keys(LAYOUTS) };
    case 'fields': return fieldInfo_(layoutOf_(req.screen));
    case 'layouts': { var r = fmCall_('/layouts'); if (r.code !== '0') throw new Error(r.message); return r.response.layouts; }   // 読むだけ: レイアウトの一覧
    case 'layoutFields': { var q = fmCall_('/layouts/' + encodeURIComponent(req.layout)); if (q.code !== '0') throw new Error(q.message); return q.response.fieldMetaData.map(function (f) { return f.name + ':' + f.result; }); }
    case 'layoutFind': return find_(req.layout, req.query, Number(req.limit || 20), 1, req.sort || null);   // 読むだけ: どのレイアウトでも探す
    case '記録_末尾': { var sh0 = 記録の置き場_().getSheets()[0]; var n0 = Number(req.n || 10), last0 = sh0.getLastRow(); if (last0 < 2) return []; var from0 = Math.max(2, last0 - n0 + 1); return sh0.getRange(from0, 1, last0 - from0 + 1, 7).getValues(); }
    case 'マスタ_一覧': return マスタ_読む_(req.layout);   // 読むだけ（得意先は 60 秒かかる。ふだんは マスタ_配る）
    case 'layoutPeek': { var g = fmCall_('/layouts/' + encodeURIComponent(req.layout) + '/records?_limit=' + Number(req.limit || 3)); if (g.code !== '0') throw new Error(g.message); return (g.response.data || []).map(function (d) { return d.fieldData; }); }
    case 'get':    return getByDenpyo_(layoutOf_(req.screen), req.denpyo);
    case 'find':   return find_(layoutOf_(req.screen), req.query, req.limit, req.offset, req.sort);
    case 'update': return update_(layoutOf_(req.screen), req.recordId, req.modId, req.fields, who);

    // 受注入力の画面から呼ぶもの。google.script.run と同じ中身を fetch でも使えるようにした
    case '画面_読み込み':     return 画面_読み込み(req['番号'], req['軽く'] === true || req['軽く'] === 'true');
    case '画面_付属':         return 画面_付属(req['伝票番号'], req.recordId, req['候補']);   // FAST-2: 外注・変更履歴・先方売価を 1 往復で／DIFF-1: 候補は Hub の索引から
    case '画面_recordIdで読む': return 画面_recordIdで読む(req.recordId);
    case '画面_保存':         return 画面_保存(req.recordId, req.modId, req.fields, req['元'], req['強制']);
    case '写し_差分':         return 写し_差分(req['日付']);
    case '受注_集計':         return 受注_集計(req['条件']);   // JUCHU-SUM-1: ホームの照合（FileMaker を直接数える）
    case '画面_新規案件':     return 画面_新規案件(req['種別'], req['初期値']);
    case '画面_新規段階':     return 画面_新規段階(req['案件ID'], req['種別'], req['初期値']);   // HUBMITSU-1: 初期値 { P番号, P番号ヒント }
    case '画面_Repeat登録':   return 画面_Repeat登録(req.recordId);
    case '画面_流用新規':     return 画面_流用新規(req.recordId, req['種別'], req['同じ案件'], req['初期値']);   // RYUYO-1／HUBMITSU-1
    case '見積_索引':         return 見積_索引();                                        // HUBMITSU-1: Hub の見積（予算見積・見積）の一覧
    case '見積_受注化':       return 見積_受注化(req['番号']);                           // HUBMITSU-1: 見積の内容で FileMaker に受注伝票を起こす
    case '見積_種別変更':     return 見積_種別変更(req['番号'], req['種別']);             // KUBUN-CHANGE: 予算見積 ⇔ 見積
    case '見積_状態':         return 見積_状態(req['番号'], req['状態']);                // HUBMITSU-1: 見積中／提出済／失注／保留
    case '見積_P番号を揃える': return 見積_P番号を揃える(req['P番号']);                  // HUBMITSU-1: Hub 本体が付けた P番号を知らせる
    case '画面_削除':         return 画面_削除(req.recordId, req.modId);
    case '画面_案件にまとめる': return 画面_案件にまとめる(req.recordIds, req['案件ID'], req['確認']);   // FMHUB-21: 選んだ伝票の 案件ID を揃える
    case '画面_履歴':         return 画面_履歴(req.recordId, req['伝票番号']);          // GRP-1: 伝票ごとの変更履歴（読むだけ）
    case '先方売価_読む':     return 先方売価_読む(req['伝票番号']);                  // GRP-1: 関連会社の売価（Hub 側）
    case '先方売価_書く':     return 先方売価_書く(req['伝票番号'], req['会社'], req['単価'], req['金額'], req['メモ']);
    case '先方売価_一覧':     return 先方売価_一覧();                                    // GRP-2
    case '指示書_記録':       return 指示書_記録(req['記録']);                            // SEIZO-7
    case '手配_読む':         return 手配_読む(req['伝票番号']);                          // TEHAI-1
    case '手配_書く':         return 手配_書く(req['伝票番号'], req['手配']);             // TEHAI-1
    case '手配_一覧':         return 手配_一覧();                                        // MITEI-1
    case '手配_発注済':       return 手配_発注済(req['伝票番号'], req['種'], req.n, req.done);   // SHIIRE-1
    case '単価_集計':         return 単価_集計(req['年数']);                             // TANKA-1
    case 'マスタ_書く':       return マスタ_書く(req.layout, req.recordId, req['項目'], req['前']);   // MASTER-1
    case 'マスタ_作る':       return マスタ_作る(req.layout, req['項目']);
    case 'Hubマスタ_一覧':    return Hubマスタ_一覧(req['名']);
    case 'Hubマスタ_書く':    return Hubマスタ_書く(req['名'], req['行']);
    case 'Hubマスタ_まとめて書く': return Hubマスタ_まとめて書く(req['名'], req['行']);
    case 'Hubマスタ_消す':    return Hubマスタ_消す(req['名'], req.id);
    case '手配_写す':         return 手配_写す(req['元'], req['先']);                     // SPEC-1: 段階・Repeat で新しい番号へ
    case '仕様書_置く':       return 仕様書_置く(req['番号'], req['名'], req['mime'], req['base64']);   // SPEC-1
    case '仕様書_一覧':       return 仕様書_一覧(req['番号']);                            // SPEC-1
    case '画面_外注':         return 画面_外注(req['伝票番号']);
    case '画面_外注保存':     return 画面_外注保存(req.recordId, req.modId, req['行']);
    case '画面_外注作成':     return 画面_外注作成(req['伝票番号'], req['行']);
    case '画面_全項目':       return 画面_全項目(req.recordId);
    case '予定_一覧':         return 予定_一覧(req['開始'], req['終了']);
    case '予定_作る':         return 予定_作る(req['日付'], req['タイトル'], req['時刻']);
    case '予定_保存':         return 予定_保存(req.recordId, req.modId, req.fields);
    case '予定_削除':         return 予定_削除(req.recordId);
    case '画面_配送登録':     return 画面_配送登録(req.recordId, req['担当'], req['日付'], req['メモ'], req['印'], req['分類']);
    case '予定_探す':         return 予定_探す(req['キーワード']);   // YOTEI-1
    case '用紙注文_一覧':     return 用紙注文_一覧(req['件数']);
    case '用紙注文_読む':     return 用紙注文_読む(req['発注番号']);
    case '用紙注文_作る':     return 用紙注文_作る(req.fields);
    case '用紙注文_保存':     return 用紙注文_保存(req.recordId, req.modId, req.fields);
    case '用紙注文_削除':     return 用紙注文_削除(req.recordId);
    case 'マスタ_配る':       return マスタ_配る(req.layout);
    case '用紙_使用回数':     return 用紙_使用回数(req['作り直す'] === true || req['作り直す'] === 'true');   // PAPER-USE-1
    case 'ドライブ直下_調べる':   return ドライブ直下_調べる(req['以降']);   // ROOT-TIDY-1
    case '記録_一覧':         return 記録_一覧(req['番号たち'], req['案件IDたち']);   // KIROKU-1
    case '記録_書く':         return 記録_書く(req['行']);
    case '記録_消す':         return 記録_消す(req.id);
    case '保管_置く':         return 保管_置く(req['番号'], req['名'], req.mime, req.base64, req['区分']);   // STORE-1
    case '保管_一覧':         return 保管_一覧(req['番号']);
    case '保管_状態':         return 保管_状態();
    case '北上はがき':        return 北上はがき_画面(req['する']);   // HAGAKI-1
    case '保管_取る':         return 保管_取る(req.id, req['保管先']);   // NAIKO-1
    case 'ドライブ直下_片付ける': return ドライブ直下_片付ける(req['以降'], req['確認']);
    case 'マスタ_写す':       return マスタ_写す(req.layout);
    case '毎晩を登録':        { 写し_毎晩を登録(); return { ok: true }; }
    case '写し_毎晩':         return 写し_毎晩(req['以降']);
    case '索引_列を揃える':   return { ok: true, 足した: 索引の列を揃える_() };   // LOT-1: 手で動かす（毎晩の写しでも自動で走る）
    case '画面項目_退避':     return 画面項目_退避(req.id, req.label, req['状態']);           // HIDE-1
    case '画面項目_使った':   return 画面項目_使った(req.rows);                                // HIDE-1   // 手で動かす（止まっていた分の追いつき）。以降 'MM/DD/YYYY'
    case '共有ドライブを作る': {   // Google の共有ドライブを名前で作る（あれば返す）。実行者 info@tokiwap-group.com の権限で
      var nm = String(req['名前'] || '').trim(); if (!nm) throw new Error('名前が要ります');
      var have = Drive.Drives.list({ pageSize: 100 }).drives || [];
      var hit = have.filter(function (d) { return d.name === nm; })[0];
      if (hit) return { ok: true, 既存: true, id: hit.id, name: hit.name, url: 'https://drive.google.com/drive/folders/' + hit.id };
      var made = Drive.Drives.create({ name: nm }, Utilities.getUuid());
      return { ok: true, 既存: false, id: made.id, name: made.name, url: 'https://drive.google.com/drive/folders/' + made.id };
    }
    case '共有ドライブの件数': {   // 読むだけ: 共有ドライブ（id）の中のファイル数・フォルダ数を 1000 件ずつ数える。続き があれば再開
      var did = String(req['id'] || '').trim(); if (!did) throw new Error('id が要ります');
      var t0 = Date.now(), tok = req['続き'] || null, files = Number(req['ファイル'] || 0), folders = Number(req['フォルダ'] || 0), bytes = Number(req['バイト'] || 0), pages = 0;
      var sub = String(req['親'] || '');   // 任意: 特定フォルダ（id）配下だけ数えるときは q に parents は使えないので全体を数える
      do {
        var res = Drive.Files.list({ driveId: did, corpora: 'drive', includeItemsFromAllDrives: true, supportsAllDrives: true, pageSize: 1000, pageToken: tok,
                                     q: 'trashed = false', fields: 'nextPageToken, files(mimeType, size)' });
        (res.files || []).forEach(function (f) { if (f.mimeType === 'application/vnd.google-apps.folder') folders++; else { files++; bytes += Number(f.size || 0); } });
        tok = res.nextPageToken || null; pages++;
      } while (tok && Date.now() - t0 < 270 * 1000);
      return { id: did, ファイル: files, フォルダ: folders, 合計: files + folders, GB: Math.round(bytes / 1024 / 1024 / 1024 * 10) / 10, ページ: pages, 秒: Math.round((Date.now() - t0) / 1000), 続き: tok, 終わり: !tok };
    }
    case '共有ドライブ一覧': { return (Drive.Drives.list({ pageSize: 100 }).drives || []).map(function (d) { return { id: d.id, name: d.name }; }); }
    case '画面_一覧':         return 画面_一覧(req['条件']);
    // Hub 用の保管庫（FileMaker の写し）から読む。FileMaker を止めたあとの読み口
    case '写し_索引を配る':   return 写し_索引を配る();
    case '写し_一覧':         return 写し_一覧(req['条件']);
    case '写し_読み込み':     return 写し_読み込み(req['番号']);
    case '写し_状況':         return 写し_状況();
    case '写し_健康':         return 写し_健康();                 // UTSUSHI-CATCHUP: どこまで写せているか
    case '写し_追いつく':     { マスタ管理者か_(who); return 写し_追いつく(req['以降']); }
    case '外注_見回り':       { マスタ管理者か_(who); 外注_見回りを入れる_(); return { 直した: 外注_見回り() || [], トリガー: ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === '外注_見回り'; }).length }; }   // GAICHU-CODE-3: 手で 1 回まわす（本多さん・福永さん）   // 止まっていた分を追いつく（本多さん・福永さん）
    // GEN のデータも同じ保管庫へ
    case 'GEN_取り込み':      return GEN_取り込み(req['画面'], req['見出し'], req['鍵列'], req['行']);
    case 'GEN_ファイル取込':  { GEN_ファイルから取り込む(); return { ok: true }; }   // 保管庫の GEN取込_*.json を読み込む（エディタ不要）
    case '保管庫のファイル': {   // 読むだけ: 保管庫フォルダにあるファイル名（Drive に同期済みかの確認用）
      var pat = new RegExp(String(req['名前'] || '.')); var it2 = 写し_フォルダ_().getFiles(), out2 = [];
      while (it2.hasNext()) { var f2 = it2.next(); if (pat.test(f2.getName())) out2.push({ name: f2.getName(), size: f2.getSize(), updated: f2.getLastUpdated().toISOString() }); }
      return out2;
    }
    case 'GEN_一覧':          return GEN_一覧(req['画面'], req['絞り込み'], req['件数']);
    case 'GEN_状況':          return GEN_状況();
  }
  throw new Error('知らない action です: ' + action);
}

function layoutOf_(screen) {
  var lay = LAYOUTS[screen || 'juchu'];
  if (!lay) throw new Error('知らない画面です: ' + screen);
  return lay;
}


// ------------------------------------------------------- 誰が呼んだのか

/**
 * ブラウザから送られた Google の ID トークンを確かめ、社内の人かどうかを見る。
 * 社外・未サインインはここで全部止まる。
 */
function authorize_(req) {
  var props   = PropertiesService.getScriptProperties();
  var domains = (props.getProperty('ALLOWED_DOMAIN') || 'tokiwap-group.com,tokiwap.co.jp')
                  .split(',')
                  .map(function (d) { return d.trim().toLowerCase(); })
                  .filter(function (d) { return d; });

  var devKey = props.getProperty('DEV_KEY');
  if (devKey && req.devKey === devKey) {
    return { email: 'dev@' + domains[0], dev: true };   // 開発中だけの抜け道
  }

  // BOXLOGIN-1（12/12）: Box でログインした人の通行証（Hub が作ったもの）。Hub に確かめてもらう（鍵は配らない）。同じ通行証は期限まで覚える
  if (req.hubSession && !req.idToken) {
    var tok = String(req.hubSession), ck = 'hs_' + Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, tok, Utilities.Charset.UTF_8).map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
    var cache = CacheService.getScriptCache(), hit = cache.get(ck);
    if (hit) return { email: hit };
    var hub = props.getProperty('HUB_URL') || 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec';
    var hr = UrlFetchApp.fetch(hub, { method: 'post', contentType: 'text/plain', payload: JSON.stringify({ action: 'hubSessionCheck', hubSession: tok }), muteHttpExceptions: true, followRedirects: true });
    var hj = {}; try { hj = JSON.parse(hr.getContentText()); } catch (e) {}
    if (!hj || !hj.success || !hj.email) throw new Error('サインインが必要です（Box のログインが切れました）');
    var left = Math.floor((Number(hj.exp || 0) - Date.now()) / 1000);
    if (left > 30) cache.put(ck, String(hj.email).toLowerCase(), Math.min(left, 21600));
    return { email: String(hj.email).toLowerCase(), box: true };
  }
  if (!req.idToken) throw new Error('サインインが必要です');
  // BOXONLY-1（12/26）: Hub に入るのは Box だけ。逃げ道はスクリプト プロパティ GOOGLE_LOGIN=on（面付ツールは別の入口なので変わらない）
  if (String(props.getProperty('GOOGLE_LOGIN') || '').toLowerCase() !== 'on') throw new Error('サインインが必要です（Box でログインしてください）');

  var info  = トークンの中身_(req.idToken, 'サインインを確認できませんでした');
  var email = String(info.email || '').toLowerCase();
  if (info.email_verified !== true && info.email_verified !== 'true') {
    throw new Error('メールアドレスが確認されていません');
  }
  // このトークンが本当に Hub の画面向けに出されたものかを見る。
  // これが無いと、社員が別サイトでもらったトークンでもここを通れてしまう。
  var web = props.getProperty('WEB_CLIENT_ID');
  if (web && String(info.aud || '') !== web) {
    throw new Error('この画面あてのサインインではありません');
  }
  var at = email.lastIndexOf('@');
  if (at < 0 || domains.indexOf(email.slice(at + 1)) < 0) {
    throw new Error('社内のアカウントでサインインしてください');
  }
  return { email: email };
}


/** QUOTA-1: Google の ID トークンを tokeninfo で確かめる。同じトークンは期限まで覚えて、urlfetch を減らす（1 日 2 万回を全員で分け合っている） */
function トークンの中身_(idToken, 失敗の文) {
  var cache = CacheService.getScriptCache(); var key = '';
  try { var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(idToken), Utilities.Charset.UTF_8); key = 'tv_' + d.map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join(''); } catch (e) {}
  if (key) { var hit = cache.get(key); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error(失敗の文);
  var info = JSON.parse(res.getContentText());
  var 残り = Math.floor(Number(info.exp || 0) - Date.now() / 1000);
  if (key && 残り > 30) { try { cache.put(key, JSON.stringify({ email: info.email, email_verified: info.email_verified, aud: info.aud, name: info.name || '', exp: info.exp }), Math.min(残り, 3600)); } catch (e) {} }
  return info;
}

// ------------------------------------------------------ FileMaker 接続

/** Claris の更新トークンから、1時間有効な ID トークンを得る（55分だけ使い回す） */
function fmIdToken_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('fm_id_token');
  if (hit) return hit;

  var refresh = PropertiesService.getScriptProperties().getProperty('FM_REFRESH_TOKEN');
  if (!refresh) throw new Error('FM_REFRESH_TOKEN が設定されていません');

  var res = UrlFetchApp.fetch(COGNITO, {
    method: 'post',
    contentType: 'application/x-amz-json-1.1',
    headers: { 'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
    payload: JSON.stringify({
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      ClientId: CLIENT_ID,
      AuthParameters: { REFRESH_TOKEN: refresh }
    }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Claris のトークンを更新できません（更新トークンの入れ直しが要ります）: '
                    + res.getContentText().slice(0, 200));
  }
  var tok = JSON.parse(res.getContentText()).AuthenticationResult.IdToken;
  cache.put('fm_id_token', tok, 3300);
  return tok;
}

/** Data API のセッション。FileMaker 側の無操作切れに備え、13分で作り直す */
function fmSession_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('fm_session');
  if (hit) return hit;

  var res = UrlFetchApp.fetch(BASE + '/sessions', {
    method: 'post', contentType: 'application/json',
    headers: { Authorization: 'FMID ' + fmIdToken_() },
    payload: '{}', muteHttpExceptions: true
  });
  var body = JSON.parse(res.getContentText());
  var msg  = (body.messages || [{}])[0];
  if (msg.code !== '0') throw new Error('FileMaker に接続できません (' + msg.code + ') ' + msg.message);

  var token = body.response.token;
  cache.put('fm_session', token, 780);
  return token;
}

/** Data API を呼ぶ。セッション切れ(952)なら一度だけ張り直して再試行する */
function fmCall_(path, method, payload) {
  for (var attempt = 0; attempt < 2; attempt++) {
    var opt = {
      method: method || 'get',
      headers: { Authorization: 'Bearer ' + fmSession_() },
      muteHttpExceptions: true
    };
    if (payload !== undefined) {
      opt.contentType = 'application/json';
      opt.payload = JSON.stringify(payload);
    }
    var res  = UrlFetchApp.fetch(BASE + path, opt);
    var body = JSON.parse(res.getContentText());
    var msg  = (body.messages || [{}])[0];
    if (msg.code === '952' && attempt === 0) {      // セッションが無効
      CacheService.getScriptCache().remove('fm_session');
      continue;
    }
    return { code: msg.code, message: msg.message, response: body.response || {} };
  }
}


// ------------------------------------------------------------ 読み書き

/** レイアウトの項目一覧。書ける項目と読むだけの項目を分けて返す */
function fieldInfo_(layout) {
  var key   = 'fields_' + layout;
  var cache = CacheService.getScriptCache();
  var hit   = cache.get(key);
  if (hit) return JSON.parse(hit);

  var r = fmCall_('/layouts/' + encodeURIComponent(layout));
  if (r.code !== '0') throw new Error('項目一覧を取れません (' + r.code + ') ' + r.message);

  var writable = [], readonly = [];
  (r.response.fieldMetaData || []).forEach(function (f) {
    if (f.result === 'container') return;
    var no = (f.type === 'calculation' || f.type === 'summary'
              || NEVER_WRITE.indexOf(f.name) >= 0);
    (no ? readonly : writable).push(f.name);
  });
  var out = { layout: layout, writable: writable, readonly: readonly };
  cache.put(key, JSON.stringify(out), 1800);
  return out;
}

/** JUCHU-SUM-1（本多さん 11/1「ホームの数字を FileMaker と確実に合わせる」）: 起票日の範囲で FileMaker を直接数える。
 *  条件: { 開始, 終了（MM/DD/YYYY）, 区分（既定 受注。'' で区分を問わない） }。日ごとに [売価金額, 合計金額, 件数] を返す（Hub が 3 年分を照合する） */
function 受注_集計(条件) {
  var who = 画面_利用者_(); var lay = LAYOUTS.juchu; 条件 = 条件 || {};
  var 開始 = String(条件['開始'] || '').trim(), 終了 = String(条件['終了'] || '').trim();
  if (!/^\d\d\/\d\d\/\d{4}$/.test(開始) || !/^\d\d\/\d\d\/\d{4}$/.test(終了)) throw new Error('開始・終了は MM/DD/YYYY で');
  var q = { '起票日': 開始 + '...' + 終了 };
  var kb = ('区分' in 条件) ? String(条件['区分'] || '') : '受注'; if (kb === '（空欄）') q['案件区分'] = '='; else if (kb) q['案件区分'] = '==' + kb;   // （空欄）＝案件区分が空の伝票
  var 日 = {}, total = 0, off = 1, pages = 0, rows;
  do {
    rows = find_(lay, [q], 1000, off, null); total = rows.total;
    rows.records.forEach(function (r) { var f = r.fields; var d = String(f['起票日'] || ''); var o = 日[d] = 日[d] || [0, 0, 0];
      o[0] += Number(f['売価金額'] || 0) || 0; o[1] += Number(f['合計金額'] || 0) || 0; o[2]++; });
    off += rows.records.length; pages++;
  } while (off <= total && rows.records.length && pages < 30);
  return { ok: true, user: who.email, 日: 日, 件数: total, 区分: kb, 開始: 開始, 終了: 終了, 取った: new Date().toISOString() };
}
function getByDenpyo_(layout, denpyo) {
  if (!denpyo) throw new Error('伝票番号がありません');
  var rows = find_(layout, [{ '伝票番号': '==' + denpyo }], 1, 1, null);
  return rows.records[0] || null;
}

function find_(layout, query, limit, offset, sort) {
  var body = {
    query:  (query && query.length) ? query : [{ '伝票番号': '*' }],
    limit:  String(limit || 20),
    offset: String(offset || 1)
  };
  if (sort) body.sort = sort;

  var r = fmCall_('/layouts/' + encodeURIComponent(layout) + '/_find', 'post', body);
  if (r.code === '401') return { total: 0, records: [] };      // 該当なし
  if (r.code !== '0') throw new Error('検索に失敗 (' + r.code + ') ' + r.message);

  return {
    total: (r.response.dataInfo || {}).foundCount || 0,
    records: (r.response.data || []).map(function (d) {
      return { recordId: d.recordId, modId: d.modId, fields: d.fieldData };
    })
  };
}

/**
 * 1件を更新する。
 *   ・書ける項目以外は黙って捨てる（画面から計算結果が送られてきても無視する）
 *   ・modId 必須。誰かが先に更新していたら FileMaker が 306 で弾く
 *   ・更新後の全項目を読み返して返す（金額の再計算結果を画面に戻すため）
 */
function update_(layout, recordId, modId, fields, who) {
  if (!recordId) throw new Error('recordId がありません');
  if (!modId)    throw new Error('modId がありません（先に読み込んでください）');
  if (!fields || !Object.keys(fields).length) throw new Error('書き込む内容がありません');

  var info = fieldInfo_(layout), allow = {};
  info.writable.forEach(function (n) { allow[n] = true; });

  var send = {}, ignored = [];
  Object.keys(fields).forEach(function (k) {
    if (allow[k]) send[k] = (fields[k] === null || fields[k] === undefined) ? '' : String(fields[k]);
    else ignored.push(k);
  });
  if (!Object.keys(send).length) {
    throw new Error('書ける項目がありませんでした（無視: ' + ignored.join('、') + '）');
  }

  // 戻せるように、書き換える前の値を控えておく
  var 前 = {};
  try {
    var b = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records/' + recordId);
    var bd = ((b.response || {}).data || [])[0];
    if (bd && bd.fieldData) {
      Object.keys(send).forEach(function (k) {
        if (bd.fieldData[k] !== undefined) 前[k] = bd.fieldData[k];
      });
    }
  } catch (e) { /* 控えが取れなくても保存は止めない */ }

  var r = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records/' + recordId,
                  'patch', { fieldData: send, modId: String(modId) });

  if (r.code === '306') {
    return { conflict: true,
             message: 'この伝票は、あなたが開いたあとに別の人が更新しています。'
                    + '画面を読み直してから、もう一度保存してください。' };
  }
  if (r.code !== '0') throw new Error('保存に失敗 (' + r.code + ') ' + r.message);

  var after = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records/' + recordId);
  var rec   = (after.response.data || [])[0] || {};
  log_(who, layout, recordId, send, 前);

  return { saved: Object.keys(send), ignored: ignored,
           recordId: recordId, modId: rec.modId, fields: rec.fieldData || {} };
}

// ------------------------------------------------------------ 段階と番号

function 桁揃え_(n, 桁) {
  var s = String(n);
  while (s.length < 桁) s = '0' + s;
  return s;
}

/**
 * その案件・その段階の次の番号を作る。
 *   予算見積 → a108193-YM01 / -YM02 …
 *   見積    → a108193-M01  / -M02  …
 *   受注・失注 → 案件ID そのもの
 */
function 次の番号_(layout, 案件ID, 種別) {
  var def = 段階[種別];
  if (!def) throw new Error('知らない段階です: ' + 種別);
  if (!def.記号) return 案件ID;

  var 既存 = find_(layout, [{ '案件ID': '==' + 案件ID, '案件区分': '==' + 種別 }], 500, 1, null);
  return 案件ID + '-' + def.記号 + 桁揃え_(既存.total + 1, 2);
}

/** レコードを1件作って、その内容を返す */
function 作成_(layout, fields) {
  var r = fmCall_('/layouts/' + encodeURIComponent(layout) + '/records', 'post',
                  { fieldData: fields || {} });
  if (r.code !== '0') throw new Error('作成に失敗 (' + r.code + ') ' + r.message);
  var id = r.response.recordId;
  // 読み返しは画面用のレイアウトで（金額の計算結果を返すため）
  var got = fmCall_('/layouts/' + encodeURIComponent(LAYOUTS.juchu) + '/records/' + id);
  var rec = (got.response.data || [])[0] || {};
  return { recordId: id, modId: rec.modId, fields: rec.fieldData || {} };
}

function 削除_(layout, recordId) {
  return fmCall_('/layouts/' + encodeURIComponent(layout) + '/records/' + recordId, 'delete');
}

/** 同じ案件のうち、いちばん新しい1件（段階は問わない） */
function 最新_(layout, 案件ID) {
  var rows = find_(layout, [{ '案件ID': '==' + 案件ID }], 500, 1, null);
  var best = null;
  rows.records.forEach(function (r) {
    if (!best) { best = r; return; }
    // 起票日 → recordId の順で新しい方を採る
    var a = String(r.fields['起票日'] || ''), b = String(best.fields['起票日'] || '');
    if (a > b || (a === b && Number(r.recordId) > Number(best.recordId))) best = r;
  });
  return best;
}

/** 同じ案件・同じ段階のうち、いちばん新しい1件（前年の予算見積などの参考用） */
function 同じ段階の前回_(layout, 案件ID, 種別, 除くRecordId, 既に) {
  var rows = 既に || find_(layout, [{ '案件ID': '==' + 案件ID, '案件区分': '==' + 種別 }], 500, 1, null);   // FAST-1: 取ってあればそれを使う
  var best = null;
  rows.records.forEach(function (r) {
    if (除くRecordId && String(r.recordId) === String(除くRecordId)) return;
    if (!best) { best = r; return; }
    var a = String(r.fields['起票日'] || ''), b = String(best.fields['起票日'] || '');
    if (a > b || (a === b && Number(r.recordId) > Number(best.recordId))) best = r;
  });
  return best;
}

/** 2つのレコードで中身が違う項目を並べる（金額と仕様の変化を見せるため） */
function 日付数_(v) { var m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(String(v || '').trim()); return m ? Number(m[3] + m[1] + m[2]) : 0; }
function 差分_(前, 後) {
  var out = [];
  if (!前 || !後) return out;
  Object.keys(後).forEach(function (k) {
    var a = String(前[k] === undefined || 前[k] === null ? '' : 前[k]);
    var b = String(後[k] === undefined || 後[k] === null ? '' : 後[k]);
    if (a !== b) out.push({ 項目: k, 前: a, 後: b });
  });
  return out;
}

/** 誰がいつ何を書いたかを残す。スプレッドシートIDが無ければ何もしない */
/**
 * 書き込みの記録。誰がいつ何を、そして「前は何だったか」を残す。
 * 置き場所（スプレッドシート）が無ければ自分で作って、その ID を覚える。
 * 設定を忘れて記録が残らない、ということが起きないようにするため。
 */
function 記録の置き場_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('LOG_SHEET_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { /* 消えていたら作り直す */ }
  }
  var ss = SpreadsheetApp.create('FileMaker中継 書き込み記録');
  var sh = ss.getSheets()[0];
  sh.setName('記録');
  sh.appendRow(['日時', '誰が', 'レイアウト', 'recordId', '直した項目',
                '書いた内容', '書く前の内容']);
  sh.setFrozenRows(1);
  props.setProperty('LOG_SHEET_ID', ss.getId());
  return ss;
}

function log_(who, layout, recordId, sent, 前) {
  try {
    記録の置き場_().getSheets()[0].appendRow(
      [new Date(), who.email, layout, recordId, Object.keys(sent).join('、'),
       JSON.stringify(sent).slice(0, 4000),
       JSON.stringify(前 || {}).slice(0, 4000)]);
  } catch (e) { /* 記録に失敗しても本処理は止めない */ }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}


// ------------------------------------------------------------ 設置の確認

/**
 * ★ 設置したら、まずこの関数を1回実行してください ★
 *
 *   ・初回の実行で権限の承認画面が出ます。承認してください（これをしないと外から呼べません）
 *   ・スクリプトプロパティが正しいか、FileMaker につながるかをここで確かめます
 *   ・結果は「実行ログ」に出ます
 */
function セットアップ確認() {
  var props = PropertiesService.getScriptProperties();
  var log = [];

  function chk(name, hint) {
    var v = props.getProperty(name);
    log.push((v ? '○ ' : '× ') + name + ' : ' + (v ? '(' + v.length + '文字)' : hint));
    return v;
  }

  log.push('--- スクリプトプロパティ ---');
  var refresh = chk('FM_REFRESH_TOKEN', '未設定。更新トークンをコピー.cmd で取得して貼ってください');
  var domain  = props.getProperty('ALLOWED_DOMAIN');
  log.push((domain ? '○ ' : '△ ') + 'ALLOWED_DOMAIN : '
           + (domain || '未設定（既定の tokiwap-group.com,tokiwap.co.jp を使います）'));
  var web = props.getProperty('WEB_CLIENT_ID');
  log.push((web ? '○ ' : '△ ') + 'WEB_CLIENT_ID : '
           + (web || '未設定（Hub のページから呼ぶなら入れてください）'));
  var dev = props.getProperty('DEV_KEY');
  if (dev) log.push('⚠ DEV_KEY が設定されています。動作確認が済んだら必ず削除してください');
  var sheet = props.getProperty('LOG_SHEET_ID');
  log.push((sheet ? '○ ' : '－ ') + 'LOG_SHEET_ID : '
           + (sheet || '未設定（最初の書き込みのときに自動で作ります）'));

  if (refresh) {
    log.push('');
    log.push('--- FileMaker ---');
    try {
      CacheService.getScriptCache().remove('fm_id_token');
      CacheService.getScriptCache().remove('fm_session');
      var t0 = new Date();
      fmIdToken_();
      log.push('○ Claris のトークン取得  ' + (new Date() - t0) + ' ミリ秒');

      t0 = new Date();
      fmSession_();
      log.push('○ Data API のセッション  ' + (new Date() - t0) + ' ミリ秒');

      t0 = new Date();
      var info = fieldInfo_(LAYOUTS.juchu);
      log.push('○ レイアウト ' + info.layout + '  ' + (new Date() - t0) + ' ミリ秒');
      log.push('   書ける項目 ' + info.writable.length + ' / 読むだけ ' + info.readonly.length);

      t0 = new Date();
      var n = find_(LAYOUTS.juchu, [{ '伝票番号': '*' }], 1, 1, null).total;
      log.push('○ 1件の検索  ' + (new Date() - t0) + ' ミリ秒（全 ' + n + ' 件）');
      log.push('');
      log.push('すべて通りました。中継は使える状態です。');
    } catch (e) {
      log.push('× ' + e.message);
    }
  }

  var text = log.join('\n');
  Logger.log(text);
  return text;
}


/**
 * ★ 書き込みまでの動作確認 ★
 *
 *   1件のレコードを借りて、次を順に確かめます。
 *     ・書ける項目だけが書かれ、計算フィールドは捨てられるか
 *     ・入力を書き換えると FileMaker 側で金額が計算し直されるか
 *     ・古い modId で送ったとき、二重更新として弾かれるか
 *   最後に必ず元へ戻し、全項目が変更前と一致することを確かめます。
 *
 *   借りるレコード: 伝票番号 a104362（内容の薄い古い伝票）
 *   借りる項目    : 注文書No（使用率0.5%の自由記入欄）と 用紙単価1
 */
function 動作確認_書き込みまで() {
  var DENPYO = 'a104362';
  var lay = LAYOUTS.juchu;
  var who = { email: 'setup-check' };
  var log = [];
  var ng = 0;
  function ok(cond, msg) { log.push((cond ? '○ ' : '× ') + msg); if (!cond) ng++; return cond; }

  var rec = getByDenpyo_(lay, DENPYO);
  if (!rec) { Logger.log('× 伝票 ' + DENPYO + ' が見つかりません'); return; }

  var before = {};
  Object.keys(rec.fields).forEach(function (k) { before[k] = rec.fields[k]; });
  log.push('対象 ' + DENPYO + '（recordId ' + rec.recordId + ' / modId ' + rec.modId
           + ' / 項目 ' + Object.keys(before).length + '）');
  log.push('');

  try {
    // ① 書ける項目だけが通るか。計算フィールドを混ぜて送ってみる
    var r1 = update_(lay, rec.recordId, rec.modId,
                     { '注文書No': 'HUBTEST', '合計金額': 999999 }, who);
    ok(!r1.conflict, '書き込めた');
    ok(r1.saved.indexOf('注文書No') >= 0, '注文書No は書けた');
    ok(r1.saved.indexOf('合計金額') < 0 && r1.ignored.indexOf('合計金額') >= 0,
       '合計金額（計算フィールド）は捨てられた');
    ok(r1.fields['注文書No'] === 'HUBTEST', '読み返して値が一致');

    // ② 古い modId で送ると弾かれるか
    var r2 = update_(lay, rec.recordId, rec.modId, { '注文書No': 'ZZZ' }, who);
    ok(r2.conflict === true, '古い modId は二重更新として弾かれた');

    // ③ 入力を書き換えると金額が計算し直されるか
    var r3 = update_(lay, rec.recordId, r1.modId, { '用紙単価1': '12.5' }, who);
    ok(!r3.conflict, '用紙単価1 を書けた');
    ok(String(r3.fields['用紙代1']) !== String(before['用紙代1']),
       '用紙代1 が計算し直された（' + before['用紙代1'] + ' → ' + r3.fields['用紙代1'] + '）');
    ok(String(r3.fields['合計金額']) !== String(before['合計金額']),
       '合計金額 が計算し直された（' + before['合計金額'] + ' → ' + r3.fields['合計金額'] + '）');

    // ④ 元へ戻す
    var back = update_(lay, rec.recordId, r3.modId,
                       { '注文書No': before['注文書No'] || '',
                         '用紙単価1': before['用紙単価1'] || '' }, who);
    var after = back.fields;
    var diff = [];
    Object.keys(before).forEach(function (k) {
      if (String(before[k]) !== String(after[k])) diff.push(k);
    });
    ok(diff.length === 0, '全 ' + Object.keys(before).length
       + ' 項目が変更前と一致' + (diff.length ? '（違い: ' + diff.join('、') + '）' : ''));
  } catch (e) {
    ng++;
    log.push('× 途中で失敗: ' + e.message);
    log.push('  ' + DENPYO + ' の状態を確認してください（変更前: 注文書No='
             + JSON.stringify(before['注文書No']) + ' 用紙単価1='
             + JSON.stringify(before['用紙単価1']) + '）');
  }

  log.push('');
  log.push(ng === 0 ? 'すべて通りました。書き込みも安全に使えます。'
                    : '× ' + ng + ' 件が想定どおりではありません。');
  var text = log.join('\n');
  Logger.log(text);
  return text;
}


/**
 * ★ 段階と番号の動作確認 ★
 *
 *   予算見積 → 見積 → 見積(2件目) → 受注 の順に4件作り、
 *   番号の付き方・既存業務から外れていること・差分が出ることを確かめ、
 *   最後に**作った4件を全部消す**。
 */
function 動作確認_段階と番号() {
  var lay = LAYOUTS.juchu;
  var log = [], ng = 0, 作った = [];
  function ok(cond, msg) { log.push((cond ? '○ ' : '× ') + msg); if (!cond) ng++; return cond; }

  try {
    var a = 画面_新規案件('予算見積', {
      '得意先コード': '47', '製品名': '【テスト】段階と番号', '用紙単価1': '2.5', '合計数1': '100'
    });
    作った.push(a.record.recordId);
    var id = a.案件ID;
    log.push('案件ID: ' + id);
    ok(a.record.fields['見積番号'] === id + '-YM01', '予算見積の番号 = ' + a.record.fields['見積番号']);
    ok(a.record.fields['no'] === '', '見積の no は空にした');
    ok(a.record.fields['伝票作成区分'] === '予算見積', '伝票作成区分 = 予算見積（受注伝票出力に出ない）');

    var b = 画面_新規段階(id, '見積');
    作った.push(b.record.recordId);
    ok(b.record.fields['見積番号'] === id + '-M01', '見積の番号 = ' + b.record.fields['見積番号']);
    ok(b.record.fields['製品名'] === '【テスト】段階と番号', '内容が引き継がれた');
    ok(b.record.fields['案件ID'] === id, '案件IDが揃っている');

    var c = 画面_新規段階(id, '見積');
    作った.push(c.record.recordId);
    ok(c.record.fields['見積番号'] === id + '-M02', '2件目の見積 = ' + c.record.fields['見積番号']);
    ok(c.参考 && String(c.参考.recordId) === String(b.record.recordId),
       '前回の同じ段階を参考として拾えた（' + (c.参考 ? c.参考.番号 : '—') + '）');

    // 仕様を変えてから受注を起こし、差分が出るか見る
    update_(lay, c.record.recordId, c.record.modId, { '用紙単価1': '9.9' }, { email: 'test' });
    var d = 画面_新規段階(id, '受注');
    作った.push(d.record.recordId);
    ok(d.record.fields['伝票番号'] === id, '受注の伝票番号 = 案件ID（' + d.record.fields['伝票番号'] + '）');
    ok(String(d.record.fields['用紙単価1']) === '9.9', '最新の内容（9.9）が引き継がれた');

    var 見積の差分 = 画面_新規段階(id, '予算見積');
    作った.push(見積の差分.record.recordId);
    var 変わった = (見積の差分.差分 || []).map(function (x) { return x.項目; });
    ok(変わった.indexOf('用紙単価1') >= 0,
       '前回の予算見積との差分に 用紙単価1 が出た（差分 ' + 変わった.length + ' 項目）');
    ok(変わった.indexOf('用紙代1') >= 0 || 変わった.indexOf('合計金額') >= 0,
       '金額の差分も出た');
  } catch (e) {
    ng++; log.push('× 途中で失敗: ' + e.message);
  } finally {
    var 消せた = 0;
    作った.forEach(function (id) { try { 削除_(lay, id); 消せた++; } catch (e) {} });
    log.push('');
    log.push('後片付け: 作った ' + 作った.length + ' 件のうち ' + 消せた + ' 件を削除');
    if (消せた !== 作った.length) { ng++; log.push('× 消し残しがあります。手で消してください'); }
  }

  log.push(ng === 0 ? '' : '');
  log.push(ng === 0 ? 'すべて通りました。' : '× ' + ng + ' 件が想定どおりではありません。');
  var text = log.join('\n');
  Logger.log(text);
  return text;
}
