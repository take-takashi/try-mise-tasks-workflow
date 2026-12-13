# MDW: mise dev workflows

MDWは、miseのファイルタスクを公開入口にして、組み合わせ可能なワークフローの部品を実行する基盤のPoCです。セキュリティ、アーキテクチャ・運用、品質の3つの観点から並列にコードレビューする機能を備えています。Node.jsの標準機能（`.mts`の無設定実行と`import.meta.main`）を使います。

`.mise/tasks/mdw/`フォルダーを別のプロジェクトの`.mise/tasks/`にコピーし、`mise run mdw:init`を実行するだけで使い始められます（`.mise/conf.d/mdw.toml`・`.mdw/.gitignore`・`.mdw/models.env`の配置と環境診断を行い、コピー先の`mise.toml`や`AGENTS.md`は書き換えません）。コピー先ではNode.js（v22.18.0以降の22系LTS、またはv24.2.0以降）、Git、利用するCLIを実行できるようにし、macOSとLinuxではタスクファイルに実行権限を付けてください（コピー先プロジェクトのNode.jsバージョン管理には介入しません）。生成される`.reviews/`と`.worktree/`には、作成時に自身を含めて無視する`.gitignore`を自動生成するため、コピー先のルート`.gitignore`を編集する必要はありません。

## AI に使い方を読ませる

AI 向けの入口は [MDWの使い方とワークフロー](.mise/tasks/mdw/README.md) です。「このガイドを読んでから作業して」と依頼すると、自然言語の指示から intent の記録、インタビュー、レビュー、worktree の作成などを選ぶための手順が分かります。ガイドは `.mise/tasks/mdw/` と一緒に別のプロジェクトへコピーできます。継続して使う場合は、対象プロジェクトの AI 向け指示にガイドへの参照を追加してください。生成される `AGENTS.md` では、その生成元に追加します。

## Intent: 現在の会話から方針を記録する

「今の共通化する方式、intent に入れておいて」のように AI へ依頼できます。ガイドを読んだ AI は、次のタスクから共通の更新手順を取得し、現在の会話を使って `docs/intent.md` を編集します。

```sh
mise run mdw:intent
```

このタスクは更新手順を出力します。別の AI を起動せず、ファイルの読み書きも行いません。出力を受け取った AI が既存の intent と会話を照合し、本人からの明確な記録依頼であれば再承認を求めずに更新します。意味が複数ある場合や、既存の方針との矛盾が解消されていない場合は、一問確認します。AI CLI のインストールと認証は不要です。端末で実行しただけでは保存されないため、出力を現在の会話を持つ AI に読ませてください。

更新ルールは [intent の共通更新手順](.mise/tasks/mdw/prompts/intent.md) にまとめています。`mdw:interview` も同じ手順をプロンプトに取り込みます。

## 事前準備

- mise、Git、利用する Codex CLI・Claude Code CLI・Antigravity CLI（`agy` v1.1.27 以上）のいずれかをインストールし、各 CLI でログインしてください。`agy` で `--output-format json`、`--json-schema`、`--disable-slash-commands`、`denied_actions` が使えない場合は `agy update` で更新してください。
- `mise install`で本リポジトリの開発・テスト用のNode.js 24とBiomeの最新版を用意してください（別リポジトリへコピーして使う場合の動作要件は Node.js v22.18.0 以降または v24.2.0 以降です）。初回はmiseによるプロジェクト設定の信頼確認が表示される場合があります。
- レビュー対象の変更をコミットしてください。既定では`main`と`HEAD`の共通祖先から`HEAD`までのコミット済みの変更を対象とし、未コミットの変更を含めないよう各CLIへ依頼します。
- AIのサービスへ差分が送信されるため、送信してよい内容かを確認してください。

## 実行

```text
mise tasks ls --json
mise run mdw:review --help
mise run mdw:review
mise run mdw:review --base origin/main --head HEAD
mise run mdw:review --base origin/main --head HEAD --incremental
mise run mdw:review --base origin/main --head HEAD --roles security,quality
mise run mdw:review --since <前回コミットSHA> --head HEAD
```

`mdw:review`は、対象コミットの固定、設定と認証の確認、セキュリティ（OWASP ベース）・アーキテクチャ・運用・品質（テスト妥当性を含む）の並列レビュー、結果の集約を行い、`.reviews/merged.json`を作成します。`--roles <csv>` で実行する観点を絞り込め、2 回目以降の再レビューでは `--incremental`（前回の `.reviews/merged.json` の `head_commit` からの増分差分）や `--since <ref>` で増分差分だけをレビューできます（`rebase` 等で起点コミットが `HEAD` の祖先でない場合は明示的にエラーを返します）。また、`prepare` 時に unified diff（上限は環境変数 `MDW_REVIEW_DIFF_MAX_BYTES`、既定 `65536` バイト、`0` で無効）を `.reviews/diff.txt` へ事前保存して全観点へ共有し、不要な `git diff` 往復を減らします。`mdw:review:prepare`、`mdw:review:security`、`mdw:review:architecture`、`mdw:review:quality`も同じ`--base`と`--head`を受け付けます。個別のレビューでは対象の準備と該当観点の認証の確認を行ってから、その観点だけを実行します。レビュープロンプトは `.mise/tasks/mdw/prompts/review/`（共通の `base.md` と観点別の `security.md` / `architecture.md` / `quality.md`）に外出ししており、プレフィックスキャッシュを活かすため「共通ルール（静的）→ 観点別ルール（静的）→ 対象コミット・変更ファイル一覧・共有差分（動的）」の順で組み立てます。同じ作業ディレクトリーで複数のレビューを同時に実行しないでください。

旧`awf:*`タスクは`mdw:*`へ統合しました。たとえば、`awf:review`は`mdw:review`に、`awf:check`は`mdw:check`に変更してください。

