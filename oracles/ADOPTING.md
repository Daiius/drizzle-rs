# Rust のコードを TanStack Oracles で検査する手順

TanStack Oracles（`@tanstack/oracles`）は TypeScript のテスト道具で、gap check（`oracle-gaps`）も TypeScript のコードしか改変しません。この文書は、**law と model は TypeScript に置いたまま、Rust のコードを判定させ、Rust のコードに改変（mutant）を当てて gap を数える**ための手順です。

実例は 2 つあります。

| 実例 | 場所 | 橋の形 |
|---|---|---|
| sacabambaspis-paradise（図鑑のマージ・顔の生成・seseraki の受け口） | 枝 `try/rust-oracle-bridge`、`core/rust/` | WASM と常駐 native（純粋な関数） |
| Toasty の `on_delete` | fork（Daiius/toasty）の枝 `sekirei/oracle-on-delete`、`oracles/` | 常駐 native の harness（DB を 2 種類） |

以下では、Toasty の `oracles/` を写す前提で書きます。部品はそこから持ってきます。

## 1. 仕組みの全体

```mermaid
flowchart LR
  subgraph TS["TypeScript（oracles/src）"]
    L[law と model] --> P[oracleProperty]
    P --> B[橋: harness.ts]
  end
  B -- "1 行 1 JSON（stdin）" --> H
  subgraph RS["Rust（oracles/harness）"]
    H[harness] --> C[対象の crate]
    C -. "feature schemata" .-> S[schemata ランタイム]
  end
  H -- "1 行 1 JSON（stdout）" --> B
  G[scripts/schemata-gaps.ts] -- "SCHEMATA_ACTIVE=n で起動" --> H
  G -- "vitest を改変ごとに実行" --> P
```

- **oracle（TS）**: law・model・履歴の文法・check。Rust の型は知らず、JSON だけを見ます。
- **橋**: TS から Rust を呼ぶ部分です。2 つの形があります。
  - **WASM**: 入出力が値だけの純粋な関数に向きます（sacapis）。
  - **常駐 native の harness**: DB・ファイル・状態を扱うコードに向きます（Toasty）。子プロセスを 1 つ常駐させ、要求を 1 行ずつ送ります。
- **gap check（mutant schemata）**: 対象の関数に属性マクロを付け、**すべての改変を 1 回のビルドに入れて**おきます。実行時に環境変数で 1 つを選びます。改変ごとに再ビルドしないので、66 改変を 4 並列で約 4 分で回せました。

## 2. 手順

### 2.0 前提

- Node（pnpm）、Rust のツールチェイン、対象が DB を使うなら docker の DB。
- 対象のリポジトリは fork して、fork の枝で作業します。本家に参照（`#番号` や `@名前`）が付くものは書きません。

### 2.1 対象と law を決める（コードを書く前）

1. 対象の公開 API を、小さな Rust のプログラム（probe）で呼び、出力を確かめます。文書の約束と実際の挙動を突き合わせます。
2. law を「For every …」の 1 文で書き、根拠（文書・テスト・所有者の判断）を添えます。**承認された law だけを作ります。**
3. 文書に無い境目は、law ではなく限界として書きます（Toasty の `set_default` の既定の親が無い場合など）。

### 2.2 `oracles/` を作る

Toasty の `oracles/` から、次をそのまま写します。

| ファイル | 書き換える所 |
|---|---|
| `package.json` | `name`、`harness` スクリプトの manifest のパス |
| `tsconfig.json`、`eslint.config.js`（`oracles` の recommended）、`.gitignore` | なし |
| `vitest.config.ts` | なし。DB を使うのでタイムアウトは 600 秒にしてある |

依存は `@tanstack/oracles`、`eslint-plugin-oracles`、`fast-check`、`vitest`、`typescript`、`tsx`、`eslint` です。

### 2.3 harness を書く（`oracles/harness/`）

- **独立した Cargo の workspace にします**（`Cargo.toml` に空の `[workspace]`）。対象の workspace の members に入れないので、本体のビルドや CI に影響しません。対象の crate は `path` で依存します。
- **プロトコル**: stdin から 1 行の JSON（1 つの履歴）を読み、stdout に 1 行の JSON（各手順の結果と、観測した状態のすべて）を返します。
- **結果は種類に正規化します**。誤りの文面はそのまま返さず、`ok` / `fk` / `error: connection lost` のような種類にします。文面には時刻・worker 名・接続の番号が入り、determinism の検査（同じ履歴を 2 回回す）を壊すためです。
- **履歴ごとに状態を初期化します**。SQLite はインメモリの DB を要求ごとに作り直します。PostgreSQL は harness が専用の DB（`<名前>_<pid>`）を作り、要求ごとに TRUNCATE し、終了時に消します。`DROP DATABASE` と `CREATE DATABASE` は別々の文として送ります（トランザクションの中では送れないため）。
- **対象が panic したら、その後の手順は実行せず記録だけにします**。panic 後の読み出しはタイミングで結果が変わり、determinism の検査が落ちます。
- 1 つの履歴に上限時間を付けます（橋の側で 60 秒）。

