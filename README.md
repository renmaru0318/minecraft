# Muse BDS + bot 同居サービス（Render無料枠）

既存の Render 無料 Web サービス `muse-minecraft-bot` を、Bedrock Dedicated
Server (BDS 1.26.71.1) + bot 同居に改修したもの。Discord bot サービスには触れない。

## 構成

- Docker イメージ内で BDS（online-mode=false）と Node bot を同居。
- bot は自己署名 NetherNet identity（iss=self、cpk/x5u=DER公開鍵）で
  ローカル BDS に参加する。Microsoft アカウント／マイクラ購入は不要
  （2027-01-02 ローカル実測: signalling が SDP answer を返した。
  以前の実験が 37 IdentityNotAllowed だったのは iss/cpk 形式が違ったため）。
- HTTP（$PORT）: `/` ヘルス、`/v1/join*` BDS signalling プロキシ、
  token 必須の `/command` `/status` `/bot/reconnect` `/world/export`。

## 接続（Switch 2）

BedrockTogether（スマホ、Switch と同じ Wi-Fi）でアドレス
`muse-minecraft-bot.onrender.com` ポート `443` を指定する想定。
signalling は HTTPS 経由で BDS に届く。ただし WebRTC メディア（UDP）は
Render が inbound UDP を転送しないため、ICE が成立するかは未検証。
成立しなければ Aternos（Java+Paper+Geyser、bot は Java オフライン）等、
inbound UDP を受ける無料ホストへの移行が必要。

## 制約・注意

- Render 無料: 512MB RAM / 0.1 CPU、15分無通信でスピンダウン、
  ファイルシステムは揮発（ワールドは消える）。`/world/export` で
  定期バックアップすること。復元は未実装（env 投入 or import 口が要る）。
- BDS idle RSS 約355MB + Node 約95〜190MB で 512MB に近い。OOM の可能性あり。
  view-distance=4、max-threads=2 で抑制。
- online-mode=false + allow-list=false は、アドレスを知る誰でも
  任意の名前で入れる。アドレスは公開しないこと。参加者確定後に
  allow-list=true 化を検討。
- 旧 bot（Switch ワールド参加、フレンド/セッション機能）のコードは
  リポジトリ履歴と `render-bot/` ローカルに残っている。auth cache は
  `~/workspace/minecraft-bot-v1/.auth-cache.b64` に退避済み（秘密）。
