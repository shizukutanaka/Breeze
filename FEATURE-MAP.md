# Breeze 機能地図（FEATURE-MAP）

この文書は、曖昧なバグ報告を受けたエージェントが自力で該当機能へ辿り、再現できるようにするための地図である。
記載はすべて現行コード（`index.html` / `_worker.js` / `src/app/` / `src/crypto/`）の実測に基づく。コードに存在しない機能は載せていない。

**現行の約束（地図の前提）**
- サーバー必須。初回起動時はサーバーゲート（`#msg-server-gate` / `#msg-server-gate-panel`）が出て、入口はローカルルーム（`.server-gate-local`、主ボタン）か「自分のサーバーを追加」（`.server-gate-add`、副ボタン）だけ。クリップボードに接続文字列がある時だけ `.server-gate-clipboard` も出る。公式サーバーは存在しない。
- BYOK（鍵は端末内生成、サーバーは暗号化済みの中継しかしない）。
- 招待は身元（公開鍵）・連絡先の交換だけ。
- メッシュ中継（近傍の端末がオフラインの連絡先宛の暗号化封筒を預かる store-and-forward）は実装済み（§2.15）。預かりは同意制（設定で OFF 可）で、配送保証はメールボックス＋送信側 outbox に残る（中継は保証を移さない）。

**見方**
- 「到達方法」は「どのタブを開き、何を押すか」の粒度。
- 「識別子」は要素 id（#記号＋id 名）、`data-action`/`data-setting`、主要な関数名、ファイルパス。
- スラッシュコマンドは全てメッセージ入力欄（`#msg-input`）に打って Enter。コマンド実装は `index.html` のコマンドディスパッチ、 discovery UI は `src/app/slash-picker.js`（`SLASH_COMMANDS`）。

---

## 1. 画面とタブの一覧

### 1.1 画面（ビュー）

| 画面 | 到達方法 | 識別子 |
|---|---|---|
| セットアップ画面（初回） | アカウント未作成で起動 | `#msg-setup`、名前入力 `#msg-name-random`（生成名を prefill）、開始 `#b-msg-setup-random`（唯一の主ボタン）、復元トグル `#b-msg-setup-restore-toggle`（展開で `#setup-restore-more`: フレーズ作成 `#b-msg-setup` / 復元 `#b-msg-setup-restore` / フレーズ `#b-msg-setup-phrase` / シンプル復元 `#b-msg-setup-simple-restore`）。作成直後、エイリアス（@名前）取得カードが任意で出る（入力欄＋「@名前を取得」／閉じる）。後から `/alias` とプロフィール画面の Breeze ID 行でも設定可 |
| サーバーゲート（全画面オーバーレイ） | サーバー未設定のままメイン画面へ入った時 | `#msg-server-gate`、ボタン `.server-gate-local`（主） / `.server-gate-add` / `.server-gate-clipboard`（条件付き） / `.server-gate-join` |
| メイン画面 | セットアップ完了後 | `#msg-main`。サイドバー `#msg-sidebar` + チャット領域 `.chat-area` |
| 会話画面 | サイドバーの連絡先をクリック（`openConversation`） | ヘッダ `#msg-conv-header`、メッセージ一覧 `#msg-messages`、入力バー `#msg-input-bar` |
| 設定画面（専用スクリーン） | 設定タブ／サイドバー歯車 `#b-msg-settings`／`/settings` コマンド | `#settings-view`（開くのは `openSettingsView()`、戻る `#b-settings-back`、本体 `#settings-body`、マークアップ生成は `src/app/settings-panel.js` `settingsPanelHtml`） |
| プロフィールパネル | 自分タブ／サイドバー上部の自分の名前 `#msg-my-name`／`/profile` | `src/app/profile.js` `createProfileUI`（`showPanel`） |
| リーガル画面 | ランディングから | `#v-legal`（`#legal-terms` / `#legal-privacy`） |

### 1.2 下部タブバー（モバイルのリスト表示時。`#msg-tabbar`）

| タブ | id | 動作 | 備考 |
|---|---|---|---|
| チャット | `#tab-chats` | 会話リスト表示（`_showChatsTab`、`_listTab='chats'`） | 常時表示（非表示にできない）。バッジ `#tab-badge-chats` |
| 通話 | `#tab-calls` | 端末内の通話履歴リスト（`_showCallsTab`、`src/app/call-history.js`） | バッジ `#tab-badge-calls`。設定で非表示可（`tab-vis-calls`） |
| 連絡先 | `#tab-contacts` | 友達リスト（名前順。`_showContactsTab`、`_listTab='contacts'`） | 設定で非表示可（`tab-vis-contacts`） |
| プロフィール | `#tab-self` | プロフィールパネルを開く（`_showSelfTab`） | 設定で非表示可（`tab-vis-self`） |
| 設定 | `#tab-settings` | 設定画面を開く（`_showSettingsTab` → `/settings` コマンド経由） | 設定で非表示可（`tab-vis-settings`） |

タブの表示/非表示と並べ替えは設定画面「タブバー」セクション（`data-tab-order-list`、ドラッグまたは `data-action="tab-move"` ボタン）。タブ切替ロジックは `_setActiveTab` / `_applyTabOrder` / `_applyTabVisibility`（index.html）。

### 1.3 サイドバー（`#msg-sidebar`）の構成要素

| 要素 | 識別子 | 動作 |
|---|---|---|
| 自分の表示名 | `#msg-my-name` | クリックでプロフィール編集パネル |
| テーマ切替 | `#b-msg-theme` | ライト/ダーク切替 |
| 設定ボタン | `#b-msg-settings` | 設定画面を開く |
| 「Add friend」ボタン | `#b-msg-add` | 追加パネル `_showAddContactPanel()`（連絡先追加/招待/グループ作成の3択） |
| 自分の短縮 ID | `#msg-short-id` | クリックでコピー |
| リクエストボタン | `#b-msg-requests` | メッセージリクエスト受信箱（`src/app/message-requests.js`） |
| フォルダタブ | `#folder-tabs`（`data-folder`: all/unread/groups/labels） | リストのフィルタ。バッジ `#badge-all` `#badge-unread` `#badge-groups`、ラベルフィルタ `#label-filter` |
| 連絡先フィルタ | `#contact-filter` | リスト内検索（Ctrl+K でフォーカス） |
| 連絡先リスト | `#msg-contacts` | 描画は `src/app/contact-list.js` `createContactList` |
| 自分カード | `#msg-self-card` | プロフィール表示 |

### 1.4 会話画面の構成要素

| 要素 | 識別子 | 動作 |
|---|---|---|
| 戻る | `#b-msg-back` | リストへ戻る |
| 音声通話 | `#b-msg-call` | 1:1 は `startCall(contact,false)`、グループは `_gcall.start` |
| ビデオ通話 | `#b-msg-video` | `startCall(contact,true)` |
| 消えるメッセージタイマー | `#b-msg-timer` | 消滅時間の設定（`src/app/disappearing.js`） |
| 会話クリア | `#b-msg-clear` | 履歴削除（確認後） |
| 会話内検索 | `#b-msg-search` | 検索バー `#search-bar` を開く（`openSearchBar`） |
| 会話メニュー | `#b-msg-menu` | コンテキストメニュー：検索/セキュリティ/連絡先情報/ミュート/ピン/投票 |
| ピンバナー | `#pin-banner` | ピン留めメッセージ表示 |
| 入力欄 | `#msg-input` | テキスト入力・スラッシュコマンド |
| 送信 | `#b-msg-send` | |
| 絵文字 | `#b-msg-emoji` | 絵文字ピッカー（`src/app/emoji-picker.js`） |
| 「+」パネル開閉 | `#b-msg-more` | `#msg-more-panel` を開閉 |
| 添付 | `#msg-file`（+パネル内） | ファイル送信（`src/app/file-transfer.js`） |
| 音声メッセージ | `#b-msg-voice` | 録音（`src/app/voice-input.js`） |
| 音声入力（STT） | `#b-msg-stt` | 口述入力（Web Speech API） |
| 位置情報 | `#b-msg-loc` | 位置共有パネル（`src/app/location.js`） |
| 安否確認 | `#b-msg-safety`（サイドバー） | 全連絡先へ一斉送信（無事／助けが必要）。非常時段階で赤く強調（`src/app/safety-checkin.js`） |
| スタンプ | `#b-msg-sticker` | スタンプパネル（`src/app/stickers.js`） |
| 返信不要 | `#b-msg-nrn` | no-reply-needed フラグ |
| 検索バー | `#search-bar`（`#search-chat-input` `#search-chat-prev` `#search-chat-next` `#search-chat-close` `#search-match-count`） | 会話内検索（`src/app/chat-search.js`）。対象は描画分でなく会話の保存済み全件で、古い一致へはページを追加読み込みして移動する |
| オフラインバー | `#offline-bar` | 接続状態表示 |
| フォーカスバー | `#focus-bar` | フォーカスモード表示 |
| 送信待ちバッジ | `#outbox-text` | 未送信キュー表示 |
| スクロール FAB | `#scroll-fab` | 最下部へ |

