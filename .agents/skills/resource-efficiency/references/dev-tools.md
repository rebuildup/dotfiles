# 開発ツールとキャッシュ

mise、パッケージマネージャ、IDE/エディタ、言語ツールチェーンなど、開発環境を構成するツール群のリソース効率。

## mise の未使用ツール整理

- **解決する問題**: 過去に入れたtoolのdownloadが残り、数GBを占有する。使っていないtoolchainの更新確認も無駄なネットワーク/CPUを使う。
- **適用条件**: `~/.local/share/mise` や同等のinstall dir が肥大、プロジェクトの `mise.toml`/`.tool-versions` から参照されないtoolが残っている。
- **保護対象**: 現在のprojectがpinしているversion、他プロジェクトが参照するversion、実行中のtool。
- **利用ツール**: `mise ls`、`mise ls --installed`、`mise prune`（未使用versionの削除）、projectごとの `mise.toml`。
- **実行方法**: `mise ls` でinstalled一覧と各projectの要求versionを照合し、どこからも参照されないversionを `mise prune` または個別uninstallで削除。
- **副作用/再生成コスト**: 削除したversionが必要になれば再download（ネットワークと時間）。
- **効果確認**: install dir サイズの前後比較、`mise current` が壊れていないこと。
- **適用禁止条件**: 「どのprojectが使うか不明」なversionを推測で消すこと。少なくとも直近の `mise ls` 履歴・project一覧で参照を確認する。

## 依存の重複削減

- **解決する問題**: 複数projectで同じdependencyを別々に持ち、registry cacheやnode_modulesが重複する。
- **適用条件**: 同一言語・同一エコシステムのprojectが複数あり、パッケージマネージャが重複排除機構を持つ。
- **保護対象**: projectごとのlockfile整合性、異なるversion要求の共存。
- **利用ツール**: pnpm store、npm cache、cargo registryの共有、各PMのworkspace/共有store機能。
- **実行方法**: 新規projectでは重複排除型PM（pnpm等）を優先検討。既存projectは「移行コスト < 節約容量」で判断し、強制移行はしない。
- **副作用/再生成コスト**: PM移行はlockfile形式変更と検証コストを伴う。
- **効果確認**: 総ディスク使用量と install 時間。
- **適用禁止条件**: 「とにかく節約」で進行中projectのPMを変更すること。既存projectのPM変更は独立した変更として提案する。

## ツールチェーン保護

- **解決する問題**: 「不要に見える」toolchainが実はCI・本番・他メンバーのbuildで必要。
- **適用条件**: toolchain整理・削除を検討するすべての場面。
- **保護対象**: CI設定・Dockerfile・本番環境が参照するversion、他メンバーのローカル環境。
- **利用ツール**: リポジトリ内のCI設定、`Dockerfile`、`mise.toml`、`.tool-versions`、release workflow。
- **実行方法**: 削除候補のversionが「ローカルのどのprojectからも参照されない」だけでなく「CI/本番/他者からも参照されない」かを確認する。確認できないものは残す。
- **副作用/再生成コスト**: 誤削除は他者の環境を壊す（このマシンだけの問題ではない）。
- **効果確認**: 削除後にCI/他projectのbuildが通ること（可能な範囲で）。
- **適用禁止条件**: ローカル観測だけで「未使用」と断定すること。

## 設定改善による互換性維持の効率化

- **解決する問題**: 設定を変えれば速く・軽くなるのに、互換性を壊す変更を避けて非効率なまま運用している。
- **適用条件**: ツールの設定ファイル（`.cargo/config.toml`、`mise.toml`、IDE設定、lint/format設定等）を見直す機会。
- **保護対象**: 既存のbuild/test/lint結果、他メンバーの環境、CIの再現性。
- **利用ツール**: 各ツールの公式設定リファレンス、projectのCI設定。
- **実行方法**: 「何が遅い/重いか」を観測してから、公式が推奨する設定（cache dir、jobs、incremental等）をproject設定として明示する。デフォルト依存の暗黙挙動に頼らない。
- **副作用/再生成コスト**: 設定変更はbuild成果物の再生成を伴うことがある。
- **効果確認**: 変更前後で同じコマンドの時間・メモリ・出力を比較。
- **適用禁止条件**: 「速くなるはず」の設定を検証なしに導入すること。互換性が不明な設定変更はADR級の判断として扱う。

## 開発サーバー・常駐プロセスの整理

- **解決する問題**: 使い終わったdev server・watcher・DB等がポートとメモリを占有し続ける。
- **適用条件**: ポート競合、メモリ逼迫、「なんか重い」という体感。
- **保護対象**: 他者/他セッションが使用中のプロセス、進行中の作業が依存するサービス。
- **利用ツール**: OS標準のプロセス/ポート確認（`lsof`/`netstat`/`Get-NetTCPConnection`等）、プロジェクトの起動script。
- **実行方法**: ポート占有者を特定→そのプロセスが本当に不要かをコマンドライン・作業ディレクトリ・起動時刻で確認→不要なら所有者に確認のうえ停止。
- **副作用/再生成コスト**: 停止したサービスは再起動が必要。DBなら未flushデータのリスク。
- **効果確認**: ポート解放とメモリ/CPUの前後比較。
- **適用禁止条件**: 「おそらく自分のプロセスだろう」で他者のプロセスを止めること。所有が不明なら止めない。

## AIエージェントのセッション・スナップショットストア

- **解決する問題**: OpenCodeの `~/.local/share/opencode/snapshot` 配下のgitリポジトリ群やDevin CLIのsessions DBなど、エージェントがセッションごとに生成する履歴データが蓄積し、GB級になる。製品側に一括GCがない場合がある。
- **適用条件**: snapshot dir・sessions DB・類似のエージェント履歴dirが肥大している、または定期的な増加が観測されている。
- **保護対象**: 参照先worktreeが現存するsnapshot（復元可能性の根拠）、worktree削除済みでも未コミット変更の唯一のコピーを保持しうるsnapshot、進行中・再開予定のセッション記録、sessions DB自体の整合性。
- **利用ツール**: snapshotは各repoの `git config core.worktree` で参照先pathを確認し、内容は `git -C <snapshot> log` / `status` 等で確認する。Devin CLIは `devin list` / `devin rm <id>` の製品正式経路を使う。
- **実行方法**: OpenCode snapshotは `core.worktree` が指すpathの実在を1件ずつ確認する。worktreeが削除済みでもsnapshot内に他へ存在しない変更が残りうるため、内容を確認し独自の変更を含まないと判断できたものだけを個別削除する。判断がつかないものは残す。Devin sessionsは完了済みで再開不要が確認できるものを `devin rm` で個別削除する。一括削除やDB直接操作はしない。
- **副作用/再生成コスト**: snapshot削除は当該worktreeのopencode復元履歴を失う。worktree削除済みのsnapshotが未コミット変更の唯一のコピーでありうるため、内容未確認の削除は復元不能なデータ損失になる。`devin rm` はsession行を消すがDBファイル自体が縮まない場合があり、容量回収は別途実測で確認する。session削除は会話履歴の消失。
- **効果確認**: 対象dirサイズの前後比較。
- **適用禁止条件**: 「古そう」「使ってなさそう」だけで消すこと。sessions DBの直接削除・truncate・手動編集。参照先worktree未確認のsnapshot削除。製品に正式な整理機構があるのにDB等を直接いじること。
