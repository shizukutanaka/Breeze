# REPORT — Breeze 名前切り詰め slice の保存経路/表示経路切り分け（第73波）

基点: `c61a7db1`  
ブランチ: `lane/breeze-name-slice-classify`  
状態: 完了

## 結論

- 現行 production tree の名前系 `slice(0, 64)` / `slice(0, 255)`、および literal ではないが同じ 64 cap の `PROFILE_NAME_MAX` 切り詰めを実コードの dataflow で切り分けた。
- **保存経路と確定した 3 論理箇所だけ**を既存 `sliceNoSplit` セマンティクスに揃えた:
  1. `src/app/profile.js` の profile display name sanitize
  2. `index.html` の multi-device self-sync 添付ファイル名 label
  3. `index.html` の 1:1 受信添付ファイル名 label
- `call.js` / `group-call.js` / typing indicator / lookalike 判定など、保存されない箇所は一切変更していない。
- `sliceNoSplit` は単一の exported 共通部品ではなく、worker・index.html inline closure・複数 deployed ESM module に同一セマンティクスの局所 copy として存在する。`profile.js` には再利用可能な export が無かったため、既存 copy と同じ small local helper を置いた。共有 module 新設は行っていない。
- crypto、wire format version、Worker endpoint、i18n key、README/SPEC/version/CI 定義は変更していない。

## 判定基準

- **保存経路**: IndexedDB（messages/contacts/identity/settings/calls）、relay mailbox/KV、送信 payload、backup/export、signed transcript、history-transfer payload に入り、後でデータとして読み戻されるもの。
- **表示経路のみ/揮発**: `textContent` や短期の in-memory state にだけ使われ、永続化も送信もされないもの。
- **名前以外**: message id、contact/account/group id、ciphertext fragment、配列件数 cap、sticker reference id など。

行番号は修正後 worktree の現行位置。`_worker.js` と `server/breeze-worker.js` は byte-identical なので同じ行としてまとめる。

## 今回「保存経路」と確定し修正した箇所

| 位置 | 実コードの流れ（根拠） | 判定と修正 |
|---|---|---|
| `src/app/profile.js:44` | `sanitizeProfile()` は profile panel/settings の両方から `_saveProfile()` に入り、`src/app/profile.js:213` で settings、`217` で identity に保存される。受信側でも `index.html:11792-11797` が `parseProfilePayload()` → `c.profileName` / `c.name` → `dbPut('contacts')` と進む。送信 payload も同じ sanitizer 経由。 | **保存+送信経路**。`stripBidi(...).slice(0, PROFILE_NAME_MAX)` を `sliceNoSplit(stripBidi(...), PROFILE_NAME_MAX)` に変更。 |
| `index.html:11681` | self-sync 添付では `fp.name` から `fileName` を作り、`11683-11686` で `fileText` を messages に `dbPut` し、contact の `lastMsg` にも保存する。表示だけの変数ではない。 | **保存経路**。`fp.name.slice(0, 255)` を `sliceNoSplit(fp.name, 255)` に変更。 |
| `index.html:12228` | 1:1 受信添付では `_fp.name` から作った `text` が `12230` で messages に `dbPut` され、reload 時の履歴にも残る。`appendMsg` は保存後の表示にすぎない。 | **保存経路**。`_fp.name.slice(0, 255)` を `sliceNoSplit(_fp.name, 255)` に変更。 |

補足: 両 file path で `fileData` JSON 本体は書き換えていない。欠陥は「切り詰め結果の派生 label が messages/lastMsg に保存される」ことであり、元の未切り詰め `fileData` は wire payload/添付メタデータとして残す。wire format を変えないためである。

## 現行に残る raw `.slice(0,64)` / `.slice(0,255)` の全件切り分け

現行 production treeには raw `.slice(0,255)` は残っていない。raw `.slice(0,64)` は次のとおり。

