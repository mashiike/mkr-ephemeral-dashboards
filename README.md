# Ephemeral Dashboard on Mackerel

Mackerel のアラートが発生するたびに、Claude Agent SDK のエージェントがアプリのログとメトリックから原因を調べ、「原因は何か・状況がどう推移したか」をまとめたアラート対応用のダッシュボードを作って、アラートのメモにリンクを貼る PoC です。

```
Mackerel ──(alert webhook)──▶ src/server.ts ──▶ Claude Agent SDK
                                   │                 ├─(MCP)─▶ Mackerel MCP Server: アラート・監視ルール・メトリックを読む / ダッシュボードを書き換える
                                   │                 └─(MCP)─▶ bench_logs: アプリのログを集計する（CloudWatch Logs の代わり）
                                   │ 200 を即返して裏で処理
                                   └─ PUT /api/v0/alerts/<id> でメモにダッシュボードの URL を書く
```

- アラートは「/work の p95 レイテンシ悪化」の1種類です。原因は3通り用意してあり、原因ごとにダッシュボードの構成が変わります。
- 原因の見分け方と原因ごとのダッシュボード構成は、監視ルールのメモ（ランブック）に書いてあります（`terraform/main.tf`）。エージェントはそれを読んで調査します。
- ダッシュボードは使い回します。`urlPath` が `ephemeral-` で始まるダッシュボードのうち、`updatedAt` が一番古いものをそのアラート用に書き換えます。エージェントが書き換えられるのは、サーバーが選んだその1枚だけです（PreToolUse hook で他の `update_dashboard` を拒否します）。

## 原因の3パターン

`src/bench.ts` は `/work`（ユーザー向けの API）と `/export`（バッチ向けの重い API）を持つ小さな HTTP アプリを立て、負荷をかけます。1回の実行は「平常5分 → 障害5分 → 回復3分」で、障害の中身を `--cause` で選びます。

| `--cause` | 起きること | ログに出る特徴 |
|---|---|---|
| `traffic-surge` | `/work` を叩くクライアントが 2 → 64 に増える | `/work` の件数・クライアント数・同時処理数が増え、計算時間が伸びる |
| `slow-dependency` | `/work` が呼ぶ依存先の応答が 5ms → 300ms に遅くなる | `/work` の依存先待ち時間（`dependency_ms`）が伸びる。件数は増えない |
| `heavy-export` | バッチクライアント 6 本が `/export` を叩き始める | `/export` が現れ、計算資源を奪われた `/work` の計算時間が伸びる |

アプリは1リクエストごとにログを JSON Lines で `logs/bench-app.jsonl` に書き、1分ごとの集計をサービス `ephemeral-dashboard-demo` のサービスメトリックとして投稿します。

| メトリック | 中身 |
|---|---|
| `bench.work_latency.p50` / `p95` / `p99` | `/work` のレイテンシ（ms）。`p95` が監視対象 |
| `bench.requests.work` / `bench.requests.export` / `bench.requests.error` | 1分あたりのリクエスト数 |
| `bench.clients.web` / `bench.clients.export` | リクエストを送ってきたクライアントの数 |
| `bench.in_flight.max` | 同時に処理していたリクエスト数の最大 |
| `bench.dependency_latency.p95` | `/work` が依存先を待った時間（ms） |
| `bench.compute_time.work_p95` / `bench.compute_time.export_p95` | 計算にかかった時間（ms） |

## 構成

| パス | 中身 |
|---|---|
| `src/server.ts` | Mackerel のアラート Webhook を受ける HTTP サーバー（Basic 認証つき） |
| `src/agent.ts` | Claude Agent SDK のエージェント。Mackerel MCP Server とログ集計ツールを使う |
| `src/bench-log.ts` | ベンチのログを1分ごと・ルートごとに集計する（エージェントのツールの中身） |
| `src/bench.ts` | 原因を選んで負荷をかけ、ログとサービスメトリックを出すベンチマーク |
| `terraform/` | サービス・監視ルール（ランブックつき）・Webhook チャンネル・通知グループ・ダッシュボード枠（`ephemeral-001`〜`003`） |
| `.mcp.json` | Claude Code からこのリポジトリで Mackerel MCP Server を使うための設定 |

## 必要なもの

- Node.js 24 以上（`.ts` をそのまま実行します）
- Terraform 1.9 以上
- Mackerel の API キー（書き込み権限つき）
- Anthropic の API キー
- ローカルのサーバーを外から叩けるようにするトンネル（Cloudflare Tunnel など）

## 環境変数

[direnv](https://direnv.net/) を使う場合は、次の内容で `.envrc` を作って `direnv allow` してください。`.envrc` は `.gitignore` 済みです。トンネルのホスト名や Basic 認証の値はリポジトリに書かないでください。

```sh
export MACKEREL_APIKEY=
export ANTHROPIC_API_KEY=

export WEBHOOK_BASIC_AUTH_USER=mackerel
export WEBHOOK_BASIC_AUTH_PASSWORD=
export WEBHOOK_PUBLIC_HOST=

export TF_VAR_webhook_url="https://${WEBHOOK_BASIC_AUTH_USER}:${WEBHOOK_BASIC_AUTH_PASSWORD}@${WEBHOOK_PUBLIC_HOST}/webhook"
```

`WEBHOOK_BASIC_AUTH_PASSWORD` には英数字だけのランダム文字列（例: `openssl rand -hex 16` の出力）を、`WEBHOOK_PUBLIC_HOST` にはトンネルの公開ホスト名を入れます。Mackerel の Webhook には署名がないため、[公式ドキュメント](https://mackerel.io/ja/docs/entry/howto/alerts/webhook) が勧める URL 埋め込みの Basic 認証で送信元を絞っています。

## 動かし方

Webhook サーバーとベンチは、同じディレクトリで動かしてください。エージェントは `logs/bench-app.jsonl` を読みます。

```sh
npm ci

# Webhook サーバーを起動し、トンネルで 8080 番を公開する（ポートは PORT で変えられます）
npm run server

# Mackerel 側の設定を作る
cd terraform
terraform init
terraform apply
cd ..

# 原因を選んで負荷をかける
npm run bench -- --cause traffic-surge
npm run bench -- --cause slow-dependency
npm run bench -- --cause heavy-export
```

障害の間に `bench.work_latency.p95` が監視ルールの閾値（warning 100ms / critical 200ms）を超えると、Webhook サーバーにアラートが届きます。エージェントがダッシュボードを書き換え終わると、アラートのメモに `Ephemeral Dashboard: https://mackerel.io/orgs/<org>/dashboards/ephemeral-00N` と原因の要約が書き込まれます。

閾値は実行するマシンの速さで変わります。アラートが出ないときは `terraform/main.tf` の閾値を調整してください。

エージェントは、アラート発生の10分前からのログと、前後20分のメトリックを見ます。別の原因を続けて試すときは、前の実行が終わってから20分ほど空けてください。前の回の障害がダッシュボードに映り込みます。

### 注意

- 監視ルールの通知は `skip_default = true` でこの PoC の通知グループにだけ流れます。既存の通知チャンネルには届きません。
- `ephemeral-001`〜`003` と同じ `urlPath` のダッシュボードがすでにあると、`terraform apply` が 409 で失敗します。既存のものを消すか、`terraform import` で取り込んでください。
- エージェントが書き換えたダッシュボードの内容は `ignore_changes = all` で Terraform の管理外です。