### 1.5 メッセージの操作（バブル単位）

| 操作 | 到達方法 |
|---|---|
| メッセージメニュー | バブルを右クリック、または長押し（`showMsgMenu`）。項目: リアクション/返信/コピー/編集（自分のみ）/削除（自分のみ）/転送/ピン/ブックマーク/選択/報告（`frankId` がある受信のみ） |
| スワイプで返信 | バブルを右にスワイプ（60px 以上） |
| ダブルクリック | 他人のメッセージ: 返信。自分の: 👍 クイックリアクション |
| 返信数バッジ | バブルの `data-action="reply-scroll"`（返信数表示）をクリックで返信元へスクロール |
| 複数選択モード | メニュー「選択」→ バブルにチェック。FAB `#select-fab`（`#select-fwd` 転送 / `#select-del` 削除 / `#select-cancel`） |
| 画像ライトボックス | 画像クリック（`src/app/lightbox.js`） |

### 1.6 連絡先リスト行の操作（右クリック/長押し、`src/app/contact-list.js`）

1:1 連絡先のメニュー項目: リネーム / 連絡先情報（info） / 安全番号（safety） / ホームサーバー（home） / ピン / ミュート / VIP / アーカイブ / ブロック / ラベル / 既読にする / 削除。
グループのメニュー項目: リネーム / ピン / ミュート / VIP / アーカイブ / ラベル / 既読にする / 削除。

---

## 2. 機能領域ごとの表

### 2.1 メッセージング

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| テキスト送信 | 会話を開く → `#msg-input` に入力 → `#b-msg-send` または Enter | `sendMessage`（index.html） | E2EE（Double Ratchet、inline mirror of `src/crypto/ratchet.js`） |
| Markdown 書式 | 入力欄で `**太字**` `*斜体*` `~~取消~~` `` `code` `` ` ```block``` ` `\|\|spoiler\|\|` `@mention` | `/help` 出力に記載 | |
| 返信 | バブル右スワイプ／メニュー「返信」／ダブルクリック／`/reply` | `startReply`、`_setReply`、プレビュー描画 `_renderReplyPreview`、返信プレビューバーの `data-action="close-reply"` で取消 | 会話を切り替えると返信先は下書きテキストと一緒に会話ごとに保持され（`src/app/drafts.js` がアカウント・会話別に下書きと引用元IDだけを保存）、戻った時に復元される。復元時は対象メッセージを再取得し `_setReply` の検証（出所・削除済み・ブロック）を通し、失効していれば保持を捨てる。送信成功時とプレビューの×ボタンでは保持も消える |
| 編集 | メニュー「編集」（自分のメッセージ） | `startEdit`、wire type `edit` | |
| 削除 | メニュー「削除」 | `deleteMsg`、wire type `delete` | |
| リアクション | メニュー「リアクション」/自分のバブルをダブルクリック | `toggleReaction` `showReactPicker`、wire type `reaction`、`/reactions` | |
| 転送 | メニュー「転送」 | `forwardMsg`、選択 UI `#fwd-filter` `#fwd-list` `#fwd-send` | |
| ピン留め | メニュー「ピン」／`/pin`、一覧は `/pins` | `pinMsg`、バナー `#pin-banner` | |
| ブックマーク | メニュー「ブックマーク」／`/bookmarks` | `bookmarkMsg` | |
| 投票 | `/poll 質問 \| 選択肢…`／会話メニュー「投票」 | 個人: `poll` / `poll_vote`、グループ: Sender Key で暗号化した `gpoll`（全員の `group-poll-v1` 対応と作成者・回答者の署名が必要） | |
| 消えるメッセージ | ヘッダ `#b-msg-timer`／`/timer` | `src/app/disappearing.js`（`__breezeDisappearing`）、capability `expiry-v1` | |
| 予約送信 | `/schedule 5m メッセージ`（list/cancel あり） | コマンド `/schedule`、実行層 `src/app/scheduled-send.js`（`__breezeScheduledSend`） | |
| メッセージリクエスト | サイドバー `#b-msg-requests` | `src/app/message-requests.js`（`__breezeRequests`）、`REQUEST_LIMITS` | 未知の送信者の受信箱 |
| スマートリプライ/要約 | 入力バー上 `#smart-reply-bar`／`/summarize` | `src/app/smart-replies.js`（`__breezeSmartReplies`） | ローカル処理 |
| 既読・入力中表示 | 自動（設定で無効化可） | 設定 `hide-rr` / `hide-typing`、遅延 `rr-delay` | |
| no-reply-needed | +パネル `#b-msg-nrn` | aria `nrnAria` | |
| 報告（ abuse report ） | メニュー「報告」（受信かつ `frankId` あり） | `reportMsg`、`/api/abuse/report`、franking（`src/crypto/franking.js` inline mirror） | |
| 配信状態 | メッセージの `.msg-status`（✓ sent / deposited、✓✓ delivered / read） | direct ack は `src/app/direct-ack.js`（`__breezeDirectAck`） | |
| オフライン時の再送 | 自動（outbox）／`/retry`／失敗した自分のメッセージの状態アイコン `data-action="retry-msg"` をクリック | `#outbox-text`、`src/app/outbox.js`（`__breezeOutbox`） | |
| デッドドロップ | `/drop <secret>` | コマンド `/drop` | |
| ランデブー（P2P 手動接続） | `/rendezvous` | `src/app/rendezvous.js`（`__breezeRendezvous`） | |
| オフライン pairing | `/offlinepair` | `src/app/offline-pairing.js`（`__breezeOfflinePairing`） | |

### 2.2 連絡先

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 連絡先追加 | サイドバー「Add friend」`#b-msg-add` → 「連絡先を追加」| `_showAddContactPanel` → `resolveAndAdd` → `addContact` | 公開鍵/招待 URL/`@alias`/`@alias@relay` を受理。QR スキャン可（`_deviceScanButton`）。`@alias` 解決は KT 監査 `_auditKeyTransparency` |
| 招待 | 追加パネル「友達を招待」/設定「共有」→ invite-friend／`/invite` `/share` `/qr` | `shareInvite` `generateInviteMessage`、`src/app/share.js`（`__breezeShare`） | QR は `src/app/qr.js`（`__breezeQR`） |
| 連絡先情報 | 行メニュー「連絡先情報」/会話メニュー | `showContactInfo` | ニックネーム編集、lookalike 警告など |
| ニックネーム | 連絡先情報パネル | `setContactNickname` | ローカルのみ |
| 安全番号の確認 | 行メニュー「安全番号」/会話メニュー「セキュリティ」/`/verify` `/security` | `src/app/contact-verify.js`（`__breezeContactVerify`）、`src/app/safety-number.js`（cap `safety-number-v2`） | |
| ラベル | 行メニュー「ラベル」/`/label` | `LABEL_COLORS`、フォルダタブ labels `#label-filter` | |
| ピン/ミュート/VIP/アーカイブ/ブロック | 行メニュー各項目、`/pin` `/mute` `/archive` `/unblock` | contact-list.js | |
| 名前の混乱警告 | 自動（表示名の confusable 検出） | `src/app/lookalike-names.js`（`__breezeNames`） | |
| 並べ替え/検索 | `#contact-filter`、`/sort` | contact-list.js の filter/sort | |
| 連絡先カード（外部連携） | `/card` `/card export` `/card import` `/card export-contact` | `src/app/contact-card.js`（`__breezeContactCard`） | Breeze × Kaname 連携カード v1 |
| 連絡先の紹介 | 1:1 会話ヘッダーメニュー「連絡先を紹介」→ 紹介先ピッカー | `src/app/contact-card.js`（`showIntroducePicker`／`sendIntroduction`、`isContactCard` 封筒） | 相手が `contact-card-v1` を広告する時のみ送信。受信カードはタップで `/card import` と同じ検証（安全番号再計算）を経て追加 |
| 連絡先エクスポート/インポート | `/contacts export` `/contacts import` | `src/app/import-parsers.js`（`__breezeImportParsers`） | |