| 位置 | 対象 | 判定 | 根拠 |
|---|---|---|---|
| `index.html:3816` | `safeMsgId` | 名前以外 | 直前の regex が ASCII 許可集合だけを残す message id sanitizer。表示名ではない。 |
| `index.html:11591` | `replyTo.msgId` | 名前以外 | message id cap。名前ではない。 |
| `index.html:11661` / `src/app/history-sync.js:198` | `msg.sfFor` | 名前以外 | contact/account id の lookup key。表示名ではない。 |
| `index.html:13809` | typing indicator の senderName | 表示経路のみ/揮発 | `_groupTypingState` の in-memory key になり、5 秒で stale 削除され timeout でクリアされる（`index.html:13810-13838`）。IndexedDB・送信 payload に入らない。 |
| `_worker.js:1740` / `server/breeze-worker.js:1740` | `payload.slice(0,64)` | 名前以外 | ciphertext fragment を使う per-isolate dedup fingerprint。名前ではない。 |
| `_worker.js:1768` / mirror | `sfFor` | 名前以外 | self-sync対象の contact/account id。 |
| `_worker.js:1805` / mirror | `groupId` | 名前以外 | group id。なお同行の `groupName.slice(0,50)` は今回の 64/255 inventory の厳密対象外だが、次の種として後述。 |
| `src/app/stickers.js:47` | sticker `pack` | 名前以外 | sticker reference field。pack の display name ではなく payload 内参照。 |
| `src/app/stickers.js:48` | sticker `id` | 名前以外 | sticker reference id。 |
| `src/app/device-alerts.js:95` | `events.slice(0,64)` | 名前以外 | 文字列切り詰めではなく配列件数 cap。 |
| `src/app/lookalike-names.js:27` | lookalike 判定用 `values()` | 表示/判定のみ・揮発 | contact を読んで in-memory index/lookup/warning text を作るだけで、`values()` の結果を書き戻さない（`indexNames`/`lookup`/`warningText`: `41-90`）。 |
| `src/app/call.js:496` | 1:1 call overlay name | 表示経路のみ | overlay の `textContent`。`hideCallUI()` は overlay を remove するだけ（`src/app/call.js:569`）。永続 call history は別経路で既に `sliceNoSplit` 済み。 |
| `src/app/group-call.js:112` | group call overlay name | 表示経路のみ | overlay の `textContent`。`_hideOverlay()` は overlay を remove するだけ（`src/app/group-call.js:137`）。group call は call history に記録しない。 |

## 既に `sliceNoSplit` だった 64/255 名前系経路の再確認

これらは基点時点で既に第1波/PR #675/#676 等の修正済みだったため、今回は dataflow を再確認しただけで変更していない。

| 位置 | dataflow | 判定 |
|---|---|---|
| `index.html:4816`, `5093` | custom relay label。`5093` は `_settings.relays` に push 後 `saveSettings()` へ進む。`4816` は settings 由来値の read-side normalization。 | 保存データに関係（既修正） |
| `index.html:8406` | setup display name → `createIdentity()` → identity record | 保存経路（既修正） |
| `index.html:8718` | `addContact()` の `safeName` → contacts record（`8721`） | 保存経路（既修正） |
| `index.html:11586` | incoming `fromName` → message metadata (`senderName`) → messages store | 保存経路（既修正） |
| `index.html:11666` | self-sync `sfName` → `addContact()` → contacts | 保存経路（既修正） |
| `index.html:11838`, `11847` | group invite name/member names → group contact + roster（`11851`） | 保存経路（既修正） |
| `_worker.js:1763`, `1770` / mirror | relayed `fromName` / self-sync `sfName` → `msg` → `mb.appendQueue()`（`1820`） | relay mailbox 保存経路（既修正） |
| `src/app/group-create.js:216`, `263` | relay join response の group name/member names → contacts + roster | 保存経路（既修正） |
| `src/app/group-protection.js:24`, `31` | signed roster/invite transcript に入る names | signed transcript/verify 経路（既修正） |
| `src/app/history-sync.js:130`, `132`, `205` | transferred group/member names、self-sync `sfName` → history import/addContact | 履歴転送・保存経路（既修正） |
| `src/app/history-tools.js:63` | imported sender name → imported message record | 保存経路（既修正） |
| `src/app/lookalike-names.js:100` | nickname → contacts (`D.put`) | 保存経路（既修正） |
| `src/app/message-requests.js:4` | quarantined requester name → settings state、accept 後 contacts | 保存経路（既修正） |
| `src/app/offline-pairing.js:11` | pairing invite の name → signed invite envelope/accepted contact | 送信+保存経路（既修正） |
| `src/app/call-history.js:54` | call record name → `calls` IndexedDB store（`132`） | 保存経路（PR #675 済み） |
| `src/app/file-transfer.js:82`, `89` | timed manifest name / binary packet name → 送信 payload | 送信経路（PR #676 済み） |
| `src/app/backup.js:310`, `408` | restored contact names / recovery identity name → contacts/identity | backup restore 保存経路（既修正） |

