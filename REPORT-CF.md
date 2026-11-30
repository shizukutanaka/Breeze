# Cloudflare 接続省力化レポート

対象: `feat/cf-setup-effortless`（`main` ba8fb81 起点）。配備される Worker 本体、KV の内容、暗号プリミティブ、`tests/e2e/` は変更していない。

## 変更ファイル一覧

- `src/app/cloudflare.js` — 1アクション連鎖、操作ロック、複数アカウント選択、権限別 401/403 エラー、トークン作成テンプレート URL。
- `src/app/settings-panel.js` — 設定画面側のトークン作成リンクを同じテンプレート URL に統一し、アカウント選択欄を追加。
- `index.html` — inline English i18n 文言のみ（ガイド文・リンク文・新規エラー/選択文言・quick setup help）。
- `locales/*.json` 107 ファイル — 新規 i18n キーを全ロケールへ追加し、`cfGuideText` / `cfCreateTokenLink` / `helpSetCloudflareQuick` を更新。`ja.json` は実訳、他ロケールは既存の二層ルールに従い English fallback。
  - `af.json am.json ar.json as.json az.json be.json bg.json bn.json bs.json ca.json ceb.json ckb.json cs.json cy.json da.json de.json dv.json el.json eo.json es.json et.json eu.json fa.json fi.json fr.json fy.json ga.json gd.json gl.json gu.json ha.json haw.json he.json hi.json hr.json ht.json hu.json hy.json id.json ig.json is.json it.json ja.json jv.json ka.json kk.json km.json kn.json ko.json ku.json ky.json lb.json lo.json lt.json lv.json mg.json mi.json mk.json ml.json mn.json mr.json ms.json mt.json my.json nb.json ne.json nl.json ny.json or.json pa.json pl.json ps.json pt-BR.json pt-PT.json qu.json ro.json ru.json sd.json si.json sk.json sl.json sn.json so.json sq.json sr.json st.json su.json sv.json sw.json ta.json te.json tg.json th.json tl.json tr.json tt.json ug.json uk.json ur.json uz.json vi.json xh.json yi.json yo.json zh-CN.json zh-TW.json zu.json`
- `tests/cloudflare.test.js` — 新規/更新テスト。
- `tests/notif-ask.test.js` — 新規 i18n キー 6 件で inline English key set が 1176 → 1182 になったため、既存の key-count assertion を実数に合わせた。内容確認の assertion は弱めていない。
- `_headers`, `tauri/src-tauri/tauri.conf.json` — `index.html` 変更に伴う CSP inline-script hash の再生成のみ（`node tools/csp-hash.mjs --write`）。

変更していない: `_worker.js`、`server/`、`src/crypto/`、配備 Worker の中身、KV 構造、workers.dev 配備手順のサーバー側要件、`tests/e2e/`。

## 新しい利用者導線

### 単一アカウントの通常経路

1. 設定の Cloudflare 節から「Open the pre-filled Cloudflare token form」を開く。
2. Cloudflare でトークンを作成してコピーする。テンプレートが効けば 3 権限は入力済み。効かない場合でも、ガイド文どおり `Account Settings: Read` / `Workers Scripts: Edit` / `Workers KV Storage: Edit` の 3 つを選ぶ。
3. Breeze に貼り付ける。前後の空白・改行は `trim()` で除かれる。未入力では主ボタンは押せない。
4. 「Connect & set up server」を **1回** 押す。

押した後はクライアントが自動で、保存 → token verify → account resolve → KV namespace 検索/作成 → Worker source 読込 → Worker upload → workers.dev 有効化/必要時 subdomain 登録 → `/api/health` まで進む。進捗と失敗箇所は既存の `cfStep*` 表示に出る。失敗時はそのステップで止まり、成功済みと偽らない。

したがって、貼り付け後の初回主導線は **1アクション**（配備完了または理由つき失敗）になった。従来の Save / Verify / Set up server / Disconnect は修理・再確認用に残している。