### 2.3 グループ

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| グループ作成 | `#b-msg-add` → 「グループ」／`/newgroup` | `_showAddContactPanel`（`group:` 入力）→ `src/app/group-create.js`（`__breezeGroupCreate`） | |
| メンバー管理 | `/members` `/add` `/admin` | コマンド実装は index.html | |
| グループ名変更 | `/rename` | | |
| グループメッセージ | 通常の会話と同じ | sender-key 方式（`src/crypto/group.js`、inline mirror `GROUP_RATCHET_V5`） | |
| グループ署名（author sig） | 自動 | `src/app/group-author.js`（`__breezeGroupAuthor`、cap `group-author-sig-v1`）、`src/app/group-protection.js`（`__breezeGroupProtection`） | |
| グループ通話 | グループ会話で `#b-msg-call` | `src/app/group-call.js`（`__breezeGCall`） | フルメッシュ小規模 |
| グループファイル | 通常の添付と同じ | `src/app/group-file.js`（`__breezeGroupFile`） | |
| リンク端末への配信 | 自動 | `src/app/group-live.js`（`__breezeGroupLive`） | |
| グループの人数上限 | （作成・参加時に自動判定） | クライアント `CONFIG.GROUP_MAX`、Worker の `GROUP_FULL` | クライアント側の技術上限は 1,000 人（`CONFIG.GROUP_MAX: 1000`）だが、通常の置き場所（Cloudflare Worker）は作成時（`Max 100 members`）・参加時（`Group is full`）とも 100 人で締め切るため、**実効上限は 100 人**。README 等の看板は判断材料4の mi の決定（2026-12-13、選択肢2）で実効上限の100人に是正済み |

### 2.4 通話

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 音声通話 | 会話ヘッダ `#b-msg-call` | `src/app/call.js` `createCallManager`（`__breezeCall`） | WebRTC、signaling は `/api/signal` |
| ビデオ通話 | 会話ヘッダ `#b-msg-video` | 同上（`startCall(contact, true)`） | |
| グループ通話 | グループ会話で `#b-msg-call` | `src/app/group-call.js` | |
| 通話履歴 | 通話タブ `#tab-calls` | `src/app/call-history.js`（`__breezeCallHistory`） | 端末内のみ、設定 `call-history-log` で無効化可 |
| TURN 資格 | 自動 | `src/app/turn.js`（`__breezeTurn`）、`/api/turn` | |
| 通話品質統計 | `/security` の direct-rate 表示 | `src/app/p2p-stats.js` | |

### 2.5 ファイル・メディア

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| ファイル添付 | +パネル `#msg-file`、またはドラッグ&ドロップ（`#drop-overlay`） | `src/app/file-transfer.js`（`__breezeFiles`） | |
| 音声メッセージ | +パネル `#b-msg-voice` | `src/app/voice-input.js`（`__breezeVoiceInput`） | MediaRecorder + 波形 |
| 画像表示 | 画像クリックでライトボックス | `src/app/lightbox.js`（`__breezeLightbox`） | lazy load observer あり |
| スタンプ | +パネル `#b-msg-sticker`／`/stickers` | `src/app/stickers.js`（`__breezeStickers` / `__breezeStickersUI`） | 内蔵パック + カスタムパック |
| 位置情報 | +パネル `#b-msg-loc`／`/location` | `src/app/location.js`（`__breezeLocation` / `__breezeLocationUI`） | ワンショット/ライブ共有、E2EE |
| 安否確認 | サイドバー `#b-msg-safety` | `src/app/safety-checkin.js`（`__breezeSafety`） | 全連絡先へ扇形配信（relaySend＋_fanOut 再利用）、バナー表示＋連絡先マーカー（24h）、位置情報なし、クールダウン付き。受信側は安否カードの `data-action="safety-ack"`（`data-msgid` 付き）で定型の応答を1タップ送信 |
| 絵文字 | `#b-msg-emoji`（Ctrl+E） | `src/app/emoji-picker.js`（`__breezeEmojiPicker`） | |
| ファイル一覧 | `/files` | コマンド | |
| 画像圧縮 | `/compress` | コマンド | |
| URL ドロップ共有 | リンクをドロップ | `#drop-overlay`、要素 `#drop-url-copy` | |

### 2.6 検索

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 会話内検索 | `#b-msg-search`／Ctrl+F（会話を開いた状態） | `#search-bar`、`src/app/chat-search.js`（`__breezeChatSearch`） | 検索範囲は端末内の保存済み全件（`_findConvMatches`／`dbGetByIndex`）。未描画の一致は `_ensureMsgRendered`（`_convPager.ensure`）で読み込んでから移動 |
| 全会話検索 | `/searchall <語>`（Ctrl+Shift+F） | コマンド | |
| メッセージ検索 | `/search <語>`（Ctrl+K でも入力欄へ） | コマンド | |
| 連絡先フィルタ | `#contact-filter`（Ctrl+K、入力欄外） | contact-list.js | |

### 2.7 設定

設定画面の開き方: 設定タブ／`#b-msg-settings`／`/settings`。項目の全一覧は §4。

| 機能 | 識別子 | 備考 |
|---|---|---|
| 設定画面コントローラ | `src/app/settings-view.js` `createSettingsView`（`__breezeSettingsView`） | |
| 設定マークアップ | `src/app/settings-panel.js` `settingsPanelHtml`（`__breezeSettingsPanel`） | |
| 設定ヘルプ装飾 | `src/app/settings-help.js`（`__breezeSettingsHelp`） | |
| テーマ | `#b-msg-theme`／`/theme` | CSS custom properties |
| 壁紙 | `/wallpaper` | |
| 言語 | 自動検出 + i18n | `_I` / `t()`（index.html） | EN+JA |
| 通知プライバシー | 設定 `notification-privacy` | `src/app/notification-privacy.js`（`__breezeNotificationPrivacy`） | generic/name/preview |
| サウンド/ハプティクス | 設定 `notif-sound` `send-sound`／`/sound` | `src/app/sound.js`（`__breezeSound`） | |
| フォーカスモード | 設定 `focus`/`focus-strict`／`/focus [min] [all]` | `#focus-bar` | |

