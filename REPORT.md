# REPORT — breeze-name-slice-inventory

基準コミット: `3ec8ff62` (`main` 先端、PR #676 取り込み後)  
作業ブランチ: `lane/breeze-name-slice-inventory`

## 目的と判定基準

`slice(0, 64)` は UTF-16 code unit 境界で切るため、63〜64 文字目に astral character（絵文字等のサロゲートペア）が跨ぐと high surrogate だけを残す。今回は実行時ツリー内の `slice(0,64)` を全件棚卸しし、次の基準で分類した。

- **保存経路**: IndexedDB / settings / contacts / messages / relay KV / signed transcript / encrypted history-transfer payload などに入り、後でデータとして読み戻されるもの。孤立 surrogate がデータ化するため `sliceNoSplit` に是正する。
- **表示専用・揮発**: textContent 表示または短期の in-memory state にだけ使われ、保存されないもの。実害は表示境界の化けだけなので今回は触らない。
- **名前以外**: message id、contact id、group id、ciphertext fragment、配列件数制限、sticker reference id など。今回の lane の対象である name truncation ではないため触らない。

表の行番号は基準コミット `3ec8ff62` の位置。`_worker.js` と `server/breeze-worker.js` は byte-identical mirror なので同一行としてまとめた。

## 全件分類表

| 基準位置 | 対象 | 分類 | 結果 |
|---|---|---|---|
| `index.html:3816` | `safeMsgId` の id | 名前以外（id） | 未変更。直前の regex が ASCII 許可集合だけを残すため astral は到達しない。 |
| `index.html:4816` | home relay の `label` | 保存経路（settings） | **是正**。`sliceNoSplit(e.label, 64)`。 |
| `index.html:5093` | `addHomeRelay` の `label` | 保存経路（settings） | **是正**。`sliceNoSplit(entry.label, 64)`。 |
| `index.html:8406` | setup の表示名 `msg-name-random` | 保存経路（identity/account data） | **是正**。`sliceNoSplit(...trim() || '', 64) || 'Anonymous'`。 |
| `index.html:8718` | `addContact` の `safeName` | 保存経路（contacts） | **是正**。 |
| `index.html:11586` | incoming `msg.fromName` cap | 保存経路（messages、後続 contact 作成） | **是正**。 |
| `index.html:11591` | `replyTo.msgId` | 名前以外（message id） | 未変更。name slice ではない。 |
| `index.html:11661` | self-sync `sfFor` lookup | 名前以外（contact/account id） | 未変更。 |
| `index.html:11666` | self-sync `sfName` | 保存経路（`addContact` 経由で contacts） | **是正**。 |
| `index.html:11838` | group invite `inviteName` | 保存経路（group contact record） | **是正**。 |
| `index.html:11847` | group invite member `name` | 保存経路（group roster） | **是正**。 |
| `index.html:13809` | typing indicator `_safeSenderName` | 表示専用・揮発 | 未変更。数秒で消える in-memory dict key と typing 表示だけ。 |
| `_worker.js:1740` / `server/breeze-worker.js:1740` | `payload.slice(0,64)` dedup key | 名前以外（暗号文 fragment） | 未変更。表示名ではなく dedup 用 fingerprint。 |
| `_worker.js:1763` / mirror | relayed `fromName` | 保存経路（mailbox KV に入り poll で読み戻される） | **是正**。既存 worker `sliceNoSplit` を使用。 |
| `_worker.js:1768` / mirror | self-sync `sfFor` | 名前以外（id） | 未変更。 |
| `_worker.js:1770` / mirror | self-sync `sfName` | 保存経路（mailbox KV に入り contact 名として読み戻される） | **是正**。 |
| `_worker.js:1805` / mirror | `groupId.slice(0,64)` | 名前以外（group id） | 未変更。同じ行の `groupName.slice(0,50)` は 64 棚卸しの厳密対象外だが、後述の残課題に記録。 |
| `src/app/call.js:496` | 1:1 call display name | 表示専用（レーン指定済み） | 未変更。 |
| `src/app/group-call.js:112` | group call display name | 表示専用（レーン指定済み） | 未変更。 |
| `src/app/device-alerts.js:95` | `events.slice(0,64)` | 名前以外（配列件数 cap） | 未変更。文字列 truncation ではない。 |
| `src/app/group-create.js:211` | relay join response の group `name` | 保存経路（contacts） | **是正**。module-local `sliceNoSplit` を追加。 |
| `src/app/group-create.js:258` | `safeMemberList` の member `name` | 保存経路（group roster） | **是正**。 |
| `src/app/group-protection.js:18` | signed roster member `name` | 保存経路・署名 canonical bytes | **是正**。署名対象が孤立 surrogate を含まないようにした。 |
| `src/app/group-protection.js:25` | signed invite group `name` | 保存経路・署名 canonical bytes | **是正**。 |
| `src/app/history-sync.js:125` | transferred member `name` | 保存経路（encrypted history transfer → import） | **是正**。 |
| `src/app/history-sync.js:127` | transferred group `name` | 保存経路（encrypted history transfer → import） | **是正**。 |
| `src/app/history-sync.js:193` | self-sync `sfFor` lookup | 名前以外（id） | 未変更。 |
| `src/app/history-sync.js:200` | self-sync `sfName` | 保存経路（`addContact` 経由で contacts） | **是正**。 |
| `src/app/history-tools.js:58` | imported sender `senderName` | 保存経路（imported messages） | **是正**。 |
| `src/app/lookalike-names.js:25` | lookalike comparison `values()` | 表示/判定のみ・揮発 | 未変更。既存 contact 値を in-memory で比較するだけで書き戻さない。 |
| `src/app/lookalike-names.js:98` | `setContactNickname` | 保存経路（contacts） | **是正**。 |
| `src/app/message-requests.js:3` | requester `cleanName` | 保存経路（quarantine state、accept 後 contacts） | **是正**。 |
| `src/app/offline-pairing.js:10` | pairing invite `cleanName` | 保存経路（signed invite envelope → accepted contact） | **是正**。 |
| `src/app/stickers.js:47` | sticker `pack` reference | 名前以外（reference field） | 未変更。表示用 pack 名ではない。 |
| `src/app/stickers.js:48` | sticker `id` | 名前以外（reference id） | 未変更。 |

集計: 論理 site 35 件中、保存経路の name truncation **21 件を是正**、表示専用/揮発または名前以外 **14 件は未変更**。`_worker.js` と `server/breeze-worker.js` の mirror は両方に同じ変更を入れ、byte-identical を維持した。

## 既に是正済みだったもの

基準コミット時点で次は既に `sliceNoSplit` だったため、今回は触らなかった。

- PR #675: `src/app/call-history.js` の call-history name。
- PR #676: `src/app/file-transfer.js` の file name/manifest name。

レーン指示で対象外と確定されていた `call.js:496`、`group-call.js:112`、index.html 側 fileData 表示名 `slice(0,255)` 2 箇所も変更していない。

## 実装内容

1. `index.html` では既存の initMessenger closure 内 `sliceNoSplit`（4544 行付近）を再利用し、保存 ingress 8 件を置き換えた。
2. `_worker.js` / `server/breeze-worker.js` では既存 worker `sliceNoSplit`（120 行付近）を使い、relay mailbox に入る `fromName` / `sfName` を置き換えた。
3.  standalone deployed ESM module 側には同じ small helper を module-local に追加し、保存 ingress を置き換えた:
   - `src/app/group-create.js`
   - `src/app/group-protection.js`
   - `src/app/history-sync.js`
   - `src/app/history-tools.js`
   - `src/app/lookalike-names.js`
   - `src/app/message-requests.js`
   - `src/app/offline-pairing.js`
4. crypto algorithm、wire format version、公開 API schema、i18n key、README/約束文言は変更していない。
5. `index.html` の inline script hash が変わったため `node tools/csp-hash.mjs --write` を実行し、`_headers` と `tauri/src-tauri/tauri.conf.json` の CSP hash を同期した。

## 回帰テスト

追加/更新した主なテスト:

- `tests/name-slice-inventory.test.js`（新規、17 tests）: inline storage ingress が `sliceNoSplit` を使い、旧 plain-slice 形が戻らないことを pin。
- `tests/group-create.test.js`: relay-supplied group name と member name の境界ケース。
- `tests/group-protection.test.js`: signed transcript/roster 内の name が surrogate pair を分断しないこと。
- `tests/history-sync.test.js`: transferred group/member names。
- `tests/history-tools.test.js`: imported senderName。
- `tests/lookalike-names.test.js`: persisted nickname。
- `tests/message-requests.test.js`: quarantined/accepted contact names。
- `tests/offline-pairing.test.js`: signed pairing envelope names。
- `tests/relay-multirelay.test.js`: settings に保存される relay label。
- `tests/worker.test.js`: relayed `fromName` / `sfName`。
- `tests/random-id-button.test.js`: setup form の期待 snippet を新実装に同期。

full suite 実行中に、index.html の code slice を `new Function` で評価する既存 harness が closure 内 `sliceNoSplit` を解決できず 5 files / 21 tests で `ReferenceError` になった。テストを弱めるのではなく、抽出した production snippet の実行環境に同じ helper を注入して harness を修正した。対象: `group-invite`, `no-default-server`, `server-gate`, `relay-fanout`, `relay-invite-failover`（関連する `relay-multirelay` は明示 parameter に追加）。

## 検証結果

- `npm test`: **247/247 test files passed, 4095/4095 tests passed**。
- `./validate.sh`: **PASSED**（43/44 pass, 0 fail, 1 warning）。warning は `index.html` が 15,980 行で 16,000 行 cap に近い既存の line-budget 警告。
- `cmp -s _worker.js server/breeze-worker.js`: byte-identical を確認。
- `git diff --check`: clean。

## 選ばなかった案と理由

1. **表示専用箇所もすべて直す案** — レーンで禁止されており、保存されないため実害は表示境界の一時的な化けだけ。差分を小さく保つため触らなかった。
2. **`sliceNoSplit` を新しい shared runtime module に抽出する案** — worker、inline closure、deployed ESM module をまたぐ共有化は import/wiring/asset surface を増やし、今回の小さい修正に対して過大。mirror drift リスクも増えるため、既存方針どおり small local copy を使った。
3. **`Array.from(s).slice(0, 64).join('')` に変える案** — cap の単位が UTF-16 code unit から Unicode code point に変わり、64 units 上限を超える文字列を保存し得る。worker/client の sanitize output や既存 storage bounds との semantic を変えるため不採用。
4. **`toWellFormed()` で lone surrogate を U+FFFD に変換する案** — 壊れた入力を置換文字として保存してしまい、切り詰め前の astral character は復元できない。境界で dangling half を落とす既存 `sliceNoSplit` 仕様の方がデータとして明確。
5. **ID/ciphertext/配列 cap まで一律変更する案** — name truncation ではなく、dedup key や id 比較の wire/storage semantics を不必要に変えるため対象外とした。
6. **既存の壊れた保存値を migration で修復する案** — lone high surrogate から元の astral character は復元できず、signed/exported data を silent rewrite する危険がある。今回は ingress 是正に限定した。
7. **64 以外の name cap も同時に是正する案** — lane は残存 `slice(0,64)` の棚卸しだったため、別 cap は scope creep と判断した。ただし次ループ向けに下記へ残課題として記録する。

## 残課題・ループへの還元

64 以外の cap を粗く確認したところ、name-like な truncation が残っている。これらは今回の厳密対象外だが、保存経路になり得るため、次は `slice(0,N)` 全般または name-like identifier を対象に別 inventory を回すべき。

- `_worker.js` / `server/breeze-worker.js`: `groupName.slice(0,50)`（1805、1835）、group creator/member names の `.slice(0,30)`、group rename `.slice(0,50)`。
- `src/app/group-file.js`: file display name `slice(0,128)`。
- `src/app/stickers.js`: sticker pack display name `slice(0,48)`。
- `index.html`: fileData 表示名 `slice(0,255)` 2 箇所はレーン指定どおり display-only として未変更だが、self-sync/表示ラベルのデータ流れを再確認する価値がある。
- `index.html`: `group.lastMsg = label.slice(0,30)` は name 専用ではないが、絵文字を含む preview label の保存値なので同じクラスの境界化けがあり得る。

プロセス面の還元:

- index.html から production snippet を切り出して `new Function` で実行するテストは、closure 内 helper を追加しただけで壊れる。今後は dependency list を明示 parameter に寄せるか、共通 harness helper に集約するとよい。今回の 5 file / 21 test の失敗はその典型だった。
- grep inventory は `slice(0,64)` 固定だと、同じ問題を持つ `slice(0,30/48/50/128/255)` を拾えない。次回 seed は正規表現を `slice\(0\s*,\s*\d+\)` に広げ、変数名と dataflow で絞るべき。
- `sliceNoSplit` は deployed runtime 制約上複数 copy が存在する。今回は各経路の挙動テストで押さえたが、長期的には copy 間 drift を検出する source/behavior parity test があると安全。
