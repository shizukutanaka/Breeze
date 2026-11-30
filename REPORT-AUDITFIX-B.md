# REPORT-AUDITFIX-B — 修正レーンB（サーバー側 `_worker.js`）

## 変更点

ブランチ: `fix/worker-backup-limits`（`f2a7b6b0` 起点）

1. `f526a2a5` — バックアップ upload 系 2 経路だけ router の本文上限を 6MB に引き上げた
   - 対象: `/api/backup/upload`, `/api/backup/simple-upload`
   - 他の全経路は従来どおり 512KB。
   - handler 側の backup 文字列 5MB 上限は変更していない。
2. `81ea82aa` — `/api/backup/simple-delete` が `kvDel` 失敗時に `ok:true` を返さないようにした
   - 失敗時は 500 `STORE_FAILED`。
3. `eb97a5c7` — `/api/account/delete` が削除結果を検証し、`erased` に実際に成功した区分だけを返すようにした
   - いずれかの消去/残渣掃除が失敗した場合は 500 `STORE_FAILED` を返し、成功側の `erased` だけを併記する。
   - alias、group roster、sent-copy sweep、frank/report sweep のカウンタも永続化できた場合だけカウントする。
4. `b3eb9276` — billing pass 発行・claim 済み化で `kvPut` 失敗を成功扱いしないようにした
   - pass/byref/claim レコードの書き込み失敗時、webhook は token を返さず 500 `STORE_FAILED`。
   - claim 済み化の書き込み失敗時、token を返さず 500 `STORE_FAILED`（後で再試行できる）。

変更ファイルは `_worker.js` と回帰テスト 3 件のみ。push 系エンドポイント、暗号プリミティブ、認証方式の既定値、endpoint 構成には触れていない。

## 回帰テスト追加

- `tests/worker.test.js`
  - 1MB backup body が `/api/backup/upload` と `/api/backup/simple-upload` の router チェックを通ること。
  - `/api/signal` では 512KB 超が従来どおり 413 `BODY_TOO_LARGE` になること。
  - account/delete で `backup:{userId}` の KV delete が失敗したとき、500 `STORE_FAILED`・`ok:false` となり、`erased` が `backup` を含まず成功した store のみを含むこと。
- `tests/recovery-simple.test.js`
  - simple backup delete の KV delete 失敗時に 500 `STORE_FAILED` となり、slot が残ること。
- `tests/billing-pass.test.js`
  - pass record / claim record の書き込み失敗時に webhook が token を返さず 500 `STORE_FAILED` となること。
  - claim 済み化の書き込み失敗時に token を返さず、復旧後の retry が 1 回だけ claim できること。

## 検証結果

- `node -c _worker.js` — PASS
- `npx vitest run tests/worker.test.js --testTimeout=20000` — PASS（483 tests）
- `npx vitest run tests/recovery-simple.test.js --testTimeout=20000` — PASS（30 tests）
- `npx vitest run tests/billing-pass.test.js --testTimeout=20000` — PASS（15 tests）
- `npx vitest run tests/presence-store-do.test.js tests/mailbox-store-do.test.js tests/mailbox-store.test.js --testTimeout=20000` — PASS（46 tests）
- `./validate.sh` — PASSED（44 checks: 42 pass / 0 fail / 2 warnings, score 165/171）
  - warning は既存の toast i18n 94% と index.html 行数 15,967。

## 全件テストの状態（未完・ blocker あり）

`npx vitest run --testTimeout=20000` を実行したが、全合格にはならなかった:

- 205 / 213 test files passed
- 3409 / 3414 tests passed
- failed suites: 4、failed tests: 5

失敗は 2 群に分かれる。

1. `tests/cloudflare.test.js` — `server/breeze-worker.js` が `_worker.js` と byte-identical でない
   - このファイルは `_worker.js` の byte copy で、base では一致していた。
   - 今回 `_worker.js` を直した以上、完全一致させるには `server/breeze-worker.js` も更新する必要がある。
   - しかし今回の指示は「`_worker.js` 以外のファイルへの変更禁止（テストファイルの追加は可）」なので、この copy には触れていない。
   - したがって、この 1 件は許可された変更範囲では解消できない。Node host 側は今回の修正をまだ持たない。
2. base commit `f2a7b6b0` に既存する未解決 merge-conflict marker
   - `_headers` と `tauri/src-tauri/tauri.conf.json` に `<<<<<<< HEAD` / `=======` / `>>>>>>> refs/remotes/origin/pr-644` がコミット済みファイル内に残っている。
   - このため `tauri.conf.json` を JSON.parse する tests（deeplink-registration / tauri-bundle / tauri-icons / tauri-plugins / packaged-locales / wrapper-versions）が構文エラーになり、`_headers` を読む Node host static test も CSP header を出せない。
   - これらも `_worker.js` でもテスト追加でもないため、今回の禁止条件では修正できない。

## 未検証事項

- 実 Cloudflare KV での部分的 write/delete failure（単体テストは mock KV の throw で固定）。
- 実デプロイ上での 512KB 超 backup upload/download の E2E。
- Node host での修正後挙動（`server/breeze-worker.js` の同期が指示上できないため）。
- billing webhook の event dedupe marker と発行失敗 retry の組合せ（今回の指定範囲外。失敗自体は 500 で返る）。

## push 状態

`git push -u origin fix/worker-backup-limits` を 2 回試行したが、SSH egress proxy 側で `kex_exchange_identification: read: Connection reset by peer` となり完了しなかった。`gh auth status` は未ログイン、HTTPS push に使える credential helper/token も環境になかった。ブランチとコミットは worktree に作成済みだが、認証/ネットワーク blocker により push は未完了。