### 2.8 バックアップ・復旧

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| バックアップ | 設定「バックアップと復元」→「バックアップ作成」／「ファイルに保存」 | `data-action="backup"` / `"backup-file"`、`src/app/backup.js`（`__breezeBackup`） | 中継への保存／暗号化ファイルの保存。チャット不要 |
| バックアップ（コマンドパネル） | `/backup` の出力パネル内のボタン | `data-action="backup-file"`（ファイルへ書き出し）/ `data-action="backup-simple"`（簡易バックアップ、条件付き表示）/ `data-action="recovery-kit"`（リカバリーキット作成） | パネルはコマンド出力として描画される |
| キーラップの促し | nudge カード（会話内の通知カード） | `data-action="keywrap-open"`（`/keywrap` を実行）。nudge カード全般の却下は `data-action="dismiss-card"` | |
| 復元 | 設定 → restore / restore-file、初回セットアップの復元ボタン群 | `data-action="restore"` / `"restore-file"` | |
| 自動バックアップ | 設定 `auto-backup`（デフォルト ON）＋ `autobackup-arm` | settings-panel.js | パスフレーズが arm されている時のみ |
| 端末移行 | 設定 → migrate-device／`/migrate` | | |
| リカバリーフレーズ | セットアップ `#b-msg-setup-phrase` | `src/crypto/seed.js`（`__breezeSeed`） | BIP39、`src/crypto/wordlist.js` |
| 復旧の封筒（核） | 設定「復旧の封筒」から画面経由 | `src/crypto/recovery-share.js` | seed entropy の k-of-n Shamir 断片。画面・ワイヤ変更なし（接続部品の import 経由で実行） |
| 復旧の封筒の断片テキスト | 設定「復旧の封筒」から画面経由 | `src/crypto/recovery-share-text.js` | 72バイト断片 ⇔ Crockford Base32（mod 37 検証文字、8文字組）。転記チェックと復旧コミットメントは区別される |
| 復旧の封筒 | 設定「復旧の封筒」→「封筒を発行」／「断片から復元」 | `data-action="recovery-envelope-issue"` / `"recovery-envelope-restore"`、`src/app/recovery-envelope-ui.js` → `src/app/recovery-envelope.js` | 提示されたフレーズ+パスフレーズが現在の identity 公開鍵を再導出することを確認してから k-of-n 断片テキストを発行し、断片テキストからフレーズを復元する。発行は phrase 方式の identity のみ。保存・送信・自動コピーなし。index.html からは dynamic import |
| キーラップ/ボルト | `/keywrap` `/vault` | `src/app/vault.js`（`__breezeVault`）、`vault-history.js`、`vault-browser.js` | アプリロック。アイドルロック設定 `vault-idle-lock`（`src/app/idle-lock.js`） |
| 履歴移転（端末間） | `/history` | `src/app/history-sync.js`（`__breezeHistory`） | 暗号化チャンク |
| 履歴エクスポート/インポート | `/export [json\|csv\|html\|all]` `/import` | `src/app/history-tools.js`（`__breezeHistoryTools`）、`src/app/import-parsers.js` | LINE/WhatsApp 等のパーサ |
| 会話ファイル（Breeze × Kaname） | 会話メニュー、`/export eml`、`/import`、設定の移行パネル | `transcript-ui.js` → `transcript-exchange.js` → `transcript-eml.js`（`__breezeHistoryTools` 経由） | 端末上で .eml を書き出し・閲覧 |
| GDPR エクスポート | `/gdpr` | history-tools.js 内 | |

### 2.9 サーバー追加・管理

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| サーバー（リレー）追加 | サーバーゲート `.server-gate-add`／設定「サーバー」→ add-relay | `data-action="add-relay"`、接続文字列ダイアログ `src/app/setup-flow.js`（貼り付け／QR→自動テスト→成功時のみ追加可。fingerprint は情報表示のみでピンは従来どおり attestation 由来） | 公式サーバーなし。自分で立てるか既知のリレーを追加 |
| リレー削除 | 設定「サーバー」各行の remove-relay | `data-action="remove-relay"` | origin リレーは削除不可 |
| リレー状態/ fingerprint | 設定「サーバー」各行に自動表示 | `data-relay-status` / `data-relay-fp` | |
| マルチリレー fanout | 設定 `fanout`（1〜3） | `data-setting="fanout"` | |
| リレーオンリー | 設定 `relay-only` | `data-setting="relay-only"` | |
| ローカルルーム（その場サーバー） | サーバーゲート `.server-gate-local`／`/room [name]` | `src/app/local-room.js`（`__breezeLocalRoom`） | この端末自体が近隣用サーバーになる |
| Cloudflare 連携（自分のサーバー構築） | 設定「Cloudflare」セクション：トークン入力 → quickstart/save/verify/setup/disconnect | `data-cloudflare-section`、`data-action="cloudflare-quickstart"` 等、`src/app/cloudflare.js`（`__breezeCloudflare`） | トークンは端末ローカルのみ |
| サーバーヒントバナー | 自動（`#msg-server-banner`） | `src/app/server-hints.js`（`__breezeServerHints`） | |

### 2.10 セキュリティ・端末管理

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| セキュリティパネル | `/security`／会話メニュー「セキュリティ」 | `src/app/info-panels.js`（`__breezeInfoPanels`） | direct-rate 等 |
| 端末一覧/リンク | `/devices` `/link [pub]` `/linkto <pub>` `/unlink <n>` | `src/app/device-link.js`（`__breezeDeviceLink`）、`src/app/device-keys.js` | |
| 端末アラート/失効 | `/security` 内の表示・操作 | `src/app/device-alerts.js`（`__breezeDeviceAlerts`）、`src/app/device-revocation.js`（`__breezeDeviceRevocation`） | |
| セッション確認 | `/sessions` | コマンド | |
| 監査 | `/audit` | KT 監査 `_auditKeyTransparency`（`src/crypto/ktlog.js` inline mirror） | |
| マルチアカウント | アカウントタブバー（自動表示） | `src/app/account-tabs.js`（`__breezeAccountTabs`） | Ctrl+1..9 で切替（Electron）、Ctrl+N で追加 |
| アプリロック | 設定 `auto-lock`、`/lock` | vault 連携 | |
| リモートワイプ/保持ポリシー | `/wipe` `/retention` | `src/app/data-lifecycle.js`（`__breezeDataLifecycle`） | |
| パニック（全消去） | `/panic`／Ctrl+Shift+Backspace／3 本指タッチ／画面の素早い 5 連タップ | `executePanic` | |

### 2.11 非常時・省電力

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 電力モード | 設定「サーバー」→ power-mode | `data-setting="power-mode"`（auto/normal/saver/emergency）、`_effectivePowerMode` | auto はバッテリ残量で自動（50%超 normal、20–50% saver、20%以下 emergency、充電中は1段階戻る）。送信は遅延せず受信ポーリングのみ間引く |
| パニック | Ctrl+Shift+Backspace／`/panic`／3 本指タッチ／5 連タップ | `executePanic` | |
| オフライン表示 | 自動 | `#offline-bar` | |
| 配信停滞ヒント | 自動バナー | `server-hints.js` の `deliveryStuck` | |
| 通知の自己診断 | 自動バナー（入力欄の上、delivery-hint と同じ作りの動的要素） | `server-hints.js` の `pushUnavailable`／`updatePushHint` | 通知許可済みなのに全リレーで push 未設定（`/api/health` の `features.push` が false）のときだけ表示。未取得（null）は「無効」と断定しない。部屋参加のみの構成では参加直後に一度だけトーストで知らせる |
| 聞き当番（段3c: 窓境界の送信と当番聴取まで） | 設定「聞き当番」でグループを有効化。実行は自動 | `src/app/duty-presence.js`（`__breezeDuty`: beat 用広告の組立、署名入力、照会応答/メールボックス広告の保持、名簿入力の公開）、`src/app/duty-wire.js`（広告 `{r,w,t}` の符号化/復号/鮮度/名簿組立）、`src/app/duty-mailbox.js`（E2EE メールボックス制御ペイロード用の純粋 codec）、`src/app/duty-mailbox-wire.js`（`__breezeDutyMailboxWire`: 広告1件の direct-ratchet 送信 primitive と制御レーン受信取り込み）、`src/app/duty-policy.js`（純粋な送信要否決定）、`src/app/duty-session.js`（方針出力から送信 primitive を呼ぶ薄い層）、`src/app/duty-runtime.js`（`__breezeDutyRuntime`: 窓境界タイマー、正規化済み設定 id と実在グループの結合、残り窓時間の送信 timeout、memory-only lastSent、当番聴取フック）、`src/app/duty-roster.js`（決定核）、`src/app/duty-schedule.js`（純粋な窓計画核。v1 実行層では未使用）、`src/app/duty-settings.js`（設定パネル節。`_settings.dutyGroups` の端末ローカル保持、グループごとの有効化トグル、現在当番の読み取り専用表示） | 残量そのものではなく順位だけを扱う。送信は emergency モードかつ有効グループ参加者だけ。成功した相手だけ memory-only lastSent に記録し、失敗/timeout は次窓で再試行。当番中だけ注入フック経由で受信巡回を速める。電源モード設定変更時の再評価も同じ直列化に合流する。OS のバックグラウンド起床には触れない |

### 2.12 課金ゲートウェイ（オペレータ課金）

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 課金リレーの利用 | 有料リレーを追加するとパス入力フロー | `_billingPassFlow`（index.html）、i18n `billingPaidDesc`/`billingOpenCheckout`/`billingPassPrompt` | 支払いはリレーの運営者に直接。Breeze 作者には行かない |
| パス保存 | 自動（設定オブジェクト内） | `_settings.billingPasses`、`_billingPassFor`、bridge `__breezeBillingPass` | |
| 課金ブロック通知 | 自動トースト | `_noteBillingBlock`（`BILLING_` エラーコード）、`billingPassNeeded` | |
| Worker 側 | （サーバー運営者向け） | `_worker.js`: `/api/billing/webhook` `/api/billing/claim` `/api/billing/check` `/api/billing/revoke`、env `BILLING_ENABLED` `BILLING_WEBHOOK_SECRET` `BILLING_CHECKOUT_URL` `BILLING_PASS_DAYS` | クライアント UI からは直接操作しない |

