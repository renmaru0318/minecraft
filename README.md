# Muse Minecraft bot — Render無料枠デプロイ準備

Switch統合版のワールド（ホスト: renmaru0318）に、bot用サブ垢 **Muse3959** として
Render無料Webサービスから参加するためのパッケージ。パスワードは扱わず、
デバイスコード認証でれんれん本人が承認する。

## 結論: RenderでUDPは使えるか

**公式ドキュメントに outbound UDP の保証はないが、使える見込みはある。
デプロイ直後にこのパッケージのUDP自己テストで確定できる。**

- Render公式ドキュメントが明記しているのは「受信はHTTP 1ポートのみ」
  （`0.0.0.0:$PORT` にbind、公開URLはそのポートだけ）で、
  **任意ポートの受信（inbound UDP/TCP）はできない**。
  TURNサーバーのような「UDPを受ける」用途はRenderでは無理、という報告もある。
- 一方、botに必要なのは **送信（outbound UDP）** だけ。
  NetherNet(WebRTC)は、bot側からSTUN/TURN/相手へUDPを送り、
  その返信を受ける形なので、受信ポート開放は不要。
  Renderのコンテナは通常のNAT配下にあり、DNS等のoutbound UDPは
  一般に通るため、WebRTCクライアントとしては成立する可能性がある。
  ただし公式の保証はないので、**実測が必須**。
- このパッケージは起動時にSTUNサーバーへUDPを送る自己テストを自動実行し、
  結果をログと `GET /status`（要トークン）の `udpTest` に出す。
  `ok:true` ならoutbound UDPが通っている。`ok:false`（timeout/EPERM）なら
  Renderでは無理なので、下の代替案へ。

### 代替の無料実行環境（カード不要優先）

| 候補 | カード | UDP | 備考 |
|---|---|---|---|
| **Railway Free** | 不要 | inbound UDP不可と公式テンプレが明記。outboundは未確認 | $5/月のクレジット、outbound無通信5〜10分でsleep。Renderが駄目なら次点 |
| Fly.io Free | 7日後から必要 | UDP正式対応（要dedicated IPv4、課金対象） | カード必須になるため優先度低 |
| Koyeb | 必要（$29与信枠） | 未確認 | 新規は有料プラン前提になった |
| Oracle Cloud Always Free VM | 必要 | VMなので可 | 本命だがカードと年齢の壁 |
| Aternos（Javaサーバー+Geyser） | 不要 | bot側はTCPでよい | ワールドはAternos側になり、Switchの既存ワールドには入れない。別案 |

## 構成

```
render-bot/
  package.json / package-lock.json
  render.yaml        Render Blueprint（free / singapore / 環境変数定義）
  server.js          HTTPコマンド入口＋認証開始/状態＋ワールド参加＋UDP自己テスト
  bot-core.js        移動・ジャンプ・follow等の操作（../bot/bot.js から切り出し）
  auth-cache.js      トークンをメモリ保持し環境変数から復元/書き出し
  test-local.js      ローカル起動テスト（npm test）
  .gitignore
```

## HTTP入口（CONTROL_TOKEN必須）

公開されるのは `GET /`（ヘルスチェック、秘密なし）だけ。
それ以外は `Authorization: Bearer <CONTROL_TOKEN>` が必須で、
トークン未設定時は全部503で拒否する（fail closed）。

| メソッド | パス | 用途 |
|---|---|---|
| GET | `/` | ヘルスチェック（sleep起こしにも使う） |
| GET | `/status` | 状態全般（phase、座標、udpTest、トークン有無） |
| POST | `/command` | `{"command":"jump"}` 等。jump/chat/move/follow/look/sneak/sprint/swing/attack/dig/place/status/quit |
| POST | `/auth/start` または `/join` | 認証＋ワールド参加開始。`{"hostGamertag":"renmaru0318"}` 省略可 |
| GET | `/auth/status` | デバイスコード（userCode/verificationUri/期限）、セッション一覧、エラー |
| POST | `/join/select` | セッションが複数で自動選択できない時 `{"index":0}` |
| POST | `/disconnect` | 切断 |
| POST | `/udp-test` | outbound UDP自己テスト再実行 |
| GET | `/auth/cache/export` | 認証キャッシュ書き出し（秘密。環境変数へ貼る用） |

セッション選択: `world.pickSession` が受け取るフレンドのセッション一覧から、
`JOIN_HOST_GAMERTAG`（既定 renmaru0318）を含むものを探す。
1件だけならそれを選び、複数で一致なしなら `/auth/status` に一覧を出して
`/join/select` を待つ（180秒）。