レビューの流れは `.mise/tasks/mdw/review.mts` の `run()` に記述しています。別のワークフローからは、`.mise/tasks/mdw/_lib/review.mts`の`run()`を相対パスでimportして呼び出せます。`run()`は集約結果をオブジェクトとして返し、ファイルへの保存も行います。`run({ baseRef, headRef })`でレビュー対象を指定でき、対象の固定だけが必要な場合は`prepare()`を呼び出せます。

`mise run mdw:check`では、レビューで利用するCLIの設定と認証だけを確認できます。モデルを実際に利用できるかどうかは、レビュー実行時に各CLIが判断します。

出力先とレビュー対象は、`mise run mdw:review`を実行した場所のGit worktreeのルートです。worktreeのサブフォルダーから実行しても、そのworktree内の`.reviews/`に出力します。

`--base`にはPRのベースとなるブランチまたはコミットを、`--head`にはレビュー対象のブランチまたはコミットを指定できます。既定値はそれぞれ`main`と`HEAD`です。ベースとヘッドの共通祖先からヘッドまでを比較するため、PRのベースブランチに合わせて`origin/main`などを指定してください。必要なコミット履歴がローカルにない場合は、あらかじめ取得してください。レビュー用CLIのタイムアウトは`MDW_REVIEW_TIMEOUT_SECONDS`で秒単位に変更できます（既定値は600秒。役割ごとのタイムアウト設定は後述の「プロバイダーとモデルの設定」を参照）。実行前に以前の成果物を削除するため、レビューが失敗した場合、以前の`merged.json`は残りません。レビュー結果には機密情報が含まれる可能性があります。

## Interview: 対話から intent を作る

`mdw:interview` は、壁打ちや雑談を通じてプロジェクトの思想や目指す姿を言葉にする、対話型のワークフローです。Codex CLI、Claude Code CLI、または Antigravity CLI（`agy`）にプロンプトを渡し、会話から見えてきた判断基準を `docs/intent.md` にまとめるよう依頼します。端末で実行してください。

```sh
mise run mdw:interview
```

AI は既存の `docs/intent.md`、`README.md`、リポジトリの構成などを軽く見たうえで、丸投げの質問を避けて具体的な切り口から会話を始めます。会話中は仮説や対比、たとえ話をフックにしながら壁打ちを広げ、話題が一区切りついたときや終了時に要点を整理し、本人の合意を得て `docs/intent.md` へ反映します。途中で明示的に記録を依頼された場合はその場で反映します。会話ログやセッションの要約はプロジェクトに作成しません。AI CLI 自身の会話履歴は、その CLI の設定に従います。

intent には、目指すこと、大切にすることとその理由、状況に応じた判断基準、まだ決まっていないことを記載します。未確認の解釈を方針として保存したり、希望を禁止事項へ強めたりしないように指示しています。会話の進め方は [インタビュープロンプト](.mise/tasks/mdw/prompts/interview.md)、記録のルールは [intent の共通更新手順](.mise/tasks/mdw/prompts/intent.md) で調整できます。記録の正しさや保存は AI が実行するため、実際の差分も確認してください。

既存の AI チャットで使う場合は、プロンプトだけを取得して渡せます。プロンプトの出力では AI CLI のインストールや認証は不要で、intent も作成・変更しません。対象の worktree で会話を進めるようにしてください。

```sh
mise run mdw:interview --prompt
```

実行場所が属する worktree のルートで AI CLI を起動するため、サブフォルダーから実行しても intent の相対パスは変わりません。ファイルを変更する場合は、対象プロジェクトの作業用 worktree の規約に従います。このプロジェクトでは作業用 worktree で実行してください。

AI の設定は `MDW_INTERVIEW_PROVIDER`、`MDW_INTERVIEW_MODEL`、`MDW_INTERVIEW_EFFORT`、`MDW_INTERVIEW_BILLING` を使い、未指定の項目には対応する `MDW_DEFAULT_*` を使います。モデルを未指定にすると `--model` を渡さず各 AI CLI の既定モデルを使います。`MDW_DEFAULT_MODEL` を指定している状態で別のプロバイダーへ切り替える場合は、対応するモデルも併せて指定してください。起動前に共通の `AgentClient` で設定と CLI の場所を検証し、指定された課金方式と認証状態が一致することを確認します（`agy` の場合は `agy models` による疎通確認を行い、課金先・アカウントは `agy` CLI のログイン設定に従います）。権限の確認には、対話型 CLI の通常の仕組みを使います。Codex は `workspace-write` と `on-request` で起動し、Claude と `agy` の権限設定は各 CLI に従います。`agy` の対話起動には `--prompt-interactive` を使います。

intent は、後の AI が設計・実装・提案に迷ったときの判断材料です。対象プロジェクトの AI 向け指示には「`docs/intent.md` が存在する場合は、判断の前に読み、明示された要件や上位の指示を優先する。適用する条件が不明な場合は本人に確認する」と記載してください。生成される `AGENTS.md` を使う場合は、その生成元へ追記してください。このタスクは `AGENTS.md` を変更しません。

代替 CLI を使ってプロンプトの受け渡しと起動を検証しています。実際の AI との対話、質問の深さ、intent の更新品質は試用時の確認項目です。

## Issue: 壁打ちから GitHub Issue を作る

`mdw:issue:new` は、壁打ちを通じて要件・設計方針・テスト観点（testent：正常系・異常系・権限・境界値・障害）を詰め、本人の合意を得てから GitHub Issue を作成する対話型のワークフローです。テーマを引数で渡して始めることもできます。

```sh
mise run mdw:issue:new
mise run mdw:issue:new "agy プロバイダーを追加したい"
```

既存の AI チャットでそのまま壁打ちする場合は、`--prompt` でプロンプトだけを取得できます。プロンプトの出力では AI CLI のインストールや認証は不要で、ファイルや GitHub への書き込みも行いません。