### 2.13 外部連携

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 連絡先カード（Breeze × Kaname） | `/card` `/card export` `/card import` `/card export-contact` | `src/app/contact-card.js`（`__breezeContactCard`） | MI CONTACT CARD v1 |
| チャット履歴インポート（LINE/WhatsApp 等） | `/import` | `src/app/import-parsers.js`（`__breezeImportParsers`） | |
| 他アプリからの移行案内 | 設定「共有」→ migrate-apps | `data-action="migrate-apps"`、`src/app/share.js` | |
| ランディングリンク（招待 URL/共有ターゲット） | 外部リンクから起動 | `src/app/landing-links.js`（`__breezeLandingLinks`） | |
| PWA インストール | 設定「インストール」行／セットアップ `#setup-install-btn` | `src/app/install-banner.js`（`__breezeInstallBanner`） | |
| Cloudflare 連携 | 設定「Cloudflare」 | `src/app/cloudflare.js` | §2.9 参照 |

### 2.14 その他（診断・モック）

| 機能 | 到達方法 | 識別子 |
|---|---|---|
| ヘルプ | `/help` | `slashHelpLines`（slash-picker.js） |
| デバッグ | `/debug` | |
| 自分の情報 | `/whoami` `/who` `/info` | info-panels.js |
| モック/ショールームモード | （開発用） | `src/app/mock.js`（`__breezeMock`）、バナー `#mock-banner` |
| アクセシビリティ | 自動 | `src/app/modal-a11y.js`（フォーカストラップ等） |
| クォータ通知 | 自動 | `src/app/quota.js`（`__breezeQuota`） |
| 印刷 | `/print` | |
| コンパクト化 | `/compact` | |
| スラッシュコマンド補完 | 入力欄に `/` | `#slash-picker`、`src/app/slash-picker.js` |

### 2.15 メッシュ中継（近傍ピアリレー）

配送保証はメールボックス＋送信側 outbox が担い、メッシュはその上の重ね（overlay）。保持者は暗号文と種別フラグしか見られない。

| 機能 | UI での到達方法 | 識別子 | 備考 |
|---|---|---|---|
| 封筒の預け（送信側） | 自動（宛先がオフラインで、接続中の第三の連絡先がいる時） | `_offerPeerRelay`（index.html）→ DataChannel `peer_relay_request` | 宛先に直接届けられない時だけ。型つき封筒は宛先・保持者の双方が `mesh-typed-v1` cap を持つ時だけ預ける（取れない場合は fail-closed で預けない） |
| 封筒の預かり（保持側） | 自動（連絡先から `peer_relay_request` を受けた時） | `handlePeerRelayRequest` → `_meshRelay.accept()`、`src/app/mesh-relay.js`（`__breezeMeshRelay`、`createMeshRelay` / `sanitizeRelayFlags`） | 同意トグル OFF では受けない。宛先ごとに最大20件・全体で最大200件・ペイロード上限64KiB・TTL 1時間。全体上限の超過時は最も古い封筒から落とし、新規が落ちた場合は `held:false, reason:'capacity'` |
| 預かった封筒の配送 | 自動（宛先がオンラインになった時） | `deliverPeerRelayQueue` → `_meshRelay.drain()` → DataChannel `peer_relay_deliver` | |
| 型つき封筒の通過 | 自動 | ルーティングフラグは許可リスト `isSafety` / `isLocation` / `isSticker` のみ暗号文の外を通過（`sanitizeRelayFlags`）。未知・不正なフラグは剥がす | stage 2。保持者は種別だけを知る |
| 永続化 | 設定 `mesh-relay-persist` ON 時 | IndexedDB settings store の `mesh-relay:v1`（暗号文のみ。平文・名前・連絡先メタデータは保存しない） | グループ署名つき封筒の追加認証フィールドは v1 では永続化しない（メモリのみ） |
| 保持の破棄 | アカウント切替／ボルトのクリア時 | `_meshRelay.resetMemory()`、連絡先単位は `dropPeerRelay`（`dropTarget`） | |

---

## 3. キーボードショートカット（実測）

| キー | 動作 | 条件 |
|---|---|---|
| Esc | コンテキストメニュー→ダイアログ→選択モード→会話を閉じる、の優先順 | 全平台 |
| Ctrl/Cmd+E | 絵文字ピッカー切替 | デスクトップ（Electron では `/export` に割当） |
| Ctrl/Cmd+K | 連絡先フィルタへフォーカス（入力欄以外の時）／Electron では `/search` 入力 | |
| Ctrl/Cmd+Shift+F | `/searchall ` を入力欄へ（全会話検索） | |
| Ctrl/Cmd+F | 会話を開いていれば会話内検索、いなければ連絡先フィルタ | |
| Ctrl/Cmd+N | 次の未読へジャンプ（Electron ではアカウント追加） | |
| Ctrl/Cmd+Shift+N | 「Add friend」を押す | |
| Ctrl/Cmd+1..9 | アカウント切替 | Electron のみ |
| Ctrl+Shift+Backspace | パニック（全消去） `executePanic` | |
| `?` | キーボードショートカット一覧オーバーレイ（`.kbd-overlay`）の開閉 | 入力欄以外で |
| Enter | 送信／コマンド実行 | 入力欄で |

---

## 4. 設定画面の全項目

設定画面: `#settings-view`。マークアップは `src/app/settings-panel.js` `settingsPanelHtml(v)`、値は `_settings`（index.html、IndexedDB settings store）。

### 4.1 プロフィール（先頭カード `.settings-profile`）

| 項目 | 識別子 | 備考 |
|---|---|---|
| 表示名 | `.settings-name-input` + `data-action="save-display-name"` | maxlength 64 |

### 4.2 プライバシー（`settingsPrivacy`）

| 設定キー（data-setting） | 表示名（i18n key） | `_settings` キー | 備考 |
|---|---|---|---|
| `vault-idle-lock` | `vaultIdleLabel` | （vault idle） | select: 0/1/5/10/15/30/60/120 分。`src/app/idle-lock.js` |
| `hide-rr` | `hideReadReceipts` | `hideReadReceipts` | 既読を送らない |
| `rr-delay` | `rrDelayLabel` | `readReceiptDelay` | 既読遅延 |
| `hide-typing` | `hideTyping` | `hideTyping` | 入力中を送らない |
| `kt-block` | `ktBlockLabel` | `ktBlock` | KT 監査でブロック |
| `show-peer-name` | `showPeerNameLabel` | `showPeerName` | ピア名表示 |
| `call-history-log` | `callHistoryLogLabel` | `callHistoryLog` | 通話履歴を残す |

### 4.3 サウンド（`settingsSound`）

| 設定キー | 表示名 | `_settings` キー |
|---|---|---|
| `notif-sound` | `notifSound` | `notifSound` |
| `send-sound` | `sendSound` | `sendSound` |

### 4.4 通知（`settingsNotif`）

| 設定キー | 表示名 | 備考 |
|---|---|---|
| `notification-privacy` | `notifPrivacyLabel` | select: generic/name/preview（`notifPrivacyGeneric` 等） |
| `focus` | `focusLabel` | フォーカスモード |
| `focus-strict` | `focusStrictLabel` | 厳格モード |
| `notif-perm` | `enableNotif` | 通知権限 |

### 4.5 共有（`settingsShare`）

| 項目 | 識別子 |
|---|---|
| 友達を招待 | `data-action="invite-friend"` |
| 他アプリからの移行 | `data-action="migrate-apps"` |

### 4.6 アカウント（`settingsAccounts`）

| 設定キー | 表示名 | `_settings` キー |
|---|---|---|
| `auto-lock` | `autoLockLabel` | `autoLock` |

### 4.7 バックアップ（`settingsBackup`）

