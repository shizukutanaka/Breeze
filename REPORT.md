# REPORT — breeze-key-freshness

## 結論

**テスト固定のみ。実装・プロトコルは変更しなかった。**

片方向送信が続く 1:1 会話でも、Breeze は送信ごとに対称チェーンを進め、各メッセージに別のメッセージ鍵を使う。したがって「同じメッセージ鍵系列を更新なしに使い続ける」欠陥は実測では確認できなかった。

一方で、DH ratchet / root key / ratchet keypair は受信した相手の ratchet public key が変わった時だけ進む。自分だけが送り続ける間は新しい DH 秘密が混入しないため、**post-compromise security（侵害後の自己回復）は相手の返信待ちになる**。これは実装上の見落としではなく、現在の Double Ratchet 設計と SPEC に明示された性質である。送信側だけの一方的な rekey は、受信チェーンとカウンタを同時に進められず、在途・順序逆転メッセージを壊すため、既存作法の範囲内の最小修正としては採用できない。

## 実測した鍵更新経路

対象コード:

- reference: `src/crypto/ratchet.js`
  - `kdfChain`: `msgKey = HKDF(chainKey, 0^32, 'msg')`、`nextChain = HKDF(chainKey, 0^32, 'chain')`
  - `ratchetEncrypt`: 送信ごとに `sendChainKey` を `nextChain` へ置き換え、`sendCounter` を進める
  - `ratchetDecrypt`: 受信 payload の `rk` が `peerRatchetPub` と違う時だけ `dhRatchetStep`
  - `dhRatchetStep`: 新しい DH 出力を root key に混入し、送受信チェーンと ratchet keypair を更新、両カウンタを 0 に戻す
- deployed inline mirror: `index.html`
  - 同じ KDF を inline `kdfChain` が行い、`_encryptForRaw` が送信ごとに `sess.sendChainKey = nextChain` / `sess.sendCounter++`
  - `_decryptFromRaw` が受信 `rk` 変化時だけ inline `dhRatchetStep` を呼ぶ
  - 旧来の閾値 rekey 撤去箇所には、一方的 sender-side step が安全な drop-in でない理由がコメントで明示されている
- SPEC 上の状態: `Session Rekey` は未実装と明記され、forward secrecy は per-message KDF chain と peer-driven DH step による。

実測シナリオ:

1. X3DH で Alice/Bob の session を作る。
2. Alice だけが 25 通送り、Bob は受信するが返信しない。
3. wire counter、ratchet public key、message-key commitment、root key、ratchet keypair、chain key、counter を観測する。
4. 最後に Bob が 1 通返信し、Alice 側の状態変化を観測する。

結果:

- wire counter は `1..25` に進んだ。
- 25 通の wire 上の `rk` は全て同じ（distinct count = 1）。
- 25 通の message-key commitment `cm` は全て別（distinct count = 25）。
- Alice の `sendChainKey` は送信ごとに変化した（distinct count = 25）。
- Alice の `rootKey` と `ratchetPub` は 25 通の間変化しなかった。
- Bob 側は最初の受信で DH ratchet を一度行い、その後の同一方向メッセージでは root key / ratchet keypair が変化しなかった。
- Bob が返信し Alice がそれを復号すると、Alice の `rootKey` と `ratchetPub` が変わり、`sendCounter` / `recvCounter` が新しい ratchet turn の値にリセットされた。

解釈:

- **forward secrecy（過去メッセージ）**: 片方向でも送信ごとにチェーンが一方向に進むので、少なくとも実装面では各メッセージ鍵は使い回されない。production inline path は使用後の `msgKey` を zeroing している。
- **post-compromise security（未来メッセージの回復）**: 片方向の間は新しい DH 秘密が入らない。現在の session state が漏れたままなら、その後の同一方向メッセージもチェーンから追える。回復には相手からの新しい ratchet public key を含む返信が必要である。
- root key が変わらないこと自体が直接「メッセージ鍵が固定」という意味ではない。実際のメッセージ鍵は send chain から毎回導かれる。root/ratchet key の停滞は「新しい DH 秘密による自己回復が無い」ことの証拠である。

## 変更内容

production code、`src/crypto/*`、Worker、wire format、UI 文案は変更していない。mirror 同期や CSP hash 更新は不要。

追加したのは回帰テストのみ:

1. `tests/x3dh.test.js`
   - full X3DH bootstrap 後の reference ratchet で 25 通の片方向送信を固定。
   - counter 進行、`rk` 不変、message-key commitment 全件 distinct、send chain 全件 distinct、root/ratchet key 不変、返信後の DH ratchet 更新を assert する。
2. `tests/mirror-drift.test.js`
   - inline `encryptFor` / `decryptFrom` harness で 12 通の片方向送信を固定。
   - test helper が in-memory IDB session を観測できるように `_idb` を返すようにしただけで、production inline code は変更していない。

## 検証結果

実際に実行した結果:

- `./validate.sh`: **PASSED**（44 checks、43 pass、0 fail、1 warning、score 168/171）
- targeted baseline（変更前）: `tests/ratchet.test.js` + `tests/x3dh.test.js` = **67/67 passed**
- targeted after change:
  - `tests/x3dh.test.js` = **26/26 passed**
  - `tests/mirror-drift.test.js` = **95/95 passed**
- full suite:
  - 1回目: 247 files中246 pass / 4097 tests中4096 pass。唯一の失敗は `tests/e2e-server.test.js` の release packaging で、`/tmp` tmpfs の空き不足による `unzip` write error（環境起因）。
  - 2回目: `TMPDIR=$PWD/.tmp-test` を指定して再実行し、**247/247 test files passed、4097/4097 tests passed**。

## 未検証事項

- browser / Playwright E2E、実機、実 relay を通した手動確認はしていない。
- group 会話は別系統（Sender Key hash ratchet + epoch rotation）であり、本レーンの「相手が送らない会話」は単数の相手を持つ 1:1 と解釈した。group のPCS/ redistribution 運用は今回の結論対象外。
- 暗号学的な新規証明は行っていない。実装状態の観測と回帰固定であり、Double Ratchet 自体の安全性証明の再検証ではない。
- Signal SPQR の公式 blog は確認したが、SPQR formal specification 全文の監査はしていない。

## ループへの還元（種の前提は正しかったか）

種の前提は**方向として正しかったが、Breeze へそのまま適用できる形ではなかった**。

Signal 公式 blog（2025-10-02, “Signal Protocol and Post-Quantum Ratchets”）では、SPQR が大きな ML-KEM 材料をメッセージに乗る chunk として送り、各方向の送信容量を使って state machine を進めることが説明されている。送信比が偏る場合や相手が送らない場合に、次の鍵材料のやり取りが遅れるという見立ては一次情報と整合する。ただし公式 blog は同時に「早ければ常に良い」わけではなく、複数 epoch を並行生成し過ぎると単一侵害で露出する秘密が増えるとも説明している。したがって「送信頻度が高いほど常に回復が速い」という単純化は正確ではない。

Breeze 側では、PQXDH は session establishment に適用済みだが、SECURITY.md が明示するとおり ongoing session を fresh ML-KEM material で re-key する post-quantum ratchet は未 deploy である。したがって SPQR 固有の chunk/epoch 回復は現在の Breeze には存在しない。存在するのは classical Double Ratchet の turn-taking による回復であり、今回実測で「メッセージ鍵は片方向でも進むが、DH/root の自己回復は返信待ち」と固定した。

## 選ばなかった案と理由

1. **送信側だけの時間/件数 rekey を復活させる案**
   - 選ばなかった。現在の `dhRatchetStep` は送受信両チェーンと両カウンタを更新するため、相手が同じ step を踏まない限り在途メッセージと順序逆転処理を壊す。wire/protocol 変更なしには安全に実装できず、レーン範囲外。
2. **旧 forced rekey を修正する案**
   - 選ばなかった。過去実装は wrong arguments で常に throw しつつ false audit を書く dead code だったことが SPEC と inline comment に記録済み。これを「修正」するとプロトコル変更になり、レーン禁止事項に触れる。
3. **何も固定せず結論だけ書く案**
   - 選ばなかった。片方向時の対称チェーン前進と DH/root 停滞は security-critical な境界条件で、将来の最適化や mirror drift で意図せず変わり得る。reference と inline の両方で回帰固定する価値がある。
4. **SPEC/SECURITY/README の表現変更**
   - 選ばなかった。レーンの約束変更禁止に触れる。現行 SPEC は session rekey 未実装と peer-driven DH step、SECURITY は ongoing session が classical Double Ratchet only であることを既に明記している。