### 複数アカウント

token verify または account resolve で複数アカウントが見えた場合、先頭を黙って使わない。配備前に `cfErrAccountRequired` で止まり、アカウント選択 `<select>` を表示する。利用者が選ぶと選択が端末内レコードに保存され、account ステップの失敗から自動で配備へ復帰する。この場合だけ追加の利用者操作が 1 回入る。

## 権限不足エラー

Cloudflare API が 401/403 を返した場合、操作に必要な権限名をエラーへ含める。

- `/accounts`: `Account Settings: Read`
- KV namespace list/create: `Workers KV Storage: Edit`
- Worker script upload、script subdomain 有効化、workers.dev subdomain 登録/取得: `Workers Scripts: Edit`

Cloudflare が返したエラー詳細は、token 文字列を含まない場合だけ短く添える（既存の token 非露出ルールを維持）。token verify 自体の失敗は従来どおり invalid/expired token として扱う。

## トークン作成リンクの判断と根拠

リンクは差し替えた。現在の URL は `CLOUDFLARE_TOKEN_URL` として `src/app/cloudflare.js` に定義し、設定画面と初回 setup 画面で共通利用する。

根拠は Cloudflare 公式ドキュメント「API token template URLs」:
`https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/`

確認した内容:

- user token template URL の形式として `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=[ENCODED_PERMISSIONS]&accountId=*&zoneId=all&name=[TOKEN_NAME]` が明記されている。
- `permissionGroupKeys` は URL-encoded JSON array で、user token URL では short permission key を使う。
- 公式 permission reference に `account_settings`、`workers_scripts`、`workers_kv_storage` がある。Workers の公式例でも `workers_scripts` / `workers_kv_storage` が使われている。
- したがって、この URL 形式は発明ではなく公式に文書化された dashboard prefill 形式。

なお同ドキュメントは、user token URL では解決できない key が静かに落ちる可能性があると案内している。実ブラウザでの prefill 表示は未検証なので、ガイド文は「3 権限を選ぶ」手順も残している。

## 追加/更新テストと結果

`tests/cloudflare.test.js`（36 tests）:

- 1回の quickstart クリックで save → verify → account → KV → worker upload → subdomain → health まで進むことを mock fetch で確認。
- 入力なしでは主ボタンが disabled、実行中の重複 chain は `cfErrBusy` で拒否され、token verify が二重に走らないことを確認。
- chain が account ステップの失敗理由で止まることを確認。
- 複数アカウントで deploy せず停止し、明示選択後に選択 account へ deploy 再開することを確認。
- 403 時に権限名が出ることを確認:
  - account resolve → `Account Settings: Read`
  - KV create → `Workers KV Storage: Edit`
  - Worker upload → `Workers Scripts: Edit`
- 既存の token 非露出、KV pagination、multipart upload shape、deployed-but-unverified、proxy path allowlist 等のテストは弱めていない。

実行結果（作業完了時）:

- `npx vitest run tests/cloudflare.test.js tests/notif-ask.test.js`: 2 files / 41 tests passed（cloudflare 36 + notif-ask 5）。
- `./validate.sh`: PASSED、44 checks / 42 pass / 0 fail / 2 warnings、score 165/171。警告は既存傾向の Toast i18n 94% と index.html line count 15969。
- `npx vitest run`: 208 files / 3363 tests passed、exit 0（duration 131.41s）。
- `node tools/i18n-check.mjs`: exit 0。全 107 ロケールが core/total 100%。

## 未検証事項

- 実 Cloudflare token を使った実アカウントへの deploy は行っていない。
- Cloudflare dashboard でテンプレート URL の 3 権限が実際に prefill される表示確認は行っていない（公式形式と key 名の確認どまり）。
- 複数アカウントの実 Cloudflare アカウントでの picker 表示は mock fetch ベースの確認どまり。
- 大量アカウント（50件超）の表示は既存どおり先頭 50 件まで。