| 項目 | 識別子 | 備考 |
|---|---|---|
| バックアップ | `data-action="backup"` | |
| 復元 | `data-action="restore"` | |
| ファイルから復元 | `data-action="restore-file"` | |
| 自動バックアップ | `data-setting="auto-backup"`（`_settings.autoBackup`、デフォルト true） | ステータス行 `data-autobackup-status` |
| パスフレーズ arm | `data-action="autobackup-arm"` | |
| 端末移行 | `data-action="migrate-device"` | |

### 4.8 サーバー（`settingsRelays`）

| 項目 | 識別子 | 備考 |
|---|---|---|
| ローカルルーム行 | `data-action="stop-local-room"` | ルーム参加/ホスト中のみ表示 |
| リレー一覧行 | `data-action="remove-relay"`、`data-relay-status`、`data-relay-fp` | リレーごとに生成 |
| リレー追加 | `data-action="add-relay"` | 接続文字列の自動テスト成功時のみ追加可（fingerprint は結果表示） |
| 置き場所の手渡し | `data-action="share-relay"` | 支援者が自分のリレーの接続文字列と QR を相手に渡す画面（`setup-flow.js` の `createRelayShareFlow`／`buildRelayConnectString`）。文字列はアドレスと公開鍵（pin）のみで課金パスを含まない。招待リンクには入れない |
| fanout | `data-setting="fanout"`（`_settings.fanout`、1–3） | select |
| 電力モード | `data-setting="power-mode"`（`_settings.powerMode`、auto/normal/saver/emergency） | |
| リレーオンリー | `data-setting="relay-only"`（`_settings.relayOnly`） | |
| メッシュ中継の預かり同意 | `data-setting="mesh-relay-enabled"`（`_settings.peerRelayEnabled`、既定 true） | OFF で新規の預かりと配送を止めるが、保持済みの封筒は消さない。変更は `meshRelayPolicyChanged` 経由で即時反映 |
| メッシュ中継の永続化 | `data-setting="mesh-relay-persist"`（`_settings.peerRelayPersist`、既定 false） | ON で保持キューを IndexedDB（settings store の `mesh-relay:v1`、暗号文のみ）へ保存し再起動をまたぐ |
| 保持件数の表示 | `data-mesh-relay-held`（表示のみ） | i18n `meshRelayHeldNow`。設定画面の render 時に `_meshRelay.total()` を取得 |

### 4.9 タブバー（`tabBarSection`）

| 設定キー | 表示名 | `_settings` キー |
|---|---|---|
| `tab-vis-calls` | `tabShowCalls` | `tabCalls` |
| `tab-vis-contacts` | `tabShowContacts` | `tabContacts` |
| `tab-vis-self` | `tabShowSelf` | `tabSelf` |
| `tab-vis-settings` | `tabShowSettings` | `tabSettings` |
| （並べ替え） | `data-order-tab` / `data-action="tab-move"` | `_settings.tabOrder`（配列） | ドラッグまたは左右ボタン |

### 4.10 Cloudflare（`settingsCloudflare`、高度なセクション `data-cloudflare-section`）

| 項目 | 識別子 |
|---|---|
| API トークン入力 | `.cloudflare-token-input` |
| クイックセットアップ | `data-action="cloudflare-quickstart"` |
| 保存 | `data-action="cloudflare-save"` |
| 検証 | `data-action="cloudflare-verify"` |
| セットアップ | `data-action="cloudflare-setup"` |
| 切断 | `data-action="cloudflare-disconnect"` |
| 状態表示 | `data-cloudflare-status` / `data-cloudflare-account-picker` / `data-cloudflare-setup-status` |

### 4.11 インストール（条件付きセクション）

| 項目 | 識別子 | 備考 |
|---|---|---|
| アプリをインストール | `data-action="install-app"`（`#settings-install-btn`） | standalone/Electron では非表示 |

### 4.12 表示（`settingsDisplay`、パネル上はサウンドと通知の間）

| 設定キー | 表示名 | 備考 |
|---|---|---|
| `font-size` | `fontSizeLabel` | select: standard/large/xlarge（`fontSizeStandard` 等）。保存は localStorage `brz-font-size`（`_settings` ではない）。実体は index.html の `html[data-font-scale]` による `--fs-*` 6変数の上書きで、レイアウト寸法には触れない。適用は `settings-view.js` の `applyFontScale`／`storedFontScale`、起動時にも bridge 経由で即適用 |
| `img-compress` | `imgCompressLabel` | select: auto/lossless/off（`compressAuto` 等）。保存は localStorage `brz-img-compress`（`_settings` ではない）。未保存時の既定は `auto`（D2: 既定 off＋変更手段が `/compress` コマンドのみで、低速回線で原寸写真が詰まる実害への対処）。送信ごとに index.html の `_imgCompressMode()` が読み直すため、設定変更は再読み込みなしで効く。`/compress` コマンドも同じキーを書く。読み取りは `settings-view.js` の `storedImgCompress`／`IMG_COMPRESS_MODES` |

### 4.13 聞き当番（`dutySection`、パネル上はサーバー節の後）

| 項目 | 識別子 | 備考 |
|---|---|---|
| グループごとの有効化トグル | `data-duty-group`（グループごとに動的生成。`data-setting` ではない） | 値は `_settings.dutyGroups`（グループ id の配列、既定 `[]`）に端末ローカル保存。`src/app/duty-settings.js` を dynamic import し、読み込み/配線/保存失敗は `data-duty-error` で明示し、保存失敗時は in-memory toggle を巻き戻す。sw.js の precache には入れない |
| 現在当番の表示 | 各有効行の `.settings-row-sub`（読み取り専用） | `duty-presence` の広告名簿入力をグループの保存済み参加者へ絞り、`buildDutyRoster` + `decideDuty` にそのまま渡す。広告の無い参加者は rank null（不明）、名前の無い当番は「名前のない参加者」と表示し、名前を捏造しない |

---

## 5. `src/app/` 全モジュール対応表（88 件）

役割は各ファイル先頭のコメントと `index.html` の import 文からの実測。橋渡し名は `index.html` での代入文より。

