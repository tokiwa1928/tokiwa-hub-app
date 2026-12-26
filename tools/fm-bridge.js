/**
 * FileMaker への窓口（Hub のどのページからでも使う）
 *
 *   <script src="tools/fm-bridge.js"></script>   ← 本体（index.html）から
 *   <script src="fm-bridge.js"></script>          ← tools/ の中のページから
 *
 * 使い方
 *   await FM.呼ぶ('画面_読み込み', ['a108167'])
 *   await FM.呼ぶ('画面_一覧', [{ キーワード:'カレンダー', 件数:50 }])
 *   FM.サインインのボタンを置く(el)      サインインが要るときだけ出る
 *   FM.名乗っている()                     サインイン済みなら メールアドレス
 *
 * しくみ
 *   ページで Google のサインインをして受け取った ID トークンを、中継（Apps Script）に
 *   毎回そえて送る。中継はそれを Google に確かめ、社内のドメインでなければ何もしない。
 *   Hub は公開のページなので、FileMaker の鍵はここには置かない。
 *
 * 将来 FileMaker との連携を外すときは、この「呼ぶ」の中を
 * Hub 自身のデータに向けるだけでよい。呼ぶ側は何も変えなくて済む。
 */
(function (global) {
  'use strict';

  var 中継 = 'https://script.google.com/macros/s/'
           + 'AKfycby3DCpR4kCCQMBZ0a8sdsBArM1z_J3JJKcIMYNOHLlhzB1LNrYPqw_NM-dxo_JirSyK4g/exec';
  // FAST-5: 速い中継（Cloudflare Workers。tools/fm-fast）。FileMaker を「読む」だけをこちらへ。無ければ・失敗したら Apps Script へ
  //   住所は配ったあとに決まる（https://tokiwa-fm-fast.<サブドメイン>.workers.dev）。localStorage の fm_fast_url が優先（試すとき用）。空なら使わない
  var 速い中継 = 'https://tokiwa-fm-fast.tokiwa-group.workers.dev/';   // 配った住所（GitHub Actions「速い中継を Cloudflare へ配る」）
  try { var _fu = localStorage.getItem('fm_fast_url'); if (_fu !== null) 速い中継 = _fu; } catch (e) {}
  function 速い中継で(name, args) {
    if (!速い中継) return false;
    if (name === '画面_読み込み') return (args || [])[1] === true && /^[a-zA-Z]{1,2}\d{3,}/.test(String((args || [])[0] || '').trim());
    if (name === '画面_recordIdで読む') return /^\d+$/.test(String((args || [])[0] || ''));
    if (D1で読む[name]) { try { if (localStorage.getItem('hub_d1') === 'off') return false; } catch (e) {} return true; }   // HUBDB-1
    return false;
  }
  // HUBDB-1（11/21）: Hub のデータベース（Cloudflare D1）から読む操作。無い・古い・失敗のときは Apps Script へ
  //   止めたいとき: localStorage.setItem('hub_d1','off')
  var D1で読む = { '写し_索引を配る': 1, '写し_差分': 1, '画面_一覧': 1, '写し_一覧': 1, '写し_読み込み': 1, 'D1_更新': 1, 'D1_状態': 1, '製造_重なり': 1 };
  // 書いたあとに D1 を新しくする操作（recordId の場所）
  var 書く操作 = { '画面_保存': 0, '画面_外注保存': 0, '画面_削除': 0, '画面_Repeat登録': 0, '画面_流用新規': 0, '画面_新規案件': -1, '画面_新規段階': -1, '見積_受注化': -1, '見積_状態': -1, '見積_種別変更': -1 };
  function D1に知らせる(name, args, data) {
    if (!(name in 書く操作) || !速い中継) return;
    var ids = [], 番号 = '';
    var i = 書く操作[name]; if (i >= 0 && /^\d+$/.test(String((args || [])[i] || ''))) ids.push(String(args[i]));
    try {
      var d = data || {}; var rec = d.record || d.新しい || d;
      if (rec && /^\d+$/.test(String(rec.recordId || ''))) ids.push(String(rec.recordId));
      if (d.recordId && /^\d+$/.test(String(d.recordId))) ids.push(String(d.recordId));
      var f = (rec && rec.fields) || {}; 番号 = String(f['伝票番号'] || d.伝票番号 || d.番号 || '');
    } catch (e) {}
    if (!ids.length && !番号) return;
    setTimeout(function () { 呼ぶ一回_('D1_更新', [ids, 番号]).catch(function () {}); }, 300);
  }

  // GCP で作った OAuth クライアントID。秘密ではないのでページに書いてよい。
  // 承認済みの JavaScript 生成元: https://tokiwa1928.github.io ／ http://127.0.0.1:8765
  var クライアントID = '301364298857-pmt4p3fq440fh6hct3m8avcnlf11jos7.apps.googleusercontent.com';

  // 位置で渡す引数を、送信用に名前つきへ直す
  var 引数名 = {
    '画面_読み込み':       ['番号', '軽く'],   // FAST-4: 軽く=true で伝票だけ（付け足しは 画面_付属）
    '画面_recordIdで読む': ['recordId'],
    '画面_保存':           ['recordId', 'modId', 'fields', '元', '強制'],
    '写し_差分':           ['日付'],
    '製造_重なり':         [],   // KASANARI-1（D1 だけ）
    '受注_集計':           ['条件'],   // JUCHU-SUM-1
    '画面_新規案件':       ['種別', '初期値'],
    '画面_新規段階':       ['案件ID', '種別', '初期値'],   // HUBMITSU-1: 初期値 { P番号, P番号ヒント }
    '画面_Repeat登録':     ['recordId'],
    '画面_流用新規':       ['recordId', '種別', '同じ案件', '初期値'],   // RYUYO-1／STAGE-1／HUBMITSU-1
    '見積_索引':           [],                    // HUBMITSU-1: Hub の見積（予算見積・見積）
    '見積_受注化':         ['番号'],
    '見積_状態':           ['番号', '状態'],
    '見積_種別変更':       ['番号', '種別'],       // KUBUN-CHANGE: 予算見積 ⇔ 見積（番号が付け替わる）
    '見積_P番号を揃える':  ['P番号'],
    '画面_削除':           ['recordId', 'modId'],
    '画面_外注':           ['伝票番号'],
    '画面_付属':           ['伝票番号', 'recordId', '候補'],   // FAST-2／DIFF-1: 候補（Hub の索引から選んだ同じ案件の伝票）
    '画面_外注保存':       ['recordId', 'modId', '行'],
    '画面_外注作成':       ['伝票番号', '行'],
    '画面_全項目':         ['recordId'],
    '画面_履歴':           ['recordId', '伝票番号'],   // SEIZO-4: 出力後に直ったかの判定
    '画面_案件にまとめる': ['recordIds', '案件ID', '確認'],   // GROUP-1: 本体の案件管理から（伝票番号でも可）
    '指示書_記録':         ['記録'],   // SEIZO-7: 製造指示書の出力記録（QR 確認用）
    '手配_読む':           ['伝票番号'],          // TEHAI-1: 手配（仕入／在庫／外注先手配・部分外注・発送・箱数）
    '手配_書く':           ['伝票番号', '手配'],
    '手配_一覧':           [],                    // MITEI-1: 未確定・未発注の一覧
    '単価_集計':           ['年数'],              // TANKA-1
    'マスタ_書く':         ['layout', 'recordId', '項目', '前'],   // MASTER-1
    'マスタ_作る':         ['layout', '項目'],
    '先方売価_読む':       ['伝票番号'],   // BOXLOGIN-3: 受注入力の自前の窓口から移した 3 つ
    '先方売価_書く':       ['伝票番号', '会社', '単価', '金額', 'メモ'],
    '先方売価_一覧':       [],
    'Hubマスタ_一覧':      ['名'],
    'Hubマスタ_書く':      ['名', '行'],
    'Hubマスタ_まとめて書く': ['名', '行'],
    'Hubマスタ_消す':      ['名', 'id'],
    '画面項目_退避':       ['id', 'label', '状態'],   // HIDE-1
    '手配_発注済':         ['伝票番号', '種', 'n', 'done'],   // SHIIRE-1
    '画面項目_使った':     ['rows'],
    '手配_写す':           ['元', '先'],          // SPEC-1
    '仕様書_置く':         ['番号', '名', 'mime', 'base64'],
    '仕様書_一覧':         ['番号'],
    '予定_一覧':           ['開始', '終了'],
    '予定_作る':           ['日付', 'タイトル', '時刻'],
    '予定_保存':           ['recordId', 'modId', 'fields'],
    '予定_削除':           ['recordId'],
    '画面_配送登録':       ['recordId', '担当', '日付', 'メモ', '印', '分類'],   // YOTEI-1: 印＝●領収書 ★請求書
    '予定_探す':           ['キーワード'],
    '用紙注文_一覧':       ['件数'],
    '用紙注文_読む':       ['発注番号'],
    '用紙注文_作る':       ['fields'],
    '用紙注文_保存':       ['recordId', 'modId', 'fields'],
    '用紙注文_削除':       ['recordId'],
    'マスタ_配る':         ['layout'],
    '用紙_使用回数':       ['作り直す'],   // PAPER-USE-1
    'ドライブ直下_調べる':   ['以降'],          // ROOT-TIDY-1
    '記録_一覧':           ['番号たち', '案件IDたち'],   // KIROKU-1
    '記録_書く':           ['行'],
    '記録_消す':           ['id'],
    '保管_置く':           ['番号', '名', 'mime', 'base64', '区分'],   // STORE-1
    '保管_一覧':           ['番号'],
    '保管_状態':           [],
    '北上はがき':          ['する'],   // HAGAKI-1
    '保管_取る':           ['id', '保管先'],   // NAIKO-1
    'ドライブ直下_片付ける': ['以降', '確認'],
    'マスタ_写す':         ['layout'],
    '画面_一覧':           ['条件'],
    '写し_索引を配る':     [],
    '写し_一覧':           ['条件'],
    '写し_読み込み':       ['番号'],
    '写し_状況':           [],
    '写し_健康':           [],            // UTSUSHI-CATCHUP
    '写し_追いつく':       ['以降'],
    'GEN_取り込み':        ['画面', '見出し', '鍵列', '行'],
    'GEN_一覧':            ['画面', '絞り込み', '件数'],
    'GEN_状況':            [],
    'やること_一覧':         [],                    // YARUKOTO-1: 定期のやること・来たらやること・案件
    'やること_書く':         ['行'],
    'やること_手順':         ['id', 'n', '済'],
    'やること_記録':         ['id', '何', 'メモ'],
    'やること_済み':         ['id', '内容'],
    'やること_案件にする':   ['id', '内容'],
    'やること_消す':         ['id'],
    'やること_設定_書く':    ['設定'],
    'やること_知らせを入れる': ['入れる'],
    'やること_今すぐ知らせる': [],
    'layoutFind':          ['layout', 'query', 'limit'],
    '外注_見回り':          [],   // GAICHU-CODE-3   // SHIRABE-1: どのレイアウトでも読むだけ（FileMaker の項目しらべ）
    'layouts':             [],
    'D1_更新':             ['recordId', '番号'],   // HUBDB-1
    'D1_状態':             []
  };

  var 置き場 = 'fm_id_token';
  var トークン = '', 期限 = 0, 待っている = null, メール = '';
  var 置き場所 = [];   // サインインのボタンを出す場所

  function 中身を読む(jwt) {
    try {
      var p = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return { exp: (p.exp || 0) * 1000, email: p.email || '' };
    } catch (e) { return { exp: 0, email: '' }; }
  }

  // BOXONLY-1（12/26 本多さん「ボックス以外で入れないようにしてくれればいいかな」）: Hub に入るのは Box だけ。Google のログインは出さない・使わない。
  //   面付ツール（関連会社へ公開。登録した Google か ID・パスワード）だけは、今までどおり Google も使う
  //   Box が使えないときの逃げ道: localStorage の fm_google を '1' にする（サーバー側も HUB_GOOGLE_LOGIN=on にしないと通らない）
  function Googleを使う() { if (global.MZ) return true; try { return localStorage.getItem('fm_google') === '1'; } catch (e) { return false; } }

  // LSFULL-1（12/26 本多さん「ログインできたんだけどかわらない」）: 端末の保存場所（5MB）がいっぱいだと、ログインの記録が書けず、黙って元のままになっていた。
  //   入らないときは、開けばまた取れる控え（最近開いた伝票 → FileMaker のマスタの写し）を空けて書き直す。返す: 書けたか
  function 必ず置く(k, v) {
    var 書く = function () { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } };
    if (書く()) return true;
    var 空ける = function (re) { try { Object.keys(localStorage).forEach(function (x) { if (re.test(x)) localStorage.removeItem(x); }); } catch (e) {} };
    空ける(/^fm_rec_/); if (書く()) return true;
    空ける(/^fm_master_/); return 書く();
  }

  function 名乗る(jwt) {
    トークン = jwt;
    var p = 中身を読む(jwt);
    期限 = p.exp; メール = p.email;
    必ず置く(置き場, jwt);
    try { localStorage.setItem('fm_last_email', JSON.stringify({ e: String(p.email || ''), at: Date.now() })); } catch (e) {}   // RELOGIN-1: 続けて使っている人の取り直しに使う
    置き場所.forEach(function (el) { el.style.display = 'none'; });
    ログイン案内を消す();
    知らせる();
    if (待っている) { var f = 待っている; 待っている = null; f(); }
  }

  function 忘れる() {
    トークン = ''; 期限 = 0; メール = '';
    try { localStorage.removeItem(置き場); 手元の通行証 = null; localStorage.removeItem(通行証置き場); } catch (e) {}
    置き場所.forEach(function (el) { el.style.display = 'inline-block'; });
    知らせる();
  }

  // ════ BOXLOGIN-1（12/12 本多さん「Google は同じログイン名をみんなで使っている。Box なら各人が ID を持っている → Box ログインにしよう」）
  //   Box でログインすると、Hub（会社 GAS）が 12 時間の通行証（hubSession）を出す。切れたら Box の更新で裏で取り直す（30 日）。
  //   通行証があれば Google のトークンより先に使う（FileMaker 中継・速い中継・Hub 本体のどれにも通る）
  var HUB_EXEC = 'https://script.google.com/macros/s/AKfycbw9-8Nnq3jV9lCDUEf7JOvQM_yAy1ZYnOIab-TYP3TZ-BtH7RosxKSeXmr-FvkxMVhv/exec';
  var 通行証置き場 = 'hub_session';
  var 手元の通行証 = null;   // LSFULL-1: どうしても書けなかったときだけ、この画面の中で覚える
  function 通行証() { try { var o = JSON.parse(localStorage.getItem(通行証置き場) || 'null'); if (o && o.s) return o; } catch (e) {} return 手元の通行証; }
  function 通行証が生きている() { var o = 通行証(); return !!(o && o.exp - Date.now() > 60 * 1000); }
  function 済み() { return (Googleを使う() && トークン && 期限 - Date.now() > 60 * 1000) || 通行証が生きている(); }
  function Hubに(action, body) {   // ログイン前に使う公開の窓口（hub-auth の横取りを通さない: hubpub=1）
    var b = { action: action }; Object.keys(body || {}).forEach(function (k) { b[k] = body[k]; });
    return fetch(HUB_EXEC + '?hubpub=1&action=' + encodeURIComponent(action), { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(b), redirect: 'follow' }).then(function (r) { return r.json(); });
  }
  var 更新中 = null;
  function 通行証を得る() {
    var o = 通行証(); if (!o) return Promise.resolve('');
    if (o.exp - Date.now() > 5 * 60 * 1000) return Promise.resolve(o.s);
    if (更新中) return 更新中;
    更新中 = Hubに('boxLoginRenew', { hubSession: o.s }).then(function (j) { 更新中 = null;
      if (j && j.success && j.session) { 通行証を置く(j); return j.session; }
      try { 手元の通行証 = null; localStorage.removeItem(通行証置き場); } catch (e) {} return ''; })
      .catch(function () { 更新中 = null; return o.exp > Date.now() ? o.s : ''; });
    return 更新中;
  }
  function 通行証を置く(j) {
    var o = { s: j.session, e: j.email, n: j.name || '', exp: Number(j.exp) || (Date.now() + 11 * 3600 * 1000) };
    手元の通行証 = 必ず置く(通行証置き場, JSON.stringify(o)) ? null : o;
    メール = j.email || メール;
  }
  function 親の窓口() { try { var pf = 埋め込みか() && global.parent.FM; return pf && typeof pf.資格をもらう === 'function' ? pf : null; } catch (e) { return null; } }
  function 資格を得る() {   // { s: 通行証 } か { t: Google の ID トークン }
    return 通行証を得る().then(function (s) { if (s) return { s: s };
      if (!Googleを使う()) return Boxを待つ();
      return トークンを得る().then(function (t) { var o = 通行証(); if (o && o.exp > Date.now()) return { s: o.s }; return { t: t }; }); });
  }
  // Box のログインを待つ（同時に何件呼ばれても、待つのは 1 つ）
  var 待ち中 = null;
  function Boxを待つ() {
    if (待ち中) return 待ち中;
    var pf = 親の窓口();
    待ち中 = (pf ? pf.資格をもらう() : new Promise(function (done, fail) {
      ログイン案内を出す(); 置き場所.forEach(function (el) { el.style.display = 'inline-block'; });
      var 終わり = Date.now() + 20000;
      (function 見る() { var o = 通行証(); if (o && o.exp > Date.now()) return done({ s: o.s });
        if (Date.now() > 終わり) return fail(new Error('Hub に入っていません。上の「Box でログイン」を押してください')); setTimeout(見る, 500); })();
    })).then(function (r) { 待ち中 = null; return r; }, function (e) { 待ち中 = null; throw e; });
    return 待ち中;
  }
  function Boxでログイン() {
    var st = 'bx'; try { var a = new Uint8Array(24); crypto.getRandomValues(a); st += Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); } catch (e) { st += String(Math.random()).slice(2) + String(Date.now()); }
    var w = null; try { w = global.open('about:blank', 'hub_box_login', 'width=520,height=700'); } catch (e) {}
    return Hubに('boxLoginConfig', {}).then(function (c) {
      if (!c || !c.success) { try { w && w.close(); } catch (e) {} throw new Error((c && c.error) || 'Box ログインの準備ができていません'); }
      var url = c.authorize + '?response_type=code&client_id=' + encodeURIComponent(c.clientId) + '&redirect_uri=' + encodeURIComponent(c.redirectUri) + '&state=' + st;
      if (w) w.location.href = url; else global.location.href = url;
      var t0 = Date.now();
      return new Promise(function (done, fail) {
        (function 聞く() {
          if (Date.now() - t0 > 6 * 60 * 1000) return fail(new Error('時間切れです。もう一度「Box でログイン」を押してください'));
          Hubに('boxLoginPoll', { state: st }).then(function (j) {
            if (j && j.success && j.session) {
              通行証を置く(j); try { w && w.close(); } catch (e) {}
              置き場所.forEach(function (el) { el.style.display = 'none'; }); ログイン案内を消す(); 知らせる();
              if (待っている) { var f = 待っている; 待っている = null; f(); }
              return done(j.email);
            }
            if (j && !j.success && j.error && j.error !== 'bad_state') return fail(new Error(j.error));
            setTimeout(聞く, 2000);
          }).catch(function () { setTimeout(聞く, 3000); });
        })();
      });
    }).catch(function (e) { alert(String(e.message || e)); throw e; });
  }
  function Boxのボタン(el) {
    if (!el || el.querySelector('.fm-box-btn')) return;
    var b = document.createElement('button'); b.type = 'button'; b.className = 'fm-box-btn'; b.textContent = 'Box でログイン';
    b.title = '自分の Box の ID でログインします（Google のログインを何度もしなくて済みます）';
    b.style.cssText = 'font:inherit;font-size:12px;font-weight:700;padding:3px 10px;margin-left:6px;border:1px solid #0061d5;background:#0061d5;color:#fff;border-radius:4px;cursor:pointer;vertical-align:middle';
    b.onclick = function () { Boxでログイン().catch(function () {}); };
    el.appendChild(b);
  }

  // BOXLOGIN-3（12/25）: いま誰で入っているかと「Box で入り直す」。info@（共用の Google）で入っている人が、
  //   自分の Box の ID に替えられるようにする（いままでは入っているとボタンが隠れて、替える道が無かった）
  var 名札たち = [];
  function 名札を描く(el) {
    var o = 通行証(), m = '', box = false;
    if (o && o.exp - Date.now() > 60 * 1000) { m = o.e; box = true; } else if (Googleを使う()) { 覚えているものを使う(); if (トークン && 期限 - Date.now() > 60 * 1000) m = メール; }
    el.textContent = '';
    if (!m) return;
    var t = document.createElement('span'); t.textContent = '　' + m + (box ? '（Box）' : '');
    t.title = box ? 'Box でログインしています' : 'Google でログインしています。自分の Box の ID で入ると、切れにくく、自分の権限で使えます';
    el.appendChild(t);
    var a = document.createElement('a'); a.href = '#'; a.textContent = box ? 'ログアウト' : 'Box でログイン';
    a.style.cssText = 'margin-left:6px;font-size:11px;color:#60a5fa;text-decoration:underline;cursor:pointer';
    a.onclick = function (ev) { ev.preventDefault(); if (box) ログアウトする(); else Boxでログイン().catch(function () {}); };
    el.appendChild(a);
  }
  // BOXLOGIN-4（12/26 本多さん「入りなおすではなく、ログイン、ログアウトでいい」）: 押したら、開いているほかの Hub の画面でもログアウトする。
  //   直前の人を忘れ、Google の自動ログインも止める（止めないと、すぐ Google で入ってしまう）
  var ログアウトの印 = 'fm_logout_at';
  function 手元を空にする() {
    try { localStorage.removeItem('fm_last_email'); } catch (e) {}
    忘れる();
    try { google.accounts.id.disableAutoSelect(); } catch (e) {}
  }
  function ログアウトする() { 手元を空にする(); try { localStorage.setItem(ログアウトの印, String(Date.now())); } catch (e) {} }
  try { global.addEventListener('storage', function (e) { if (e && e.key === ログアウトの印 && e.newValue) 手元を空にする(); }); } catch (e) {}
  function 名札を直す() { 名札たち.forEach(function (el) { try { 名札を描く(el); } catch (e) {} }); }
  try { global.addEventListener('fm-signin', 名札を直す); global.addEventListener('storage', function (e) { if (e && (e.key === 通行証置き場 || e.key === 置き場)) 名札を直す(); }); } catch (e) {}

  function 知らせる() {
    try {
      global.dispatchEvent(new CustomEvent('fm-signin', { detail: { email: メール } }));
    } catch (e) {}
  }

  function 覚えているものを使う() {
    if (!Googleを使う()) return;
    if (トークン && 期限 - Date.now() > 5 * 60 * 1000) return;   // SIGNIN-2: 手元のものが切れそうなら、ほかのタブが入れた新しいものを読み直す
    var jwt = '';
    try { jwt = localStorage.getItem(置き場) || ''; } catch (e) {}
    if (!jwt) return;
    if (jwt === トークン) return;
    if (中身を読む(jwt).exp - Date.now() > 5 * 60 * 1000) 名乗る(jwt);
    else if (!トークン) { try { localStorage.removeItem(置き場); } catch (e) {} }
  }
  // RELOGIN-1: 切れる 10 分前に、画面を見ているあいだに静かに取り直す（使っている途中で切れて「ログインする」が出ないように）。
  //   Hub の中（iframe）では一番外の画面がやる。試すのは 15 分に 1 回まで（何度も出すと Google が自動ログインを休む）
  var 最後の取り直し = 0;
  function 静かに取り直す() {
    if (!Googleを使う()) return;
    if (埋め込みか()) return; if (通行証()) return; if (Date.now() - 最後の取り直し < 15 * 60 * 1000) return;   // Box でログインしている人は Google を使わない
    try { if (document.visibilityState && document.visibilityState !== 'visible') return; } catch (e) {}
    var 前 = ''; try { var lm = JSON.parse(localStorage.getItem('fm_last_email') || 'null'); if (lm && Date.now() - lm.at < 12 * 3600 * 1000) 前 = lm.e; } catch (e) {}
    if (!トークン && !前) return;   // まだ誰も使っていない画面では勝手に出さない
    覚えているものを使う(); if (トークン && 期限 - Date.now() > 10 * 60 * 1000) return;   // ほかのタブがもう取り直した
    最後の取り直し = Date.now();
    用意する().then(function () { try { google.accounts.id.prompt(); } catch (e) {} });
  }
  try { setInterval(静かに取り直す, 60 * 1000); document.addEventListener('visibilitychange', function () { setTimeout(静かに取り直す, 500); }); } catch (e) {}
  // SIGNIN-2: ほかのタブ・親の画面・ログインの窓がトークンを入れたら、すぐ使う
  try { global.addEventListener('storage', function (e) { if (Googleを使う() && e && e.key === 置き場 && e.newValue && e.newValue !== トークン && 中身を読む(e.newValue).exp - Date.now() > 5 * 60 * 1000) { 名乗る(e.newValue); ログイン案内を消す(); } }); } catch (e) {}
  // ほかの画面・ログインの窓で Box に入ったら、この画面もすぐ使えるようにする
  try { global.addEventListener('storage', function (e) { if (!e || e.key !== 通行証置き場 || !e.newValue || !通行証が生きている()) return;
    メール = 通行証().e || メール; 置き場所.forEach(function (el) { el.style.display = 'none'; }); ログイン案内を消す(); if (!e.oldValue) 知らせる(); }); } catch (e) {}
  function 埋め込みか() { try { return global.parent && global.parent !== global; } catch (e) { return true; } }
  function 親に頼む() {   // Hub の中（iframe）なら、一番外の画面の FM にサインインを頼む（そちらなら Google の窓が出せる）
    try { var pf = 埋め込みか() && global.parent.FM; if (pf && typeof pf.トークンをもらう === 'function') return Promise.race([pf.トークンをもらう().then(function (t) { if (t) 名乗る(t); return t; }).catch(function () { return ''; }), new Promise(function (r) { setTimeout(function () { r(''); }, 8000); })]); } catch (e) {}
    return Promise.resolve('');
  }
  function ログイン案内を消す() { try { var el = document.getElementById('fm-login-help'); if (el) el.remove(); } catch (e) {} }
  function ログイン案内を出す() {
    try { if (document.getElementById('fm-login-help') || !document.body) return;
      var d = document.createElement('div'); d.id = 'fm-login-help';
      d.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483000;background:#b45309;color:#fff;padding:8px 14px;font-size:14px;font-weight:700;display:flex;gap:12px;align-items:center;flex-wrap:wrap';
if (!Googleを使う()) d.innerHTML = '<span>Hub に入るには、自分の Box の ID でログインしてください。</span>';
      else {d.innerHTML = '<span>FileMaker（中継）のログインが切れました。</span><button type="button" style="font:inherit;font-weight:700;padding:4px 16px;border:0;background:#fff;color:#92400e;cursor:pointer">ログインする</button><span style="font-weight:400;font-size:12px">別の窓が開きます。ログインできたら、この画面は自動で読み直します</span>';
      d.querySelector('button').onclick = function () { ログイン窓を開く(); }; }
      Boxのボタン(d);   // BOXLOGIN-1
      document.body.appendChild(d); } catch (e) {}
  }
  // BOXONLY-1: Hub の入口。Box で入るまで画面を覆う（会社を選ぶだけで、端末に残っている控えが見えていた）
  function 入口を閉める(文) {
    if (Googleを使う() || document.getElementById('hub-box-gate') || !document.body) return;
    var d = document.createElement('div'); d.id = 'hub-box-gate'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'ログイン');
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483600;background:#1f2937;display:flex;align-items:center;justify-content:center;padding:16px;font-family:"Hiragino Sans","Yu Gothic UI","Meiryo",sans-serif';
    d.innerHTML = '<div style="background:#fff;color:#111;width:min(420px,100%);padding:32px 28px;text-align:center;border-radius:6px"><div style="font-size:24px;font-weight:800">TOKIWA HUB</div>'
      + '<p style="font-size:16px;line-height:1.8;margin:16px 0">自分の Box の ID で<br>ログインしてください</p><button type="button" style="font:inherit;font-size:18px;font-weight:700;width:100%;padding:14px;border:0;border-radius:6px;background:#0061d5;color:#fff;cursor:pointer">Box でログイン</button>'
      + '<p role="status" style="font-size:13px;line-height:1.7;color:#4b5563;margin:14px 0 0"></p></div>';
    var b = d.querySelector('button'), m = d.querySelector('[role=status]'); m.textContent = 文 || 'Box の ID がない方は、本多・福永まで。';
    b.onclick = function () { b.disabled = true; b.textContent = '開いた窓でログインしてください'; Boxでログイン().catch(function () {}).then(function () { b.disabled = false; b.textContent = 'Box でログイン'; }); };
    document.body.appendChild(d); try { b.focus(); } catch (e) {}
  }
  function 入口() {
    if (Googleを使う()) return;
    var 見る = function () { var o = 通行証(); if (!o) return 入口を閉める(); if (o.exp - Date.now() < 5 * 60 * 1000) 通行証を得る().then(function (x) { if (!x) 入口を閉める('ログインの期限が切れました。もう一度ログインしてください。'); }); };
    見る(); setInterval(見る, 60 * 1000);
    global.addEventListener('fm-signin', function () {
      var g = document.getElementById('hub-box-gate');
      if (通行証が生きている()) { if (g) { g.remove(); if (!手元の通行証) location.reload(); } }   // 入ったら読み直して、データを取り直す
      else 見る();
    });
  }
  function ログイン窓を開く() {
    var base = ''; try { var sc = document.querySelector('script[src*="fm-bridge.js"]'); base = sc ? String(sc.getAttribute('src')).replace(/fm-bridge\.js.*$/, '') : ''; } catch (e) {}
    try { global.open(base + 'fm-signin.html', 'fm_signin', 'width=460,height=420'); } catch (e) {}
  }

  function GISを待つ() {
    return new Promise(function (done, fail) {
      if (global.google && google.accounts && google.accounts.id) return done();
      var 残り = 100;
      var t = setInterval(function () {
        if (global.google && google.accounts && google.accounts.id) { clearInterval(t); done(); }
        else if (--残り <= 0) {
          clearInterval(t);
          fail(new Error('Google のサインインを読み込めませんでした（通信を確認してください）'));
        }
      }, 100);
    });
  }

  // gsi/client を一度だけ読み込む
  var 読込 = null;
  function GISを読む() {
    if (読込) return 読込;
    読込 = new Promise(function (done) {
      if (document.querySelector('script[src*="accounts.google.com/gsi/client"]')) return done();
      var s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.async = true; s.defer = true;
      s.onload = function () { done(); };
      s.onerror = function () { done(); };
      document.head.appendChild(s);
    }).then(GISを待つ);
    return 読込;
  }

  var 用意 = null;
  function 用意する() {
    if (!Googleを使う()) return Promise.resolve();   // BOXONLY-1: Google の部品は読み込まない
    if (用意) return 用意;
    用意 = GISを読む().then(function () {
      // RELOGIN-1（12/12 本多さん「Hub を使うとき、Google のログインを毎回しないといけない」）:
      //   トークンは 1 時間で切れる。ブラウザに Google アカウントが複数あると、自動で選べずに毎回アカウント選択が出る。
      //   直前まで使っていた人（12 時間以内）のアカウントを login_hint で伝えて、その人のまま静かに取り直す。
      //   FedCM（Chrome の新しいログインのしくみ）も使う
      var 前の人 = ''; try { var lm = JSON.parse(localStorage.getItem('fm_last_email') || 'null'); if (lm && lm.e && Date.now() - lm.at < 12 * 3600 * 1000) 前の人 = lm.e; } catch (e) {}
      var 設定 = { client_id: クライアントID, auto_select: true, use_fedcm_for_prompt: true, cancel_on_tap_outside: false,
        callback: function (res) { if (res && res.credential) 名乗る(res.credential); } };
      if (前の人) 設定.login_hint = 前の人;
      google.accounts.id.initialize(設定);
      置き場所.forEach(描く);
      if (!通行証が生きている()) { try { google.accounts.id.prompt(); } catch (e) {} }
    });
    return 用意;
  }

  function 描く(el) {
    if (!el || el.getAttribute('data-fm-drawn')) return;
    el.setAttribute('data-fm-drawn', '1');
    el.style.display = 済み() ? 'none' : 'inline-block';
    if (Googleを使う()) try {
      google.accounts.id.renderButton(el, { type: 'standard', size: 'small', text: 'signin' });
    } catch (e) {}
    Boxのボタン(el);   // BOXLOGIN-1
  }

  function トークンを得る() {
    if (!Googleを使う()) return Promise.resolve('');
    覚えているものを使う();
    if (トークン && 期限 - Date.now() > 5 * 60 * 1000) return Promise.resolve(トークン);
    トークン = ''; メール = '';
    return 親に頼む().then(function (t) { if (t && 期限 - Date.now() > 5 * 60 * 1000) return t; return 自分でサインイン(); });
  }
  function 自分でサインイン() {
    return 用意する().then(function () {
      if (トークン) return トークン;
      return new Promise(function (done, fail) {
        var 時間切れ = setTimeout(function () {
          待っている = null;
          置き場所.forEach(function (el) { el.style.display = 'inline-block'; });
          ログイン案内を出す();
          fail(new Error('ログインが切れました。上の「ログインする」を押してください'
                         + '（別の窓でログインすると、この画面は自動で読み直します）'));
        }, 埋め込みか() ? 6000 : 20000);
        待っている = function () { clearTimeout(時間切れ); done(トークン); };
        try { google.accounts.id.prompt(); } catch (e) {}
      });
    });
  }

  // 「Failed to fetch」は Google 側の一時的な失敗が多い。3回まで少し待って試し直す
  function 呼ぶ(name, args) {
    var 残り = 3;
    function 試す() {
      return 呼ぶ一回_(name, args).catch(function (e) {
        if (--残り > 0 && /Failed to fetch|NetworkError|Load failed/.test(String(e && e.message))) {
          return new Promise(function (r) { setTimeout(r, 1500); }).then(試す);
        }
        throw e;
      });
    }
    return 試す();
  }

  function 呼ぶ一回_(name, args) {
    var 名 = 引数名[name];
    if (!名) return Promise.reject(new Error('知らない操作です: ' + name));
    return 資格を得る().then(function (cr) {   // BOXLOGIN-1: Box の通行証があればそれ、無ければ Google
      var body = { action: name }; if (cr.s) body.hubSession = cr.s; else body.idToken = cr.t;
      名.forEach(function (k, i) { body[k] = (args || [])[i]; });
      if (速い中継で(name, args)) {   // FAST-5: まず速い中継。fallback か通信の失敗なら Apps Script へ
        var ctl = (typeof AbortController === 'function') ? new AbortController() : null; var tm = ctl ? setTimeout(function () { ctl.abort(); }, (name === '写し_索引を配る' || name === '製造_重なり') ? 30000 : 8000) : null;
        return fetch(速い中継, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined })
          .then(function (res) { return res.text().then(function (t) { var r = null; try { r = JSON.parse(t); } catch (e) {} if (!r || (!r.ok && r.fallback)) throw new Error('FB'); return { status: res.status, text: function () { return Promise.resolve(t); } }; }); })
          .catch(function () { return fetch(中継, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' }); })
          .then(function (res) { if (tm) clearTimeout(tm); return res; });
      }
      return fetch(中継, {
        method: 'POST',
        // text/plain にすると事前確認（preflight）が飛ばない。
        // Apps Script は OPTIONS に答えられないので、これが要る。
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(body),
        redirect: 'follow'
      });
    }).then(function (res) {
      return res.text().then(function (t) {
        var r;
        try { r = JSON.parse(t); }
        catch (e) { throw new Error('中継の返事を読めませんでした（' + res.status + '）'); }
        if (!r.ok) {
          if (/サインイン|この画面あて/.test(r.error || '')) 忘れる();   // Box の通行証も消す（切れたときの文に「サインイン」が入る）
          throw new Error(r.error || '不明なエラー');
        }
        D1に知らせる(name, args, r.data);   // HUBDB-1: 書いたらすぐ D1 にも
        return r.data;
      });
    });
  }

  global.FM = {
    呼ぶ: 呼ぶ,
    名乗っている: function () { var o = 通行証(); if (o && o.exp - Date.now() > 60 * 1000) return o.e; if (!Googleを使う()) return ''; 覚えているものを使う(); return (トークン && 期限 - Date.now() > 60 * 1000) ? メール : ''; },   // BOXLOGIN-1: Box の通行証が先
    資格をもらう: function () { return 資格を得る(); },   // BOXLOGIN-1: hub-auth.js から
    Boxでログイン: function () { return Boxでログイン(); },   // SIGNIN-2: 期限切れは「まだ」にする
    トークンをもらう: function () { return トークンを得る(); },   // 組み込んだ画面（iframe）から頼まれたとき
    ログイン窓を開く: ログイン窓を開く,
    サインインのボタンを置く: function (el) {
      if (!el) return;
      if (置き場所.indexOf(el) < 0) 置き場所.push(el);
      el.style.display = 済み() ? 'none' : 'inline-block';
      Boxのボタン(el);   // BOXLOGIN-1: Google のボタンが読めなくても Box は出す
      用意する().then(function () { 描く(el); }).catch(function () {});
    },
    名札を置く: function (el) { if (!el) return; if (名札たち.indexOf(el) < 0) 名札たち.push(el); 名札を描く(el); },   // BOXLOGIN-3
    入口: 入口,   // BOXONLY-1: Hub 本体（index.html）から
    ログアウト: function () { ログアウトする(); },   // BOXLOGIN-3
    // 押されたときにサインインを始める（開いた瞬間に窓を出したくない画面向け）
    ようい: function () { return 用意する(); }
  };

  覚えているものを使う();
})(window);