### 2.4 橋を書く（`oracles/src/harness.ts`）

Toasty の `src/harness.ts` を写し、次を書き換えます。

- 実行ファイルのパス
- 環境変数の名前（`TOASTY_ORACLE_HARNESS`、`TOASTY_ORACLE_PG`）
- 要求と答えの型

`run(...)` で 1 行送って 1 行待ち、`close()` で子プロセスを止める、という形はそのまま使えます。

### 2.5 model と oracle を書く

- model は「利用者が頼る規則」を書きます。対象のアルゴリズムを写しません。
- `owns` には **橋のファイル**（`src/harness.ts`）を書きます。`oracle-gaps` は TS しか改変できないためです。Rust の gap は 2.7 の仕組みで数えます。
- law ごとに calibration（check が拒むべき誤った答え）を 1 つ付けます。
- 生成する履歴とは別に、各状態に確実に届く constructed history を用意します。
- DB が 2 種類あるなら、driver が両方の答えを観測し、「model と一致する」law と「2 つが互いに一致する」law を分けます。

### 2.6 割合を測るスクリプト（`scripts/measure.ts`）

Toasty の `scripts/measure.ts` を写し、文法の import を差し替えます。生成した N 件の履歴のうち、law を破るものの割合を、壊れ方の種類ごとに出します。不具合は「破った規則」と「この割合」で報告します。

### 2.7 schemata で Rust のコードに改変を当てる

1. **部品を写す**: `oracles/schemata/`（ランタイム）と `oracles/schemata-macro/`（属性マクロ、syn 2）を、そのまま写します。
2. **対象の crate に feature を足す**。既定では無効にし、release に入らないようにします。

   ```toml
   [features]
   schemata = ["dep:schemata", "dep:schemata-macro"]

   [dependencies]
   schemata = { path = "../oracles/schemata", optional = true }
   schemata-macro = { path = "../oracles/schemata-macro", optional = true }
   ```

3. **対象の関数に属性を付ける**。feature が無効なら何も変わりません。

   ```rust
   #[cfg_attr(feature = "schemata", schemata_macro::mutate("Type::method"))]
   fn method(&self, ..) -> .. { .. }
   ```

   - 使える場所: 自由関数と impl の中のメソッド（`async` も可）。trait の既定実装には未対応です。
   - 引数の文字列は、改変の一覧に出る名前です。impl のメソッドは `Type::method` にします。
   - 改変の種類: 論理・比較・境界・算術の演算子、`!` の除去、`Option` と数量子（`is_some_and`↔`is_none_or`、`all`↔`any`）、`min`↔`max`、真偽値の定数、`if` の条件の固定、呼び出しの文の削除。
   - 副作用のある式は「遅延」形になります（片方だけを実行する）。この形では「値が変わったか（感染）」を記録できません。
   - let-chain（`if let .. && ..`）は書き換えません。
4. **harness に feature をつなぐ**: `schemata = ["dep:schemata", "<対象>/schemata"]`。Toasty の `harness/src/main.rs` の次の部分を写します。
   - 起動時に `SCHEMATA_ACTIVE`（改変の番号）と `SCHEMATA_BUDGET`（1 要求で通ってよい改変箇所の数）を読む。
   - 要求ごとに `begin_call()` と `end_call()` を呼ぶ。
   - 終了時に `SCHEMATA_RECORD` に到達と感染の記録を追記する。
5. **まとめ役のスクリプトを写す**（`scripts/schemata-gaps.ts`）。書き換えるのは先頭の定数だけです。
   - `BINARY`: harness の実行ファイル名
   - `ORACLE`: oracle のファイル
   - `PROPERTIES`: 判定に使う property の名前の正規表現。**改変なしで落ちる law は判定に使いません**（落ちている law は何も判定しない）。
   - 橋に渡す環境変数の名前
6. 実行: `pnpm exec tsx scripts/schemata-gaps.ts --jobs 4`。ビルド時に改変の一覧が `SCHEMATA_TABLE_DIR` に JSON で書き出され、まず改変なしの基準の実行、続いて改変ごとの実行が行われます。報告は `harness/target/schemata-build/runs/<時刻>/summary.md` に出ます。

### 2.8 結果の読み方