| モジュール | 役割 | 橋渡し |
|---|---|---|
| `account-tabs.js` | マルチアカウント切替タブバー（アカウントごとのタブ） | `__breezeAccountTabs` |
| `address.js` | 連絡先アドレス（`@alias@relay`）のパース。リレー越えの発見 | `__breezeAddress` |
| `backup.js` | 暗号化ファイルバックアップ、リカバリーキット、フレーズ復元 | `__breezeBackup` |
| `call-history.js` | 1:1 通話の端末内履歴ログ（同期・バックアップ対象外） | `__breezeCallHistory`（UI は `__breezeCallHistoryUI`） |
| `call.js` | 1:1 音声/ビデオ通話の状態機械（idle/calling/ringing…） | `__breezeCall` |
| `chat-search.js` | 会話内検索バー（Ctrl+Shift+F ではなく `#search-bar`） | `__breezeChatSearch` |
| `cloudflare.js` | 自分の Cloudflare アカウント連携とサーバー provisioning | `__breezeCloudflare` |
| `contact-card.js` | MI CONTACT CARD v1（Breeze × Kaname 連携）の import/export | `__breezeContactCard` |
| `contact-list.js` | 連絡先リストの描画と行アクション | `__breezeContactList` |
| `contact-verify.js` | 連絡先検証（安全番号、both-pin、無効化、厳格送信ポリシー） | `__breezeContactVerify`（必須） |
| `context-menu.js` | ビジュアルコンテキストメニュー（キーボード操作、viewport clamp） | `__breezeContextMenu` |
| `data-lifecycle.js` | ローカルデータライフサイクル（保持ポリシー/リモートワイプ/クォータ掃除） | `__breezeDataLifecycle` |
| `device-alerts.js` | 署名済み端末レジストリの検証、端末/アカウントアラート | `__breezeDeviceAlerts` |
| `device-keys.js` | 端末鍵のオファー/証明書の検証（versioned） | なし（device-alerts/device-link 等から import） |
| `device-link.js` | 端末リンク：レガシー fan-out と opt-in out-of-band 鍵セレモニー | `__breezeDeviceLink` |
| `device-revocation.js` | 端末失効（cap `device-revocation-v1`） | `__breezeDeviceRevocation` |
| `dialogs.js` | ネイティブ `<dialog>` モーダル（prompt 代替） | `__breezeDialogs` |
| `direct-ack.js` | direct-delivery ack 待機（P2P 直接配信の確認） | `__breezeDirectAck` |
| `disappearing.js` | 消えるメッセージ（expiry-v1 認証付きコンテンツ、vault 連携削除） | `__breezeDisappearing` |
| `drafts.js` | 会話別の下書きと返信先を入力休止時・ページを離れる時に自動保存（スラッシュコマンドを除く）。連絡先の削除時に破棄。旧形式からの移行にも対応 | `__breezeDrafts` |
| `duty-presence.js` | 非常時「聞き当番」のプレゼンス/メールボックス境界アダプタ（beat の duty 組立と署名入力、照会応答・メールボックス広告の抽出/保持、名簿入力の公開）。dynamic import で読み、永続化・タイマー・ネットワークは持たない | `__breezeDuty` |
| `duty-mailbox.js` | 非常時「聞き当番」広告を E2EE メールボックス制御ペイロードへ載せる純粋 codec（`{type:'duty_advertisement',v:1,duty:{r,w,t}}` の encode/decode のみ）。送信・受信・保存・タイマー・ネットワークは持たない | なし（duty-mailbox-wire から import） |
| `duty-mailbox-wire.js` | 非常時「聞き当番」広告1件を direct ratchet ciphertext として `isProfile` 制御レーンに送る primitive と、復号済み制御ペイロードを duty-presence adapter へ取り込む受信部品。送信時期・変化検知・タイマー・画面は持たず、dynamic import で読む | `__breezeDutyMailboxWire` |
| `duty-policy.js` | 非常時「聞き当番」段3aの純粋送信方針（emergency モード限定、有効グループ参加者の dedupe、未送信/順位変化/窓変化の送信要否）。入力は plain object。送信・保存・タイマー・ネットワーク・DOM は持たず、duty-runtime から呼ばれる | なし（純粋方針核） |
| `duty-roster.js` | 非常時「聞き当番」の純粋決定核（10分窓・電池ランク・決定的当番）。`batteryRank` は duty-presence、`decideDuty` は duty-settings の読み取り専用表示と duty-runtime の当番判定から使われる | なし（純粋決定核） |
| `duty-runtime.js` | 非常時「聞き当番」段3cの実行接続層。10分窓境界で起き、自分の広告を測り、`_settings.dutyGroups` の正規化済み id を実在グループへ結合し、policy/session を呼ぶ。電源モード変更時の `requestRun` は開始後は同じ直列化へ合流し、開始前なら leader 開始時に1回だけ回る。送信は残り窓時間で timeout し、成功相手だけ memory-only lastSent を更新し、当番中だけ注入 hook に通知する。通常の公開面は start/stop/requestRun で、deterministic な単発 pass の runOnce は `exposeTestOnlyRunOnce === true` のときだけ存在する。保存・DOM・電源モード内部の変更は持たない | `__breezeDutyRuntime` |
| `duty-schedule.js` | 非常時「聞き当番」の純粋窓計画核（`planDutyWindow` / `nextDutyWindow`：窓終了・次回確認時刻と、名簿不変前提の次回当番窓）。タイマー・保存・ネットワーク・時計取得を持たない。段3c v1 は窓境界ごとに起きるため `nextDutyWindow` による複数窓睡眠は使わない | なし（純粋計画核） |
| `duty-session.js` | 非常時「聞き当番」段3aの薄い送信呼び出し層。方針出力の send:true ごとに段2b mailbox-wire primitive を呼び、失敗を相手ごとに握る。タイマー・変化検知・保存・設定読込は持たず、duty-runtime から1相手ずつ呼ばれる | なし（段3a呼び出し層） |
| `duty-settings.js` | 非常時「聞き当番」段3bの設定パネル節。`_settings.dutyGroups` の端末ローカル保持、グループ一覧トグル、現在当番の読み取り専用表示を行い、決定は `buildDutyRoster` + `decideDuty` に委譲する。タイマー・送信・ネットワークは持たない | なし（index.html から dynamic import） |
| `duty-wire.js` | 非常時「聞き当番」ランク広告 `{r,w,t}` の純粋な符号化/復号・鮮度判定・名簿組立。duty-presence から使われる | なし（duty-presence から import） |
| `emoji-picker.js` | 絵文字ピッカー（カテゴリ、最近使用、検索） | `__breezeEmojiPicker` |
| `file-transfer.js` | ファイル送受信（タイムドバイナリマニフェスト） | `__breezeFiles` |
| `group-author.js` | グループ署名トランスクリプト（BreezeGroupAuthor/v1、Ed25519） | `__breezeGroupAuthor` |
| `group-call.js` | グループ音声通話（小規模フルメッシュ） | `__breezeGCall` |
| `group-create.js` | グループ作成フロー | `__breezeGroupCreate` |
| `group-file.js` | グループファイル転送 | `__breezeGroupFile` |
| `group-polls.js` | グループ投票の送受信・再送・集計、投票カードの表示 | `__breezeGroupPolls` |
| `group-live.js` | グループ通信のリンク端末へのライブ配信 | `__breezeGroupLive` |
| `group-protection.js` | グループ保護ホスト（署名検証の強制） | `__breezeGroupProtection` |
| `history-sync.js` | 暗号化された会話履歴の端末間同期（チャンク） | `__breezeHistory` |
| `history-tools.js` | 履歴エクスポート/インポート、GDPR エクスポート | `__breezeHistoryTools` |
| `icons.js` | 共有 24x24 ラインアイコン辞書 | なし（index.html に inline mirror） |
| `idle-lock.js` | ボルトのアイドルロック（分単位、BroadcastChannel でタブ間同期） | `vault.js` 経由で `createIdleLock` を再エクスポート（`__breezeVault.createIdleLock`） |
| `import-parsers.js` | 移行パーサ（LINE / WhatsApp 等の履歴形式） | `__breezeImportParsers` |
| `info-panels.js` | `/security` `/who` 等の情報パネル | `__breezeInfoPanels` |
| `install-banner.js` | PWA インストールプロンプト/バナー | `__breezeInstallBanner` |
| `landing-links.js` | ランディングリンク処理（グループ/1:1 招待、Web Share Target） | `__breezeLandingLinks` |
| `lightbox.js` | 画像ライトボックス + lazy 画像 observer | `__breezeLightbox` |
| `local-room.js` | ローカルルーム（この端末が近隣のサーバーになる） | `__breezeLocalRoom` |
| `location.js` | 位置共有（ワンショット/ライブ、E2EE のみ） | `__breezeLocation` / `__breezeLocationUI` |
| `safety-checkin.js` | 安否ブロードキャスト（無事／助けの2種のみ、位置情報なし） | `__breezeSafety` |
| `lookalike-names.js` | Unicode confusable 検出による表示名の安全化・警告 | `__breezeNames` |
| `message-requests.js` | メッセージリクエスト（未知の送信者の受信箱） | `__breezeRequests` |
| `mesh-relay.js` | メッシュ中継の保持キュー（同意・上限・任意の永続化） | `__breezeMeshRelay` |
| `outbox.js` | 送信 outbox の信頼性層（再試行・指数バックオフ・期限切れ処理） | `__breezeOutbox` |
| `relay-retry.js` | 中継の再送待ちをアカウントごとに保存し、再読み込みや複数タブをまたいで再試行 | `__breezeRelayRetry` |
| `scheduled-send.js` | 予約送信の実行層（永続化・タイマー・身元変更での停止） | `__breezeScheduledSend` |
| `mock.js` | モック/ショールームモード（完全ローカルの疑似リレー） | `__breezeMock` |
| `modal-a11y.js` | オーバーレイモーダルのアクセシビリティ（フォーカストラップ等） | なし（`installModalA11y()` を直接呼ぶ） |
| `notification-privacy.js` | 通知プライバシーモード（generic/name/preview） | `__breezeNotificationPrivacy` |
| `offline-pairing.js` | オフライン pairing（v1 招待トランスクリプト） | `__breezeOfflinePairing` |
| `poll-vote.js` | 1対1投票の適用（検証と投票者の帰属を一元化、DataChannel と暗号化シグナルの両経路から使用） | なし（index.html 内で `applyPollVote` を import して使用） |
| `p2p-stats.js` | P2P 配信/経路の端末内カウンタ | なし（index.html 内で `createP2pStats` を import して使用） |
| `profile.js` | E2EE プロフィール配布（表示名/アバター絵文字/写真） | `__breezeProfile` / `__breezeProfileUI` |
| `push-review.js` | push 管理の署名検証（BreezePushManage/v1 等） | なし（device-alerts から import） |
| `qr.js` | QR 生成（ISO 18004 byte-mode、ECC M） | `__breezeQR` |
| `quota.js` | リレー拒否の分類とクォータ通知 | `__breezeQuota` |
| `recovery-envelope.js` | 復旧の封筒のアプリ層接続（seed/Shamir/断片テキストの合成） | なし（recovery-envelope-ui から dynamic import） |
| `recovery-envelope-ui.js` | 設定画面の復旧の封筒フロー（発行・復元・明示的失敗表示） | なし（index.html から dynamic import） |
| `rendezvous.js` | ランデブー（手動 P2P 接続、sdp コード交換） | `__breezeRendezvous` |
| `safety-number.js` | 安全番号（legacy 96-bit + iterated v2 の negotiation） | contact-verify 経由（`negotiatedSafetyNumber` は `__breezeContactVerify`） |
| `server-hints.js` | サーバー状況ヒント（初回成功のための誘導バナー） | `__breezeServerHints` |
| `settings-help.js` | 設定パネルのヘルプ装飾 | `__breezeSettingsHelp` |
| `settings-panel.js` | 設定画面マークアップ（セクション/行） | `__breezeSettingsPanel` |
| `settings-view.js` | 設定画面コントローラ（`#settings-view`） | `__breezeSettingsView` |
| `setup-flow.js` | 初期設定の流れ（名前生成、接続文字列のパースと接続テストの状態機械） | `__breezeSetupFlow` |
| `share.js` | 招待/移行フローの surfacing | `__breezeShare` |
| `slash-picker.js` | スラッシュコマンド discovery ポップオーバー（`SLASH_COMMANDS`） | `__breezeSlashPicker` |
| `smart-replies.js` | ローカル AI ヘルパー（スマートリプライ/抽出要約） | `__breezeSmartReplies` |
| `sound.js` | 通知音 + ハプティクス（Web Audio チャイム） | `__breezeSound` |
| `stickers.js` | スタンプ（内蔵パック + カスタムパック） | `__breezeStickers` / `__breezeStickersUI` |
| `transcript-eml.js` | 会話ファイルの MIME/.eml 符号化（ファイルのみ、レンダリングなし） | なし（transcript-exchange から import） |
| `transcript-exchange.js` | 会話ファイルの export/import 変換と検証 | なし（transcript-ui から import） |
| `transcript-ui.js` | 会話ファイル（.eml）の書き出し・閲覧 UI | `__breezeHistoryTools` 経由 |
| `turn.js` | TURN 資格取得（`/api/turn`） | `__breezeTurn` |
| `vault-browser.js` | ブラウザストレージ（local/session）の暗号化ボルト | `__breezeBrowser`（globalThis） |
| `vault-history.js` | 履歴（IndexedDB）のボルト保管 | `vault.js` 経由（個別の橋渡しなし） |
| `vault.js` | アプリロックのボルト本体（PBKDF2 600k、AES-GCM キーラップ） | `__breezeVault`（必須。欠けると起動しない） |
| `voice-input.js` | 音声メッセージ録音 + 音声入力（STT） | `__breezeVoiceInput` |