```sh
mise run mdw:issue:new --prompt
mise run mdw:issue:new --prompt "agy プロバイダーを追加したい"
```

AI の設定は `MDW_ISSUE_PROVIDER`、`MDW_ISSUE_MODEL`、`MDW_ISSUE_EFFORT`、`MDW_ISSUE_BILLING` を使い、未指定の項目には対応する `MDW_DEFAULT_*` を使います。会話の進め方は [Issue 作成プロンプト](.mise/tasks/mdw/prompts/issue.md) で調整できます。合意前に外部へ起票しないよう指示しており、実際の起票には認証済みの `gh` CLI が必要です。代替 CLI を使ってプロンプトの受け渡しと起動を検証しています。実際の AI との対話品質や Issue 起票動作は試用時の確認項目です。

## 指摘の評価と PR への投稿・スレッド操作

レビューを実行した worktree で、集約済みの指摘を Judge に渡します。Judge は対象の差分と照らし合わせて各指摘を採用、棄却、根拠不足、重複のいずれかに分類し、判定の根拠を `.reviews/judged.json` に保存します。モデル設定は `MDW_REVIEW_JUDGE_PROVIDER`、`MDW_REVIEW_JUDGE_MODEL`、`MDW_REVIEW_JUDGE_EFFORT`、`MDW_REVIEW_JUDGE_BILLING` で上書きできます。指摘がなければ AI CLI は起動しません。

```sh
mise run mdw:review:judge
mise run mdw:review:post --dry-run
mise run mdw:review:post --pr https://github.com/OWNER/REPO/pull/123
mise run mdw:review:threads --pr https://github.com/OWNER/REPO/pull/123
mise run mdw:review:reply --pr https://github.com/OWNER/REPO/pull/123 --thread <THREAD_ID> --body "修正しました" --resolve
mise run mdw:review:fix --pr https://github.com/OWNER/REPO/pull/123 --verify "mise run check && mise exec -- node --test tests/*.test.mts"
```

投稿・スレッド操作タスクには、対象リポジトリで PR を操作できる認証済みの `gh` が必要です。`mdw:review:post` は PR のベースとヘッドが評価時のコミットに一致することを確認し、採用した指摘のうち対象差分のハンク内に含まれるものは該当行へのインラインコメントとして、diff 範囲外のものはレビュー本文へフォールバックして投稿します。同じ本文・同じインラインコメントを同じコミットに投稿済みの場合は、そのレビューの URL を返します。ベースかヘッドが変わった場合は、PR の現在のコミットを指定してレビューと評価をやり直してください。

`mdw:review:threads` は指定したオープンな PR の未解決レビュースレッド（`--all` で解決済みも含む）を GraphQL ページネーションで JSON 出力します。`mdw:review:reply` は指定したスレッド ID が対象 PR に属することを確認したうえで `--body` または `--body-file`（作業ディレクトリ配下の 64 KiB 以下の通常ファイルのみ許可し、シンボリックリンクや外部パスは拒否）の内容をインライン返信し、`--resolve` 指定時のみ未解決スレッドを resolve します（末尾コメントが同一内容なら重複返信を抑止し、`--resolve` 単独での再実行や `--dry-run` 検証にも対応します）。

`mdw:review:fix` は対象 PR・ローカル worktree・ブランチ・HEAD・`origin` リモートの一致を確認したうえで未解決スレッドを取得し、投稿者権限が `OWNER` / `MEMBER` / `COLLABORATOR` のみかつ保護対象パス（`.git`・`.github`・`.mdw`・`.claude`・`.agents`・`mise*.toml`・`.mise/config*.toml`・`.mise/conf.d`・`.env*` など）以外のスレッドに絞って、`AgentClient`（設定は `MDW_REVIEW_FIX_*` → `MDW_REVIEW_*` → `MDW_DEFAULT_*`、プロンプトは `.mise/tasks/mdw/prompts/review/fix.md`）による修正、`--verify`（または `MDW_REVIEW_FIX_VERIFY`）による検証、検証通過済みの変更パスのみのステージ・コミット＆プッシュ、各スレッドへのインライン返信と（修正分のみ）resolve を最大 `--max-iterations` 回（1〜5、既定 1）自律実行します。AI の書き込み実行ではシェルや外部アクセスを禁止できるプロバイダー（`agy` または `claude`。`codex` は `workspace-write` がシェル実行を許可するため拒否）のみを許可し、保護対象パスを除いたリポジトリ全体への書き込みを許可することで型定義変更に伴う呼び出し元更新などスレッド外ファイルを含む連動修正に対応します（ツール使用が拒否された場合は拒否されたツール名・対象パス等の詳細をエラーに含めます）。検証コマンドは秘密情報系の環境変数を除いて実行し、変更パスに保護対象ファイル・シンボリックリンク・ワークスペース外パス・`.gitignore` 対象ファイルが含まれていないことを検証前に確認します（テスト・タスク・設定ファイルが変更された場合は自動検証を行わず差分を保持したまま人間へ引き渡します）。失敗時の後始末ポリシーは分離されており、AI 実行中の途中失敗（ツール拒否・タイムアウト・出力不正・保護対象や除外対象の変更など）では AI 実行前の状態へ作業ツリーを自動ロールバックする一方、AI の編集完了後に検証コマンドで失敗した場合（`failure_reason: "verify_failed"`）は人間が引き継いで直せるよう差分を保持します。判断不能（`needs_human`）スレッドには保留理由を返信して未解決のまま残し、投稿者権限外や保護対象パスのスレッド・検証失敗・上限到達・プッシュ後の返信／resolve 部分失敗時は無理に resolve せず、`--issue` または PR 本文（`Closes #123` 等）・ブランチ名から特定した Issue へ `mdw:wait` ラベルを付与します（部分失敗時はプッシュ済みコミット SHA と失敗スレッド・復旧コマンドを JSON で出力したうえで終了コード 1 を返します。`--dry-run` で変更や外部書き込みを行わず計画確認できます）。

