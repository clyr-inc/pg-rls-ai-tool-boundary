# pg-rls-ai-tool-boundary

生成AIエージェントやMCP（Model Context Protocol）ツールサーバーを既存の業務データベース（PostgreSQL 16）へ接続する際の**権限境界（Row-Level Security）・コネクションプール分離（`SET LOCAL`）・人間承認キュー（2段階更新）**を検証・実測するための再現リポジトリです。

株式会社CLYRの技術検証記事「[生成AIを既存の業務DBにつなぐときの権限境界と承認設計 — PostgreSQL 16のRLSと100万件実測](https://www.clyr.co.jp/posts/ai-agent-database-rls-approval-boundary)」の検証コード一式を収録しています。

## 検証する問い

1. **どのデータを渡すか・誰の権限で処理するか**
   - AIワーカー共通の読み取りロール＋アプリ側 `WHERE` 句頼み（方式A）で起きるフィルタ漏れ・ID指定参照時の他部門データ露出を、PostgreSQLのRLS（`ENABLE` / `FORCE ROW LEVEL SECURITY`）＋トランザクションスコープの `SET LOCAL`（`set_config(..., true)`）でどこまで防げるか。
   - コネクションプールを維持したまま100万件（20部門×5万件）のテーブルに対してリクエスト単位の `SET LOCAL` ＋ RLS を適用した際、応答時間と並列スループットにどの程度の差が出るか。また、RLSポリシーの書き方によって性能が崩れる条件は何か。
2. **どこで人が確認するか**
   - AIツール用DBロール（`ai_rls_agent`）から本番テーブルへの `INSERT` / `UPDATE` / `DELETE` 権限を剥奪し、変更系操作を承認待ちテーブル（`action_proposals`）への `pending` 起票のみに制限したうえで、人間の承認ロール（`human_approver`）が反映する2段階構成でどこまで不正更新を抑止できるか。

## 必要環境

- Docker（`postgres:16` コンテナを `127.0.0.1:55499` で起動します）
- Node.js 20 以上

## 再現手順（ワンコマンド実行）

```bash
docker compose up -d --wait
npm install
npm run verify
```

完了後、コンテナを破棄する場合は以下を実行してください。

```bash
docker compose down -v
```

### 個別実行スクリプト

- `npm run setup` — 4種類のDBロール作成、合成データ100万件（`tickets_baseline` / `tickets_rls_initplan` / `tickets_rls_volatile`）の投入、インデックス作成、`VACUUM ANALYZE`
- `npm run test:boundaries` — 7項目の権限境界・リーク防止・承認キュー検証（`results/boundary-verification.json` に出力）
- `npm run bench` — `EXPLAIN (ANALYZE, BUFFERS)` の取得と、単発レイテンシ（p50 / p95）・16並列スループット計測（`results/latest-benchmark.json` に出力）

## 収録ファイル構成

- `docker-compose.yml` — PostgreSQL 16 検証用コンテナ定義
- `sql/01_schema_and_roles.sql` — ロール分離（`app_owner` / `ai_shared_reader` / `ai_rls_agent` / `human_approver`）、RLSポリシー、複合外部キー付き承認キュー `action_proposals`、100万件データ生成SQL
- `src/db.mjs` — ロール別コネクションプールと `SET LOCAL` トランザクションラッパー（`withDeptContext`）
- `src/verify-boundaries.mjs` — 権限境界テスト（`B01`〜`B07`）
- `src/benchmark-rls.mjs` — 3種類のクエリパターン×3構成のベンチマーク計測
- `results/` — 直近の検証・計測結果JSON

## 実測サマリ（Apple Silicon / Docker / PostgreSQL 16.16 / 100万件・20部門）

### 1. 権限境界テスト結果（`B01`〜`B07`）

| ID | 検証シナリオ | 結果 |
|---|---|---|
| `B01` | ID指定クエリで `WHERE dept_id` が漏れた場合（共通ロールは他部門行が露出、RLSロールは0件遮断） | PASS |
| `B02` | `SET LOCAL` コンテキスト未設定時のフェイルクローズ（全件露出せず0件） | PASS |
| `B03` | コネクションプール返却時の変数残留（セッション `SET` はリーク発生、`SET LOCAL` は `COMMIT` 後に0件リセット） | PASS |
| `B04` | テーブルオーナー接続のRLS素通り確認（非オーナーロール分離＋`FORCE ROW LEVEL SECURITY` で遮断） | PASS |
| `B05` | AIロールからの本番業務テーブル直接 `UPDATE` 試行（PostgreSQL権限エラー `42501` で拒否） | PASS |
| `B06` | AIロールによる `approved` 自己承認起票（`WITH CHECK` 違反 `42501`）および他部門チケット指定起票（複合FK違反 `23503`） | PASS |
| `B07` | AIロールによる `pending` 起票 → 人間の承認者ロールによるトランザクション承認・本番反映 | PASS |

### 2. 100万件ベンチマーク結果（16コネクションプール）

| クエリ内容 | A. RLSなし（アプリ側 `WHERE`） | B. RLS推奨（InitPlan + `SET LOCAL`） | C. RLS非推奨（`STABLE` 省略PL/pgSQL関数） |
|---|---:|---:|---:|
| 部門内の最新オープン案件20件取得（p50 / 16並列） | 0.41 ms / 22,098 req/s | **1.22 ms / 5,988 req/s** | 84.80 ms / 36 req/s |
| 案件ID指定の単一参照（p50 / 16並列） | 0.37 ms / 19,055 req/s | **1.33 ms / 6,001 req/s** | - |
| 部門内5万件のステータス別集計（p50 / 16並列） | 20.24 ms / 500 req/s | **21.74 ms / 474 req/s** | 318.28 ms / 5 req/s |

## ライセンス

MIT License (Copyright (c) 2026 CLYR Inc.)
