terraform {
  required_version = ">= 1.9"
  required_providers {
    mackerel = {
      source  = "mackerelio-labs/mackerel"
      version = "~> 0.14.0"
    }
  }
}

provider "mackerel" {}

variable "webhook_url" {
  description = "URL that Mackerel posts alert webhooks to, including basic auth credentials (https://user:password@host/webhook). Pass it via TF_VAR_webhook_url."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^https://[^:@/]+:[^@/]+@[^/@]+/webhook$", var.webhook_url))
    error_message = "webhook_url must look like https://user:password@host/webhook."
  }
}

resource "mackerel_service" "demo" {
  name = "ephemeral-dashboard-demo"
  memo = "PoC for Ephemeral Dashboard. Metrics are posted by src/bench.ts."
}

resource "mackerel_monitor" "bench_latency" {
  name                  = "ephemeral-dashboard-demo: /work p95 latency is high"
  notification_interval = 0
  memo                  = <<-EOT
    # ランブック: /work のレイテンシ悪化

    ## 原因の見分け方
    ログ（query_bench_logs）を平常時と比べ、/work の total_ms が何に食われているかを見る。

    | 原因 | ログに出るもの |
    |---|---|
    | トラフィック急増 | /work の requests と clients の数、max_in_flight が平常時より大きく増えている。dependency_ms は平常どおりで compute_ms が伸びている |
    | 依存先の遅延 | /work の dependency_ms が大きく伸び、total_ms の大半を占めている。compute_ms は平常どおり。requests は減り、clients の数は平常どおり |
    | 重いバッチの割り込み | /export のリクエストが現れている（clients に batch-export-* がいる）。/work の compute_ms が伸び、/work の requests は減っているが、/work の clients（web-*）の数と dependency_ms は平常どおり |

    ## 原因ごとのダッシュボード構成
    どの原因でも、先頭の markdown の次に bench.work_latency.p50 / p95 / p99 を重ねたグラフを置き、critical の閾値に参照線を引く。その後に次を並べる。

    - トラフィック急増: bench.requests.work、bench.clients.web、bench.in_flight.max を並べ、レイテンシの悪化と負荷の増加が同じ時刻に始まっていることを示す
    - 依存先の遅延: bench.dependency_latency.p95 と bench.compute_time.work_p95 を1つのグラフに重ね、遅さが依存先の待ち時間から来ていることを示す。bench.requests.work も置き、負荷は増えていないことを示す
    - 重いバッチの割り込み: bench.requests.export と bench.clients.export を並べ、バッチが動き始めた時刻を示す。bench.compute_time.work_p95 と bench.compute_time.export_p95 を並べ、/work が計算資源を奪われていることを示す
  EOT

  service_metric {
    service  = mackerel_service.demo.name
    metric   = "bench.work_latency.p95"
    operator = ">"
    warning  = 100
    critical = 200
    duration = 1
  }
}

resource "mackerel_channel" "webhook_server" {
  name = "ephemeral-dashboard-demo: webhook server"

  webhook {
    url    = var.webhook_url
    events = ["alert"]
  }
}

resource "mackerel_notification_group" "latency_alert_to_webhook_server" {
  name                         = "ephemeral-dashboard-demo: latency alert to webhook server"
  notification_level           = "all"
  child_notification_group_ids = []
  child_channel_ids            = [mackerel_channel.webhook_server.id]

  monitor {
    id           = mackerel_monitor.bench_latency.id
    skip_default = true
  }
}

resource "mackerel_dashboard" "ephemeral_slot" {
  for_each = toset(["ephemeral-001", "ephemeral-002", "ephemeral-003"])

  title    = "${each.key} (free)"
  memo     = "Ephemeral Dashboard slot. The agent rewrites the least recently updated slot for each new alert."
  url_path = each.key

  markdown {
    title    = "free slot"
    markdown = "This slot is waiting for the next alert."
    layout {
      x      = 0
      y      = 0
      width  = 24
      height = 4
    }
  }

  lifecycle {
    ignore_changes = all
  }
}