参考: `src/crypto/` 側の deployed ESM 橋渡しは `__breezePQKey`（pqkey.js）、`__breezePQXDH`（pqxdh.js）、`__breezeSeed`（seed.js）。その他の crypto は inline mirror か reference-only（詳細は CLAUDE.md の deployed-vs-reference 表が正本）。

---

## 6. 再現の足がかりに使えるWorker API（`_worker.js`）

バグ報告がサーバー側に及ぶ場合の入口。レート制限は `limits` オブジェクト、入力は `sanitizeString` で検証。

- `/api/signal`（シグナリング: メッセージ/通話/P2P）、`/api/prekey/*`（X3DH プリキー）、`/api/alias/*`（エイリアス解決）、`/api/inbox` `/api/sealed` 系メールボックス、`/api/backup*`（暗号化バックアップ保管）、`/api/turn`（TURN 資格）、`/api/abuse/report`（franking 検証つき報告）、`/api/billing/webhook|claim|check|revoke`（オペレータ課金）、`/api/ktlog*`（鍵透明性ログ）、`/api/push*`（プッシュ）。

正確な一覧は `_worker.js` の `case '/api/...'` を grep すること（数は変動する）。

---

## 7. 核の流れの手順数（実測 2026-12-10、§7.1 に 2026-12-11 の実配備実測を併記）と確かめ方

「最初の成功 = 最初のメッセージが実際に届くこと」。手順数は利用者の操作（タップ/クリック/入力確定）だけを数え、自動処理（接続テスト・配送）は数えない。再測定は同じ識別子を辿って数え直す。

### 7.1 初回成功（初期設定 → サーバー → 連絡先 → 初回送信）

#### 実配備での実測（2026-12-11、配備済みサイトの Cloudflare Access 内側）

実際に配備された画面で初回経路を通した実測。辿ったのは「グループ作成 → そのグループへの初回送信」の経路で、段階は次のとおり。

| 段階 | 内容 |
|---|---|
| 1 | ランディングのデータ同意で Accept を押す |
| 2 | 表示名を入力して「はじめる」を押す（アカウントは自動で作成される） |
| 3 | グループを作成する（作成画面を開く → 名前を入れる → 作成する） |
| 4 | 最初のメッセージを入力して送信し、送信側で「送信済み」の表示を確認する |

合計は **寄り道なしで約10操作、寄り道込みで20操作**（いずれも実測）。下記の「最短経路（7操作）」とは次の点で異なる: (a) 実配備ではランディングのデータ同意がセットアップの前にある、(b) 実測経路は連絡先の追加ではなくグループ作成を経由した。
注意: この実測で確認できたのは送信側の「送信済み」表示までで、**相手側（2台目）での受信・到達は未検証**。

#### 最短経路（コードから数えた設計上の最短値、ローカルルーム）:

| # | 操作 | 識別子 |
|---|---|---|
| 1 | 「はじめる」を押す（名前は生成名が prefill 済み） | `#b-msg-setup-random` |
| 2 | ゲートで「この端末でサーバーを始める」を押す | `.server-gate-local` |
| 3 | 「Add friend」を押す | `#b-msg-add` |
| 4 | 「連絡先を追加」を選ぶ（入力欄にフォーカスが移る） | `[data-choice="add"]` |
| 5 | 公開鍵／招待 URL／`@alias` を貼って Enter（または「追加」） | `.add-input` → `.add-submit` |
| 6 | 追加された連絡先との会話が自動で開く（従来はリストから探して押す手順が別途必要だった） | `openConversation` |
| 7 | メッセージを入力して Enter | `#msg-input` |

自分のサーバーを使う経路は #2 が `.server-gate-add` → 接続文字列ダイアログ（入力欄に自動フォーカス、貼り付けで自動テスト）→「追加」ボタン、で +1 操作。招待リンクから部屋に参加する経路は #2 が `.server-gate-join`（招待元の名前つきボタンの時のみ表示）。

確かめ方: 実ブラウザで初回状態（IndexedDB を消した状態）から上表を辿り、各手順で次の画面に進むことと、#7 の送信が相手側に届くことを見る。自動テストでは `tests/add-contact-surface.test.js` が #3〜#6 の配線（追加後に会話が開くこと）を固定している。

### 7.2 安否（2タップ）

| # | 操作 | 識別子 |
|---|---|---|
| 1 | 安否バーを押す | `#b-msg-safety` |
| 2 | 「無事」または「助けが必要」を押す（確認ダイアログなしで即送信） | シートの `[value="safe"]` / `[value="help"]` |

受信側の応答は安否カードの `data-action="safety-ack"` の1タップ。

### 7.3 設定への到達

サイドバーの歯車 `#b-msg-settings`（モバイルは `#tab-settings`）の1タップで `#settings-view` が開く。全項目は単一画面のスクロール（§4）。メッシュ中継の同意・永続化・保持件数は「サーバー」節（§4.8）。