## 実装差分

- `src/app/profile.js`: 既存セマンティクスと同一の local `sliceNoSplit` を追加し、profile name cap にだけ適用。
- `index.html`: self-sync 添付と 1:1 受信添付の派生 label 2 箇所で、既存 inline closure の `sliceNoSplit` を使う。
- `tests/name-slice-storage.test.js`: 新規回帰テスト。profile sanitize/parse の実挙動、inline file path の source guard、inline helper の境界挙動を pin。
- `_headers` / `tauri/src-tauri/tauri.conf.json`: index.html inline script の内容が変わったため、`node tools/csp-hash.mjs --write` による CSP hash の機械同期のみ。手動 policy 変更はなし。

## 修正後 probe

境界に astral character が来る入力で実施した probe の結果:

```json
{
  "profile": {
    "storedLength": 63,
    "wireLength": 63,
    "wellFormed": true,
    "endsHighSurrogate": false
  },
  "file255": {
    "storedLength": 254,
    "textStoredWellFormed": true,
    "endsHighSurrogate": false,
    "rawWouldEndHighSurrogate": true,
    "rawWouldBeWellFormed": false
  }
}
```

- profile は `'a'×63 + '😀tail'` を 64 units cap にかけ、high surrogate だけを残さず `'a'×63` になった。
- file label は `'f'×254 + '😀tail'` を 255 units capにかけ、high surrogate だけを残さず `'f'×254` になった。
- 対照の raw `slice(0,255)` は high surrogate で終わり、`isWellFormed() === false` だった。
- 完全な pair がちょうど cap に収まるケースは回帰テストで保持されることを確認した。

## 検証

実行済み:

- pristine 負の確認: `git archive HEAD` で作った pristine tree に新規テストだけをコピーして実行 → **3 failed / 2 passed**。失敗は期待どおり profile boundary 2 件と inline file-path source guard 1 件。
- 修正後対象テスト:
  `npx vitest run tests/name-slice-storage.test.js tests/name-slice-inventory.test.js tests/profile.test.js tests/file-transfer.test.js`
  → **4 files passed, 65/65 tests passed**。
- `./validate.sh` → **PASSED**。43/44 pass、0 fail、1 warning、score **168/171**。warning は既存の `index.html` 行数 15,980 行（12-16K 範囲警告）。
- `node tools/csp-hash.mjs --check` → inline script hash 9 件と `_headers` / `tauri.conf.json` の一致を確認。
- `git diff --check`、index.html inline script extraction + `node -c`、`_worker.js` syntax → OK。
- 参考: `tests/mirror-drift.test.js` 全体は crypto 負荷で 4 件が default 5s timeout になったが、同 4 件だけを `--testTimeout=20000` で再実行すると 4/4 pass だった。今回は crypto mirror を変更しておらず、この lane の合格条件には含めていない。

未実施/未検証:

- full `npm test` は lane 指示どおり環境要因の crypto timeout で揺れるため実行していない。対象テストと validate.sh を正とした。
- browser E2E / deploy は実施していない。

## 選ばなかった案と理由

1. **表示経路も全部直す** — lane で禁止。保存されず実害は一時表示の化けだけなので、diff を小さく保つため触らない。
2. **新しい shared runtime module に抽出する** — 現状 export された共通 helper は無く、worker/inline/deployed ESM を跨ぐ共有化は import surface と mirror-drift リスクを増やす。既存の local-copy 作法を踏襲した。
3. **`Array.from(s).slice(0,n).join('')`** — cap 単位を UTF-16 code unit から code point に変え、64/255 units の既存 storage/wire bound を超える値を許し得る。semantic を変えないため不採用。
4. **`toWellFormed()`** — 元の astral character は復元できず、U+FFFD を新しいデータとして保存する。 dangling half を落とす既存 `sliceNoSplit` の方が明確。
5. **既存の壊れた保存値を migration で修復する** — lone high surrogate から元文字は復元できず、signed/exported data の silent rewrite になる。今回は ingress 是正のみ。
6. **64/255 以外の name-like cap も同時に直す** — 今回の lane 範囲外。次ループの種として分離した。

## 暗黙の不変条件

- cap の単位は従来どおり UTF-16 code unit。境界で dangling high surrogate だけを落とし、cap に完全に収まる surrogate pair は保持する。
- wire format、payload schema、crypto、Worker endpoint、capability negotiation は不変。
- 表示専用箇所の見た目/タイミングは不変。
- `fileData` 本体の JSON shape は不変。変わるのは派生して保存される file label だけ。
- 既に保存されている過去の malformed 値は migration しない。
- `_worker.js` / `server/breeze-worker.js` は今回無変更で byte-identical のまま。

## 自己レビュー

- literal 検索だけでは `src/app/profile.js` の `PROFILE_NAME_MAX` が漏れるため、constant width も確認した。今回の保存経路の本丸はここだった。
- `index.html` の file name はコメント上 "displayed" とあるが、実際には `text`/`fileText` が messages store に入り、さらに self-sync 側では contacts の `lastMsg` にも派生する。観察メモの「表示経路」は実コードで否定できた。
- inline file path は closure 全体を実行する harness ではないため、回帰テストは source guard + inline helper behavior の二層になっている。profile は実挙動テスト。
- 今回は crypto mirror に触れていないので src/inline の同期編集は不要。CSP hash だけ同期した。
- `sliceNoSplit` copy が増えた点は既存アーキテクチャ上のトレードオフ。長期的には copy parity test か安全な共有化を別 lane で検討すべき。

## ループへの還元（分類・再発点検・次の種）

再発点検の seed:

- 次の inventory は `slice\(0\s*,\s*\d+\)` に広げ、name-like dataflow で絞る。literal 64/255 だけでは同型を拾えない。
- name-like だが今回の厳密対象外として残る候補:
  - `_worker.js` / `server/breeze-worker.js`: `groupName.slice(0,50)`、group creator/member name の `.slice(0,30)`、group rename `.slice(0,50)`。一部は先に `sanitizeString()` を通るが、二段目の raw slice が境界を作り得るか個別確認が要る。
  - `src/app/group-file.js`: file display name `.slice(0,128)`。
  - `src/app/stickers.js`: sticker pack display name `.slice(0,48)`。
  - `src/app/profile.js`: profile emoji `.slice(0, PROFILE_EMOJI_MAX)`。名前ではないが同じ境界クラス。
  - `index.html`: `group.lastMsg = label.slice(0,30)` は name 専用ではないが保存される preview label。
- `sliceNoSplit` は exported shared helper ではなく複数 copy。少なくとも behavior parity を保つ test matrix があると次回以降安全。
- 「displayed/cap」と書かれたコメントだけで表示経路と判断せず、`dbPut` / settings / payload / export へ到達するかを必ず辿る。今回の file label が典型だった。
