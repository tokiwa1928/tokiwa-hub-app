# Tokiwa Hub（画面 / GitHub Pages）

どのアカウントの Claude で作業しても同じやり方になるように、決まりごとをここに書きます。
サーバー側（`tokiwa1928/tokiwa-hub`）の CLAUDE.md も読んでください。守ることはそちらにまとめています。

**このリポジトリは公開されています。** 鍵・パスワード・人の連絡先・社内の機密は、ファイルにもコミットにも書かないこと。

## 画面を変えて出す手順（main に push = すぐ本番）

1. `DEPLOY_CHECKLIST.md` を見る。
2. `service-worker.js` の `CACHE_VERSION`（`tokiwa-hub-vNNN`）と `RUNTIME_CACHE`（`tokiwa-hub-runtime-vNNN`）を1つずつ上げる。上げないと古い画面が残る。
3. `changelog.json` の `"items": [` のすぐ後ろに1件足す。**改行は CRLF のまま**にする。
4. 変えた HTML の `<script>` を取り出して `node --check` をかける。
5. 画面を確かめる: `python3 -m http.server 8766` ＋ Playwright。
   - `script.google.com` への呼び出しは返事を作って差し替え、127.0.0.1 以外への通信は止める。
   - `hub-auth.js` は空の中身で差し替える（そのままだとサインイン待ちで止まる）。
6. コミットして `git push origin main` と `git push origin main:claude/proof-ai-trial` の両方。

## 中継（tools/fm-relay・tools/fm-fast）

- `tools/fm-relay` は Apps Script。直したら `tokiwa-hub` の Actions「中継を Apps Script へ配る」で配るか、エディタで デプロイを管理 → 鉛筆 → 新しいバージョン。**新規デプロイはしない**（URL が変わって画面がつながらなくなる）。
- `tools/fm-fast` は Cloudflare Worker。main に push すると自動で配られる。