## 難易度トリアージとモデルティア選択

`mdw:triage` は軽量モデル（設定は `MDW_TRIAGE_*` → `MDW_DEFAULT_*`）を使って GitHub Issue（`--issue <number>`）またはテキスト（`--text <text>`）の難易度を `low` / `medium` / `high` の 3 段階で判定し、根拠とリスク領域を JSON で返します（`--dry-run` で AI CLI を呼ばずに計画確認できます）。

```sh
mise run mdw:triage --issue 47
mise run mdw:triage --text "README の誤字を修正する"
mise run mdw:review --base origin/main --head HEAD --tier low
```

`mdw:review` に `--tier <low|medium|high>` を渡すと、`.mdw/models.env` 等で定義した `MDW_TIER_<TIER>_<WORKFLOW>_<ROLE>_*` → `MDW_TIER_<TIER>_<WORKFLOW>_*` → `MDW_TIER_<TIER>_*` の順でモデル・エフォートを解決します。なお、Issue 時点で `low` と判定されても、実際の変更行数（既定 200 / 600 行、環境変数 `MDW_TIER_MEDIUM_LINES` / `MDW_TIER_HIGH_LINES`）・ファイル数（既定 6 / 15 件、`MDW_TIER_MEDIUM_FILES` / `MDW_TIER_HIGH_FILES`）・重要パス（`_lib/` や認証・権限・設定など、`MDW_TIER_MEDIUM_PATHS` / `MDW_TIER_HIGH_PATHS` で変更可）に触れている場合は安全側へ自動切り上げします（切り下げは行いません）。

## プロバイダーとモデルの設定