| 結果 | 意味 | 次にすること |
|---|---|---|
| killed | どれかの law が落ちた | なし |
| killed (budget) | 改変が無限ループになり、仕事量の上限で止まった | 改変が仕事量を変えただけで、観測は変わっていない可能性がある。内訳を見る |
| gap | 到達し、値も変わったのに、どの law も落ちない | 履歴か check を広げる。広げられなければ、law の外の設計の問いとして報告する |
| not infected | 到達したが、どの履歴でも値が変わらなかった | 値を変える状態を履歴に足す。届かない分岐かもしれない |
| not reached | どの履歴も到達しない | 到達する状態を履歴に足す |

gap を「等価な改変」と呼んで片付けることはしません。

## 3. 今回踏んだ落とし穴

- **誤りの文面をそのまま記録すると、determinism の検査が落ちる。** 種類に正規化します。
- **panic の後の読み出しは、毎回違う結果になる。** 以降の手順は実行せず、記録だけにします。
- **JSON の比較でキーの順序が効いてしまう。** 比べる前に正規化した文字列にします（`measure.ts` の canonical）。
- **改変の一覧の JSON に制御文字が入って壊れた。** マクロ側で `\uXXXX` に逃がしています（写せば直っている）。
- **`rustfmt` が入っていないツールチェインがある。** stable の rustfmt を `--edition 2024` で直接呼びます。
- **tsx をリポジトリの外から呼ぶと依存を解決できない。** スクリプトは `oracles/` の中で実行します。

- **マクロが生成した式は括弧で包む。** 生成した `{ .. }` や `if` が文の先頭に来ると、`{ .. } || x` がブロックとクロージャに分かれて読まれる（drizzle-rs で踏んで直した。写すなら直した版を使う）。
- **改変を複数の crate に当てるときは、キーに crate 名を入れる。** 改変の番号は「キーのハッシュ」と関数の中の連番から作る。
- **改変なしで落ちるテストは、判定から外す。** 落ちている law は何も判定しない。まとめ役は、最初の基準の実行で落ちたテストを集めて、名前で外す。random seed のテストも判定に使わない（実行ごとに履歴が変わり、既知の不具合を偶然引くことがある）。
- **random seed は捨てない。** fixed seed では届かない食い違いを、random seed が拾うことがある（drizzle-rs の TEXT の型名）。拾ったら、構成した履歴にして残す。
- **let-chain の中の条件は改変されない。** `if x && let Ok(..) = ..` の `x` は書き換わらないので、対になる処理の片側だけが改変される（drizzle-rs の外部キーの停止と復元）。
- **probe のビルド先を tmpfs に置かない。** `target/` は数 GB になり、`/tmp` を埋めてリンカが Bus error で落ちた。
- **改変を当てるプロセスには、メモリの上限を付ける。** 改変によっては、テストが際限なくメモリを確保し続ける。時間の上限（120 秒）に達する前にホストのメモリと swap を使い切り、OOM killer が別の作業のセッションまで落とした（drizzle-rs の上流のテストで 2 回）。oracle 側の検査は、手順の数の上限（work budget）で止まる。上流のテストはそれを持たないので、バイナリごとに `systemd-run --user --scope -p MemoryMax=… -p MemorySwapMax=0` の中で動かす。
- **検査用のビルドでは、デバッグ情報と incremental を切る。** 大きさの大半はこの 2 つで、改変の多さではない。drizzle-rs の上流のテストを `debug = true` でビルドすると 8.5 GB になり、バイナリ 1 本 263 MB のうち約 200 MB がデバッグ情報だった。判定は終了コードしか見ないので、harness は行番号だけ（`line-tables-only`）、上流のテストは `CARGO_PROFILE_TEST_DEBUG=0` でビルドする。overflow-checks は残るので、改変の挙動は変わらない。
- **比べる相手を、検査対象のコードだけで作らない。** 「`cur` から新しく作った DB」と比べるだけだと、両方を同じように壊す改変（drizzle-rs では index をすべて落とす改変）が通る。model が予想した構造（表・列・制約・index・外部キー）とも比べる。
- **`--bail=1` の実行で、失敗が JSON の報告に載らないことがある。** 残りは `pending` になり、`success` は true のまま。まとめ役は、失敗がないのに `pending` が残った実行を `--bail` なしでやり直す（drizzle-rs で 220 回中 3 回。Toasty と #108 のまとめ役も同じ作りなので、gap の数が多めに出ていた可能性がある）。
- **trace に時刻を入れない。** 同じ履歴の trace が実行ごとに変わり、determinism の検査が落ちる。`CURRENT_TIMESTAMP` のような値は、driver の中で「要求の時間窓に入っているか」を確かめて記号に置き換え、時刻そのものは観測しない。
- **law を決める前に、原典があれば読む。** drizzle-rs は drizzle-kit に合わせることを目的にしている。原典（drizzle-kit 1.x の push）を読んだら、先に決めた law（値がすべて NULL の列も拒む）が原典と食い違っていた。

