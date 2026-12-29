# 状態: 完了（Accepted）
済んだこと: peerRelayEnabled / peerRelayPersist を `_opSettingsSig` に追加し、settings-op 受信タブで値変化時だけ `_meshRelay?.policyChanged?.()` を呼ぶよう修正した。crosstab harness に回帰テスト2件を追加し、修正前は新規2件だけが落ちる負の確認を記録した。validate.sh PASSED（44 checks, 43 pass / 0 fail / 1 warning, 168/171）、全件 npm test は 264 files / 4636 tests 全合格。実装コミット `42e2b7ec` を push 済み。REPORT.md を作成した。
いまやっていること: 最終記録の commit/push
次にやること: なし
詰まっている点: なし