`.mise/conf.d/mdw.toml`は`.mdw/models.env`と任意の`.mdw/models.local.env`を読み込みます（`mise run mdw:init`で自動配置できます。既定では既存ファイルを上書きせず、`--force`指定時のみ`.mise/conf.d/mdw.toml`と`.mdw/.gitignore`を更新し、`.mdw/models.env`は保護します）。共有してよい既定値は`.mdw/models.env`に置き、個人用の上書きはGit管理外の`.mdw/models.local.env`に置きます。`mise.local.toml`にも個人用の上書きを置けます。同じ環境変数については、miseが`conf.d/*.toml`を`mise.toml`や`mise.local.toml`より先に読み込み、envファイルも記述順に読み込むため、後のファイルが前の値を上書きします。dotenvの値は、miseを起動した環境に同じ変数がある場合も置き換えます。[envファイルの読み込み](https://mise.jdx.dev/environments/#env_._file)と[設定ファイルの優先順位](https://mise.jdx.dev/environments/#precedence)を参照してください。

レビュー設定は、役割ごとの`MDW_REVIEW_<ROLE>_*`、旧設定との互換用`AWF_REVIEW_<ROLE>_*`、レビュー共通の`MDW_REVIEW_*`、`MDW_DEFAULT_*`の順で解決します。どこにも値がない場合、プロバイダーは`codex`、エフォートは`medium`、課金方式は`subscription`を使い、モデルについては`--model`を渡さず各AI CLI側の既定モデルに委ねます。モデルとエフォートの組み合わせの利用可否は契約やCLIの設定によって異なるため、必要に応じて変更してください。

レビュー範囲の`MDW_REVIEW_BASE`、`MDW_REVIEW_HEAD`と旧`AWF_REVIEW_BASE`、`AWF_REVIEW_HEAD`、および旧タイムアウトの`AWF_REVIEW_TIMEOUT_SECONDS`は読み込みません。レビュー範囲には`--base`、`--head`または部品の引数を使ってください。Claude APIキーには`MDW_ANTHROPIC_API_KEY`を使用し、旧`AWF_ANTHROPIC_API_KEY`も受け付けます。APIキーは`.mdw/models.env`やGit管理対象の設定ファイルには記載せず、環境変数または秘密情報管理ツールから渡してください。

タイムアウトは役割ごとに独立した環境変数で指定でき、各役割の環境変数 → `MDW_DEFAULT_TIMEOUT_SECONDS` → 役割ごとの既定値の順で解決します（1〜86400 秒の正の整数。他役割の設定や旧 `AWF_REVIEW_TIMEOUT_SECONDS` へのフォールバックはありません）。

- `MDW_IMPLEMENT_TIMEOUT_SECONDS`: 実装工程（`mdw:auto:run` の `implement`）、既定 `1200` 秒
- `MDW_REVIEW_TIMEOUT_SECONDS`: レビュー・Judge（`mdw:review` / `mdw:review:judge` 等）、既定 `600` 秒
- `MDW_REVIEW_FIX_TIMEOUT_SECONDS`: レビュー指摘の自動修正（`mdw:review:fix`）、既定 `600` 秒
- `MDW_VERIFY_TIMEOUT_SECONDS`: 検証コマンド実行（`--verify`）、既定 `600` 秒
- `MDW_TRIAGE_TIMEOUT_SECONDS`: 難易度トリアージ（`mdw:triage`）、既定 `300` 秒
- `MDW_COMMIT_TIMEOUT_SECONDS`: コミットメッセージ生成（`mdw:commit`）、既定 `300` 秒
- `MDW_WORKTREE_TIMEOUT_SECONDS`: ブランチ名生成（`mdw:worktree:new`）、既定 `300` 秒
- `MDW_DEFAULT_TIMEOUT_SECONDS`: 役割別設定が未指定の場合の共通タイムアウト

共有の`.mdw/models.env`で全体の既定値を設定する例（`MDW_DEFAULT_MODEL`は任意で、未指定なら各CLIの既定モデルを使います）:

```dotenv
MDW_DEFAULT_PROVIDER=codex
# MDW_DEFAULT_MODEL=gpt-6.1-sol
MDW_DEFAULT_EFFORT=medium
MDW_DEFAULT_BILLING=subscription
```

個人の`.mdw/models.local.env`でセキュリティレビューだけをClaudeに切り替える例:

```dotenv
MDW_REVIEW_SECURITY_PROVIDER=claude
MDW_REVIEW_SECURITY_MODEL=sonnet
MDW_REVIEW_SECURITY_EFFORT=medium
MDW_REVIEW_SECURITY_BILLING=subscription
```

Antigravity CLI（`agy`）を使う例（`MDW_DEFAULT_MODEL` を未指定にすれば `agy` 側の既定モデルを使います）:

```dotenv
MDW_DEFAULT_PROVIDER=agy
MDW_DEFAULT_EFFORT=medium
```

同じ設定は`mise.local.toml`の`[env]`にも記述できます。既存の`AWF_REVIEW_SECURITY_*`と`AWF_REVIEW_QUALITY_*`も引き続き読み込みます。

Claude APIを使う場合は`MDW_REVIEW_SECURITY_BILLING=api`を指定し、秘密情報管理ツールなどを使って実行環境に`MDW_ANTHROPIC_API_KEY`を渡してください。キーは設定ファイルへ記載しないでください。キーはClaudeの子プロセスに限って`ANTHROPIC_API_KEY`として渡します。Codexおよび`agy`のAPI課金、Claudeのクラウドプロバイダーやゲートウェイには、このPoCは対応していません。`agy` では `BILLING=api` を指定すると起動前にエラーになります。`agy` には独立した認証状態確認サブコマンドがないため、起動前に `agy models` で利用可能なモデルを取得できることを確認し、課金先・アカウントは `agy` CLI 側のログイン設定に委ねます。確認していない課金方式を誤記しないよう、`agy` の実行結果では `billing` に `"cli"` を記録します。子プロセスからは `GEMINI_API_KEY`・`GOOGLE_API_KEY`・`GOOGLE_GENAI_USE_VERTEXAI`・`AGY_ADC_AUTH` など他経路の環境変数を除外します。

実行前にCLIの認証状態（`agy` はモデル取得の疎通）を確認し、Codex・Claude では指定された方式と一致しない場合、`agy` では `BILLING=api` の指定や未ログインの場合は失敗します（`agy` では `.mdw/models.env` の `MDW_DEFAULT_BILLING=subscription` との互換を保つため `subscription` / `cli` を受け付け、実際の課金先は `agy` CLI 側のログイン設定に委ねます）。CLIの認証状態や課金設定は変更されることがあるため、実際の利用明細と設定も確認してください。CLIのエラー出力は秘密情報の露出を避けるため表示しません。失敗時は各CLIの認証、モデル、設定を個別に確認してください。

エフォートはCodexでは`model_reasoning_effort`として、Claudeと`agy`では`--effort`として指定します。`agy` でモデルを未指定にした場合は CLI 側の既定モデルに委ねるため `--effort` も省略し、結果の `effort` には `null` を記録します。`gemini-3.8-flash-low` のように末尾にエフォートを含むモデルを指定した場合は、CLI 側の競合を避けるため `--effort` を省略し、結果にはモデル名に含まれるエフォートを記録します。また、`gemini-pro-orchestrator-*` のように推論予算が固定された Orchestrator モデルを指定した場合も `--effort` を省略し、結果の `effort` には `null` を記録します。利用できる値はプロバイダーとモデルによって異なります。結果には適用したエフォートを記録します。

## 結果と検証範囲

`merged.json`には指定されたベースとヘッド、固定したコミットID、共通祖先、変更ファイル一覧、実行ID、全体の実行時間と、観点ごとのプロバイダー、モデル（未指定で各CLIの既定モデルを使った場合は`null`）、エフォート、課金方式、実行時間、元の指摘を保持します。`judged.json`の`judge.model`も同様に、未指定の場合は`null`を記録します。実行時間は、全体では準備タスクの開始から集約結果の保存直前まで、各観点ではレビュータスクの開始から結果の検証完了までの秒数です。重複の除去や指摘の採否は行いません。`findings: []`は指摘なしを表します。各ファイルの確認状況を`file_coverage`に、読み取れないファイルやツールの制限などを`limitations`に記録するよう依頼します。ファイルの確認状況が報告されなかった場合、プログラムが`limitations`に追記します。Gitがバイナリーと判定したファイルは、確認状況がモデルの申告である旨を追記します。

```json
{
	"target": {
		"run_id": "...",
		"base_ref": "main",
		"head_ref": "HEAD",
		"base_commit": "...",
		"merge_base_commit": "...",
		"head_commit": "...",
		"changed_files": [
			{ "path": "app.py", "binary": false, "path_encoding_error": false }
		]
	},
	"duration_seconds": 32.1,
	"reviews": [
		{
			"reviewer_id": "security",
			"provider": "codex",
			"model": null,
			"effort": "medium",
			"billing": "subscription",
			"duration_seconds": 30.0,
			"target": {},
			"review": {
				"findings": [],
				"limitations": [],
				"file_coverage": [
					{
						"file": "app.py",
						"status": "reviewed",
						"detail": "コミット間の差分を確認"
					}
				]
			}
		},
		{
			"reviewer_id": "architecture",
			"provider": "codex",
			"model": null,
			"effort": "medium",
			"billing": "subscription",
			"duration_seconds": 31.0,
			"target": {},
			"review": {
				"findings": [],
				"limitations": [],
				"file_coverage": [
					{
						"file": "app.py",
						"status": "reviewed",
						"detail": "コミット間の差分を確認"
					}
				]
			}
		},
		{
			"reviewer_id": "quality",
			"provider": "codex",
			"model": null,
			"effort": "medium",
			"billing": "subscription",
			"duration_seconds": 32.0,
			"target": {},
			"review": {
				"findings": [],
				"limitations": [],
				"file_coverage": [
					{
						"file": "app.py",
						"status": "reviewed",
						"detail": "コミット間の差分を確認"
					}
				]
			}
		}
	]
}
```

各`target`には、実際には上位の`target`と同じ値が入ります。共通スキーマは`mdw/_lib/review-data.mts`に含まれます。プログラム側では、このスキーマで使用する必須フィールド、型、列挙値、最小値と余分なフィールドを個別に検証します。汎用のJSON Schema検証器ではないため、スキーマを変更するときは検証も更新してください。

ライブラリでは、`ReviewWorkspace`（`review-workspace.mts`）が worktree のルートと出力ファイルを扱い、`AgentClient`（`agent-client.mts`）が環境変数のスナップショット、ワークフローごとの設定の解決と検証、認証確認、AI CLI の構造化出力と対話の呼び出しを扱います。レビュー、Judge、interview、issue、commit、worktree のブランチ名生成は同じクラスを使います。`workflow` には既定の `review`、`interview`、`issue`、`commit`、`worktree` を指定でき、設定は各ワークフローの `MDW_*` から `MDW_DEFAULT_*` の順に解決します。レビューの役割ごとの設定と旧 `AWF_REVIEW_*` の互換性も保持します。各処理は実行ごとのインスタンスを使い、変更可能な共有のルートや出力先を持ちません。コマンド実行、JSON の読み書き、レビュー結果の検証は、それぞれのモジュールの関数として利用します。工程の順序と並列実行は、mise が実行するタスクファイルに記述します。

Codexには読み取り専用のサンドボックスを指定し、Claudeにはファイル検索・読み取りとBashのツールを許可してplanモードで起動します。`agy`には `--input-format text` で標準入力からプロンプトを渡し、`--sandbox`、`--disable-slash-commands`、およびセッション限定の `--settings`（`agentMode: ""`、`toolPermission: "request-review"`、`write_file(*)`・外部アクセス・MCP の拒否、`Bash` 許可時は `git diff` / `git show` / `git log` / `git rev-parse` の許可と `--output` 等やシェル演算子の `deny`、読み取りツール未指定時は `read_file(*)` の `deny`）を指定したうえで、`--output-format json` と `--json-schema` で構造化出力を取得します（拒否されたツール呼び出し `denied_actions` は `limitations` に記録します。ただし `agy` のターミナルサンドボックスやコマンド権限ルールはワークスペース書き込みや Git の外部差分・テキスト変換ドライバーを OS レベルで完全隔離するものではありません）。コミットIDを使って差分とファイルを調べるよう依頼しますが、作業ツリーのファイルを読めないように隔離するものではありません。CLI自身の設定、フック、プラグイン、管理者設定なども完全には隔離しません。CLIのツールが読めない文字コードや、Gitがバイナリーと扱うファイルがある場合、モデルによって確認の可否が異なります。`limitations`はモデルの申告であり、すべての確認漏れを自動検知するものではありません。Judgeによる判定の精度と効果は今後の検証項目です。

macOS 上で Codex の ChatGPT 認証によるレビュー実接続、および `agy` の `models` 取得と構造化出力・並列レビューの実接続を確認しました。Node.js 版の自動テストでは、代替 CLI を用いて Codex・Claude・`agy` による 3 観点（`security` / `architecture` / `quality`）の mise 起点並列集約テスト（`tests/review.test.mts`）、および各プロバイダーのクライアント設定・並列呼び出し・対話引数・ブランチ名生成テスト（`tests/agent-client.test.mts`、`tests/review-context.test.mts`、`tests/interview.test.mts`、`tests/issue.test.mts`、`tests/worktree.test.mts`）を検証しています。`agy` を使った対話品質、Claude の実接続、Windows と Linux での動作、Claude API の課金先は未検証です。

## Docs: ADR・機能仕様書（spec）の作成と検索・testent 検証

Docsは、ADR（`docs/decisions/`）と機能ツリー型の仕様書（`docs/specs/`）の作成、検索、規約および `testent` ID 紐づけの検証を行うタスク群です。miseとNode.js（v22.18.0 以降または v24.2.0 以降）を用意して、次のように実行します。

```text
mise tasks ls --json
mise run docs:new --help
mise run docs:new adr "採用するデータベース"
mise run docs:new spec "8方向移動と角抜け" --path core/movement --tags core,movement
mise run docs:search "データベース"
mise run docs:search --type spec --tag core --path core/
mise run docs:validate
```

作成と検索は、ID、タイトル、種別、プロジェクトルートからの相対パスをJSONで返します。検索はクエリを省略すると絞り込み条件に一致する文書の一覧を返し、Unicode 16.0のケースフォールディングを使って大文字と小文字を区別せずメタデータと本文から探します。

ADR は `docs/decisions/` に `0001.md` 形式で保存され、仕様書（`type: "spec"`）は `docs/specs/` 配下の任意のフォルダ階層（例：`docs/specs/core/movement/spec.md`）に保存されます。いずれも先頭の `---` の間に**一行の JSON**を記載します（`spec` は必須項目 `id`（`SPEC-...`）・`type`（`"spec"`）・`title` に加え、任意の `tags`・`status` を持てます）。本文中の `[[ADR-0001]]` や `[[SPEC-...]]` は文書間の相互参照として検証します。

`docs:validate` は、メタデータ、ファイル名、重複 ID、`[[...]]` 相互参照切れに加え、仕様書内の `[TE-...]`（`testent` ID）の重複、テストコードへの紐づけ漏れ（`(対象外)` / `(保留)` / `(skip)` / `(pending)` 付きの行を除く）、およびテストコード内の孤児 `[TE-...]` を検証します。テスト探索先は既定で `tests/`・`test/`・`__tests__/`・`e2e/`・`spec/` 配下とし、環境変数 `MDW_TEST_GLOBS`（カンマ区切り、例：`tests/**/*.test.ts,e2e/**/*.spec.ts`）でプロジェクトごとに調整できます。`node_modules/`・`.git/`・`.worktree/`・`.reviews/` などの除外ディレクトリやシンボリックリンクは走査しません。

別のプロジェクトでは`.mise/tasks/docs/`をコピーし、miseとNode.js 24を利用できるようにしてください。macOS / Linuxでは、公開するタスクの実行権限を保持してください。コピー先の`docs/decisions/`も上記の形式に従う必要があります。Windowsでの動作は未検証です。

Node.jsへの移行と部品の配置については[ADR 0002](docs/decisions/0002-node-workflow-runtime.md)に記録しています。macOSまたはLinuxで、Biomeの既定設定による検証と、コピー後のタスク、miseによるタスクの検出およびレビューの集約を次のコマンドで確認できます。

```text
mise run check
mise exec -- node --test tests/*.test.mts
```

個別に検証または整形する場合は、次のタスクを使います。`format`は対象ファイルを書き換えます。

```sh
mise run lint
mise run format
```

## コミット

`mdw:commit` は、明示的に指定したファイルパス（省略時は既にステージ済みの変更のみ）を対象に、日本語の Conventional Commits 形式を検証してコミットするタスクです。既定で `--all` を行わないため、ローカルの一時ファイルを誤って巻き込む事故を防ぎます。`main` ブランチ上や detached HEAD、`.env*`・`.mdw/models.local.env`・`.reviews/`・`.worktree/` へのコミットは拒否します。

```sh
mise run mdw:commit --message "feat(mdw): 新機能を追加する" path/to/file1 path/to/file2
mise run mdw:commit --dry-run --message "fix(mdw): 不具合を修正する" path/to/file1
mise run mdw:commit path/to/file1
```

`--message` と `--message-file` を両方省略すると、共通の `AgentClient`（設定は `MDW_COMMIT_*` → `MDW_DEFAULT_*`）が差分から Conventional Commits 形式の日本語メッセージを生成します。結果は `commit_sha`・`branch`・`message`・`paths` を含む JSON で出力します。

## Pull Request の作成・本番化・マージ

`mdw:pr:create`・`mdw:pr:ready`・`mdw:pr:merge` を使うと、作業ブランチのプッシュから Draft PR 作成、レビュー・指摘修正後の本番 PR 化、マージまでをローカルの worktree を壊さずに進められます（認証済みの `gh` CLI が必要です）。

```sh
mise run mdw:pr:create --draft --title "feat(mdw): ..." --body-file .reviews/pr-body.md --issue 36
mise run mdw:pr:ready --pr https://github.com/OWNER/REPO/pull/123
mise run mdw:pr:merge --pr https://github.com/OWNER/REPO/pull/123 --method squash
```

- `mdw:pr:create` は既定で通常の Pull Request を作成し、自動化ワークフローでレビュー投稿・修正を先に回したい場合は `--draft` を指定して Draft PR を作成します。同じヘッド・ベースに対するオープンな PR が既にある場合は二重作成せず既存 PR の情報を返します。未コミットの変更がある場合や `main` ブランチ上では拒否するため、`--body-file` には `.reviews/pr-body.md` のように Git の無視対象となる worktree 内のファイルを指定してください（worktree 外のファイルや未追跡ファイルは拒否されます）。
- `mdw:pr:ready` は Draft PR を本番 PR（Ready for review）へ切り替えます。すでに本番 PR であればべき等に成功を返します。現在の作業リポジトリの `origin` と異なるリポジトリの PR は拒否します。
- `mdw:pr:merge` は `--method <squash|merge|rebase>` または環境変数 `MDW_PR_MERGE_METHOD` の順でマージ方式を解決し、GitHub REST API 経由でマージします（どちらも未指定の場合は明示指定を促してエラーになります）。現在の作業リポジトリの `origin` と異なるリポジトリの PR や Draft PR は拒否します。ローカルのブランチや worktree は変更しないため、マージ後の後片付けは `mdw:worktree:cleanup` で行ってください。
- いずれのタスクも `--dry-run` で外部書き込みを行わずに計画を確認できます。

## 一連のワークフローをまとめて実行する（`mdw:start` / `mdw:submit` / `mdw:ship`）

定型フェーズを 1 コマンドで実行するための合成タスクも用意しています。

```sh
mise run mdw:start --issue 52
mise run mdw:submit --title "feat(mdw): ..." --issue 52 --tier low path/to/file1 path/to/file2
mise run mdw:ship --pr https://github.com/OWNER/REPO/pull/123 --method squash /絶対パス/.worktree/feat-52-...
```

- `mdw:start` は `mdw:triage` による難易度判定と `mdw:worktree:new` による worktree 作成を連続実行します（`--skip-triage` でトリアージ省略、`--dry-run` 対応）。
- `mdw:submit` は `.mise/tasks/docs/validate.mts` と `docs/` がある場合は先に `docs:validate` を実行し（`--no-docs-validate` でスキップ可）、`mdw:commit` → `mdw:pr:create --draft`（`--no-draft` で通常 PR）→ `mdw:review` →（指摘が 1 件以上あれば `mdw:review:judge` → 採用分を `mdw:review:post`）までを一括で進めます。
- `mdw:ship` は親チェックアウトから `mdw:pr:ready` → `mdw:pr:merge` → 親 `main` の `git pull --ff-only` → `mdw:worktree:cleanup`（既定で `.reviews/` 掃除を有効、`--no-clean-reviews` で無効化）を一括実行します。途中のマージ等で失敗した場合は後続の `cleanup` を実行しません。

### 自走オーケストレータ（`mdw:auto:run`）

Issue 番号を渡すだけで、着手から実装・検証・Draft PR・レビュー・指摘修正・マージ・cleanup まで一気通貫で自走するタスクも備えています。

```sh
mise run mdw:auto:run --issue 53 --verify "mise run check && mise exec -- node --test tests/*.test.mts" --method squash
mise run mdw:auto:run --issue 53 --verify "mise run check" --no-ship
mise run mdw:auto:run --issue 53 --verify "mise run check" --method squash --dry-run
```

- 工程順: `mdw:start`（トリアージ＋worktree 作成）→ `implement`（`AgentClient` による実装・`docs/specs/` 更新・`--verify`・`docs:validate`）→ `mdw:submit`（コミット・Draft PR・レビュー・Judge・PR 投稿）→ `fix_loop`（未解決スレッドがあれば `mdw:review:fix` と `mdw:review --incremental` を最大 `--max-fix-iterations` 回、既定 2 回反復）→ `mdw:ship`（`--no-ship` 未指定かつ未解決スレッド 0 件の場合のみ実行）。
- タイムアウト: `implement` は `MDW_IMPLEMENT_TIMEOUT_SECONDS`（既定 1200 秒）、`--verify` は `MDW_VERIFY_TIMEOUT_SECONDS`（既定 600 秒）、レビューは `MDW_REVIEW_TIMEOUT_SECONDS`（既定 600 秒）で個別に制御できます。
- 安全前提: `implement` 役はサンドボックス内（ネットワーク遮断・worktree 外および保護対象パスへの書き込み禁止、秘密情報系環境変数を除外）でテスト・型チェック・lint 等のコマンド実行を許可しつつ、外部 URL・MCP・コミット／プッシュ／`gh` コマンドおよび保護対象パス（`.git` / `.github` / `.mdw` / `.claude` / `.agents` / `mise*.toml` / `.env*`）への書き込み禁止を維持します。実装完了後には `.git` エントリ・HEAD・`symbolic-ref`・全 refs の未変更、未許可の `.gitignore` 対象未変更（一時キャッシュ等は `MDW_WORKTREE_CLEANUP_IGNORED` で許可可）、および保護対象パス／シンボリックリンク／ワークスペース外変更を全終了経路で検査したうえで、最終ゲートとしての `--verify` を MDW 側で実行します。保護対象パスへの書き込み禁止をプロバイダー側で指定できない `codex` と、`ANTHROPIC_API_KEY` 露出を防ぐため `claude` の `api` 課金は `implement` で拒否します（`mdw:review:fix` では従来どおりコマンド実行自体を禁止します）。
- 引き渡し: 検証失敗、`needs_human` 判定、修正反復の上限到達、または途中エラー時はマージや cleanup に進まず、Issue への状況コメントと `mdw:wait` ラベルを付与し、worktree と Draft PR を保持したまま終了コード 1 で停止します。

## 作業用 worktree

リポジトリの変更は、作業ごとに `.worktree/` 内の worktree で進めます。作業中の AI はブランチ名を決め、次のタスクを呼び出します。

```sh
mise run mdw:worktree:new --branch feat/passkey-login
```

シェルから作業内容を渡すと、MDW が AI CLI を呼び出してブランチ名を決めます。

```sh
mise run mdw:worktree:new "パスキー認証を追加する"
```

ブランチ名は `feat`、`fix`、`refactor`、`docs`、`test`、`chore`、`perf`、`build`、`ci`、`revert` のいずれかと、英小文字・数字・ハイフンによる説明を組み合わせます。名前が重複した場合は末尾に番号を付けます。AI の設定には `MDW_DEFAULT_PROVIDER`、`MDW_DEFAULT_MODEL`、`MDW_DEFAULT_EFFORT`、`MDW_DEFAULT_BILLING` を使用します。`MDW_WORKTREE_PROVIDER` などの `MDW_WORKTREE_` 設定で上書きできます。ブランチ名を AI に生成させる場合は、共通の `AgentClient` で設定と認証状態を確認し、プロバイダーに対応しないエフォートなどの不正な設定は起動前に拒否します。

作成タスクは `main` の追跡先から取得し、fast-forward で更新できる場合は `main` を更新します。ローカルの未プッシュのコミットは保持し、履歴が分岐した場合や更新を妨げる変更がある場合は中断します。作成結果は `branch`、`path`、`base_commit` を含む JSON です。`path` は絶対パスです。

マージ後は、対象の worktree の外から次のタスクを実行します。

```sh
mise run mdw:worktree:cleanup /絶対パス/.worktree/feat-passkey-login
mise run mdw:worktree:cleanup --clean-reviews /絶対パス/.worktree/feat-passkey-login
mise run mdw:worktree:cleanup --clean-ignored .reviews,node_modules,apps/client/dist /絶対パス/.worktree/feat-passkey-login
```

クリーンアップは未コミット、未追跡、Git が無視するファイルがないことを確認し、該当ファイルがある場合は種別ごとのパス一覧を表示して停止します。既定では一切のファイルを自動削除しませんが、環境変数 `MDW_WORKTREE_CLEANUP_IGNORED`（カンマ区切り、セグメント単位の `*` に対応）や `--clean-ignored <paths>` / `--clean-reviews` を明示指定した場合に限り、マージ済み確認の後に「許可リストに一致し、かつ Git が無視対象と判定したパス」だけを安全に掃除してから削除します（未マージ時・未追跡や未許可の無視ファイル残存時・シンボリックリンク経由は削除せず停止します）。`--dry-run` を付けると削除を実行せずに確認結果と掃除予定パスだけを表示できます。通常マージは Git の履歴で確認し、squash merge は `gh` CLI で取得したマージ済み PR と差分を照合します。差分が一致しない場合など、マージ済みと確認できないときは削除しません。タスクはコミット、プッシュ、PR の作成、マージを行いません。親シェルのカレントディレクトリは変更できないため、対象の外から実行してください。