## 4. drizzle-rs への当てはめ

実際に作ったものは [README.md](README.md)、`src/push.oracle.test.ts`、`src/migrate.oracle.test.ts` にあり、結果は [RESULTS.md](RESULTS.md) にあります。以下は着手前の案です。

- 対象: `drizzle-migrations` の差分生成
  - `sqlite::compute_migration(prev: &SQLiteDDL, cur: &SQLiteDDL) -> MigrationDiff`
  - PostgreSQL 側の同等の関数
- law の候補（根拠はこれから文書と既存のテストで確かめる）
  - **往復**: すべての DDL の組 (prev, cur) について、空の DB に prev を作り、`compute_migration(prev, cur)` の SQL を当ててから introspect すると、cur と一致する。
  - **データの保持**: 名前も型も変わらない列の値は、差分を当てた後も残る（SQLite のテーブル作り直しの経路を含む）。
  - **方言の一致**: 同じ論理スキーマの変更について、SQLite と PostgreSQL で残る列・制約が同じになる（範囲は要相談）。
- 橋: 常駐 native の harness。drizzle-rs の dev 依存にある同期の `rusqlite` と `postgres` で足りるので、tokio は要りません。
- schemata の対象: `migrations/src/sqlite/diff.rs`、`statements.rs`、`rebuild_data.rs`、PostgreSQL の `diff.rs`、`statements.rs`。

## 付録: Rust だけで済ませるときの道具（2026-12-12 に調べた）

turtles だけは README を読んだだけで、動かしていません。ほかの 2 つは下の「実測」のとおり動かしました。

| 道具 | 何をするか | この仕組みとの違い |
|---|---|---|
| [Orckales](https://github.com/tunnckoCoreHQ/orckales)（0.1.1） | TanStack Oracles を Rust に移したもの。law・model・driver・check・calibration を Rust で書き、`cargo orckales gaps` で死角を探す | model も proptest も Rust。改変は cargo-mutants なので、1 件ごとにビルドする。「通ったが値が変わらない」（not infected）の区別は無い |
| [cargo-schemata](https://github.com/t09tanaka/cargo-schemata)（0.8.0） | 全部の改変を 1 回のビルドに埋め込む。`#[mutate]` を付けなくてよい | 判定は `cargo test`。law ごとの判定は無い |
| [turtles](https://github.com/Turbolet85/turtles)（0.3.0） | 同上。届いたテストだけを流し、結果をキャッシュする | 同上 |

- 新しく始めるリポジトリで、model も Rust で書いてよいなら、まず Orckales を試す。
- この仕組みが向くのは、1 つの law を TypeScript と Rust の両方に当てたいときと、改変が多くて 1 件ごとのビルドを待てないとき。

### 実測（2026-12-12、枝 `oracles/try-rust-tools`）

Orckales で書いた oracle 1 つ（`core/tests/select_head_oracle.rs`、`ends_select_head` と `write_select_columns`）を、両方の道具に掛けました。改変はどちらも cargo-mutants 27.1.0 の定義です。

| 道具 | 改変 | 生き残り | 最初のビルドからの時間 |
|---|---|---|---|
| この仕組みの schemata（同じテストのバイナリを直接回す） | 24 | 6 | 5.3 秒（ビルド 4.7 秒、実行 0.6 秒） |
| cargo-schemata | 45 | 3 | 4.9 秒（ビルド 4.3 秒、実行 0.3 秒） |
| Orckales（改変ごとにビルド） | 54（呼び出し先の 9 件を含む） | 4（cargo-schemata と同じ 3 件と、呼び出し先の 1 件） | 57〜59 秒 |

どれも 1 job、依存は取得済みで、2〜3 回測った値です。速さは schemata どうしでほぼ同じです。改変の種類は違います。cargo-schemata には match の腕の削除があり、この仕組みには条件を true・false に固定する改変があります。

改変ごとにビルドする方式の費用は、組み立てるバイナリで決まります（`core` の 1 行を変えた後の再ビルド、rustc 1.100.1）。

| 組み立てるもの | 1 回の再ビルド |
|---|---|
| harness（SQLite と PostgreSQL） | 1.3 秒（LLD を外すと 2.3 秒、差分コンパイルを切ると 3.2 秒） |
| drizzle の SQLite のテスト全体 | 12〜13 秒 |

cargo-schemata は、`--workspace` を付けると `core` を壊して `drizzle` のテストで判定できます（45 件で 71 秒、うちビルド 61 秒。最初の 1 回だけの値）。