## 認証トークンの保存（Render無料はファイルが消える問題）

Render無料Webサービスは、15分無通信でspin downし、
**spin down/再起動/再デプロイでローカルファイルが全部消える**。
永続ディスクは有料のみ。対策としてこのパッケージは:

1. prismarine-auth のキャッシュをファイルではなく**メモリ**に持つ
   （キャッシュ関数を渡す公式の口を使用）。
2. 起動時に環境変数 `AUTH_CACHE_B64` からトークンを復元する。
3. 初回承認後、`GET /auth/cache/export` で書き出した値を
   Renderの環境変数 `AUTH_CACHE_B64` に貼れば、次回以降は
   デバイスコード承認なしで入れる見込み。
   （リフレッシュトークンが更新される場合があるので、
   承認し直したら書き出し→貼り直しを繰り返す）
4. 任意で `CACHE_SYNC_URL`（+`CACHE_SYNC_TOKEN`）に
   JSONをGET/PUTできる外部ストレージを指定すると自動同期する。

書き出した値はリフレッシュトークンを含む**パスワード同等の秘密**。
GitHubにコミットしない。Renderの環境変数にだけ入れる。

注意: 無料枠はワークスペース全体で月750インスタンス時間。
Discord botも同じRenderアカウントなら時間を分け合う。
遊ぶ時だけ起こす運用（`GET /` で起こしてから `/join`）が無難。
sleep中はbotも切断される。

## れんれんがやる手順（スマホ前提・最小ステップ）

前提: GitHubアカウントとRenderアカウントは既にある（Discord botで使用中）。
Switch側は Muse3959 とフレンド済み、ワールドのマルチプレイ有効。

1. **GitHubに新しいリポジトリを作る**（Private推奨。名前は例 `muse-minecraft-bot`）。
   この `render-bot/` フォルダの中身をリポジトリの**ルート**に置く
   （`render.yaml` がルートにある状態）。`node_modules` は入れない。
2. **Renderで Blueprint を作る**: Render → New → Blueprint → そのリポジトリを選択。
   `render.yaml` 通りに無料Webサービス `muse-minecraft-bot` ができる。
   `AUTH_CACHE_B64` は空のままでよい。
3. **CONTROL_TOKENをコピーしてClaudeに伝える**:
   Render → サービス → Environment → `CONTROL_TOKEN` の値。
   （これが無いとClaudeはbotに命令を送れない。GitHubには書かない）
4. **サービスのURLをClaudeに伝える**（`https://muse-minecraft-bot-xxxx.onrender.com` の形）。
   Museが `GET /status` でUDP自己テスト結果を確認する。
   ここでUDPが駄目なら代替案に切り替える。
5. **Switchでワールドを開く**（renmaru0318で入っておく）。
   Museが `POST /join` すると、デバイスコードが出る。
6. **スマホで認証コードを入力**: Museが伝えるURL（microsoft.com/link等）を開き、
   コードを入力して **Muse3959 のアカウント**で承認する。パスワードはClaudeに送らない。
7. ワールドに Muse3959 が入ったら成功。
   Museが認証キャッシュを書き出して渡すので、Renderの Environment に
   `AUTH_CACHE_B64` として貼る（次回から承認なし）。

以降の遊び方: Switchでワールドを開く → Museに「マイクラ入って」と言う
（Museがサービスを起こして `/join`）→ チャットで「ジャンプして」等。

## ローカルテスト結果（2027-01-01、このVM）

`npm install --ignore-scripts && npm test` で全PASS:

- ヘルスチェック公開、トークンなし/誤りは401、正しいトークンで200
- `/command` 受理（未spawn時は `not spawned yet`）
- `/auth/status` は idle、`/auth/cache/export` 応答あり
- UDP自己テストはこのVMでは `EPERM`（outbound UDP全面ブロックの既知の制約）。
  実接続・spawn確認はRender上でのみ可能。

## 未確認点

- Render無料枠でoutbound UDP（WebRTC ICE）が実際に通るか（デプロイ後の自己テストで確定）
- `pickSession` に renmaru0318 のSwitchワールドが現れるか
  （フレンド/プライバシー設定、Switch側オンライン設定に依存）
- セッション一覧の実データ形状（要約表示は防御的に実装。実物を見て調整）
- トークンキャッシュの有効期間（リフレッシュで延びる見込みだが未確認）
- 512MB/0.1CPUでwerift（純JS WebRTC）が実用速度か
