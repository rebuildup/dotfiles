# ビルド成果物

`target/`、`node_modules/`、`.venv/`、各種キャッシュなど、再生成可能だが巨大になりやすい成果物の扱い。

## 環境提供の定期 hygiene と容量予算

実行環境が、開発 checkout の再生成可能なビルド成果物(`target/`・`node_modules/`・`.next/`・`DerivedData/`)を定期的に回収する保守機構(スケジューラ・systemd timer・LaunchAgent等)と、デバイス別の容量予算を提供する場合がある。この場合の agent 側の判断:

- **予算超過のWARN・通知は「活動中の成果物を消してよい」根拠ではない**。保守機構は非活動期間を条件に動くため、活動中のworktreeの`target/`を手動で全削除しない。手動の全削除が必要なのは checkout が休眠している・ディスクが逼迫している等、従来どおりの条件を満たす場合だけ。
- **保守機構の対象外にある成果物**(実行中ビルドが生成中のファイル、checkout 直下でない cache 等)の整理は、このreferenceの各手順に従う。
- **worktree削除時の成果物解放はworktree管理機構(`wt remove`/`git worktree remove`)に従う**。保守機構が残存checkoutの成果物を扱うため、削除時に個別のcleanを二重実行しない。
- 保守機構が無い環境では、従来どおり手動の観測・選択的削除で対処する。機構の有無は環境のドキュメントかstatus出力で確認し、推測で存在を仮定しない。

## cargo clean / target 削除

- **解決する問題**: `target/` が数十GBに達し、ディスク逼迫やバックアップ/同期の遅延を招く。
- **適用条件**: プロジェクトをしばらく触らない、ディスクが逼迫している、または CI/別環境へ移行してローカル成果物が不要になった。
- **保護対象**: 未コミットの `Cargo.toml`/`Cargo.lock` 変更に依存するローカルpatch、`target/` 内に置いた手動生成物（稀だが存在する）、ビルド中のプロセス。
- **利用ツール**: `cargo clean`（workspace単位は `--package`、profile別は `--profile` で絞れる）、OS標準のプロセス確認。
- **実行方法**: まず `cargo clean --dry-run` 相当の確認として対象ディレクトリのサイズと占有プロセスを調べ、プロジェクトルートで `cargo clean`。workspace の一部だけ不要なら `cargo clean -p <pkg>` や profile 指定で範囲を絞る。
- **副作用/再生成コスト**: 次回ビルドがフルビルドになる（依存クレートを含め数分〜数十分）。sccache 等の共有キャッシュがあれば再取得は速いが、初回は必ずフルコスト。
- **効果確認**: 実行前後で `target/` サイズと空き容量を比較。以降のビルド時間を一度観測して回帰が許容範囲か確認。
- **適用禁止条件**: ビルド/テストが進行中、未コミット変更の検証が未完了、`target/` を他worktreeと共有する構成（下記「target 無条件共有回避」）で共有先が現役。

## 選択的クリーン（clean より先に検討）

- **解決する問題**: 全削除は再生成コストが最大。実際に問題なのは古いprofile成果物や特定packageだけのことが多い。
- **適用条件**: `target/debug` と `target/release` の片方だけが巨大、特定packageの成果物だけが肥大、など偏りが観測できた場合。
- **保護対象**: 現在使っているprofile・featureの成果物。
- **利用ツール**: `cargo clean --profile <name>`、`cargo clean -p <pkg>`、手動での `target/<profile>` 単位削除は非推奨（レイアウト依存）。
- **実行方法**: サイズ内訳を確認し、不要側のprofile/packageだけを対象にする。
- **副作用/再生成コスト**: 対象範囲の再ビルドのみ。全体より小さい。
- **効果確認**: 削除後に必要なprofileのビルド/テストが通ること。
- **適用禁止条件**: 内訳が不明なまま部分削除で誤魔化すこと。まず内訳を観測する。

## sccache / ビルドキャッシュ

- **解決する問題**: 同一crateの再コンパイルを繰り返し、CPU時間とtarget容量を浪費する。
- **適用条件**: 複数worktree・複数プロジェクトで同じ依存をビルドする、CIとローカルで同じcrateをビルドする。
- **保護対象**: キャッシュサーバーが他者と共有されている場合の他者のキャッシュ内容（削除・クリアは共有範囲を確認してから）。
- **利用ツール**: `sccache`（RUSTC_WRAPPER）、`CARGO_BUILD_JOBS`、CI側のcache設定。
- **実行方法**: `RUSTC_WRAPPER=sccache` を toolchain 設定（`~/.cargo/config.toml` や project `.cargo/config.toml`）に置く。キャッシュ統計は `sccache --show-stats`。
- **副作用/再生成コスト**: 初回はキャッシュミスで遅くなる。キャッシュDB自体が肥大化することがある（`sccache --stop-server` + cache dir削除でリセット可能だが再ウォームが必要）。
- **効果確認**: `sccache --show-stats` の hit rate とビルド時間を before/after で比較。
- **適用禁止条件**: キャッシュが別マシン・別CI間で整合しない構成（feature/target違いで誤hitする既知問題がある環境）で無検証導入。

## キャッシュ共有とロック

- **解決する問題**: 複数エージェント/CIが同一 `target/` や同一 cargo registry を同時に使い、ロック待ち・破損・「なぜか遅い」を起こす。
- **適用条件**: worktree並行開発、複数agentの同時ビルド、CI runner の同時ジョブ。
- **保護対象**: 他プロセスが保持する cargo lock、共有registryの整合性。
- **利用ツール**: cargo のファイルロック（自動）、`CARGO_TARGET_DIR` での分離、sccacheのserver側ロック。
- **実行方法**: worktreeごとに `CARGO_TARGET_DIR` を分けるか、意図的に共有する場合は同時実行数を絞る。`cargo build` の `Blocking waiting for file lock` を観測したら競合元を特定する。
- **副作用/再生成コスト**: target分離は容量増（重複成果物）。共有はロック競合。
- **効果確認**: ロック待ち時間と総ビルド時間、ディスク使用量の3点を比較。
- **適用禁止条件**: 競合原因を特定せず「とりあえず分離/共有」を選ぶこと。

## target 無条件共有の回避

- **解決する問題**: 「節約のため」に全worktreeで `CARGO_TARGET_DIR` を一つにすると、feature/profile差でフルリビルドが頻発し、逆に遅く・壊れやすくなる。
- **適用条件**: worktreeやagentごとにビルド条件（feature、profile、toolchain）が異なりうる。
- **保護対象**: 各workspaceの再現性（同じ入力→同じ成果物）。
- **利用ツール**: `CARGO_TARGET_DIR`、worktreeごとの `.cargo/config.toml`、または `cargo` の `build.target-dir`。
- **実行方法**: 既定はworktreeごとの独立 target。容量が問題なら「同一feature/profileのworkspaceだけ共有」を明示的に選ぶ。
- **副作用/再生成コスト**: 独立targetは容量増。安易な共有はリビルド増とロック競合。
- **効果確認**: 代表ビルドの時間と、target総容量の両方を測る。
- **適用禁止条件**: 「とにかくディスクを節約」を理由に、ビルド条件が異なるworkspace間でtargetを共有すること。

## node_modules / .venv / その他言語の依存ツリー

- **解決する問題**: 依存ツリーが巨大化し、worktreeごと・放置プロジェクトごとに重複する。
- **適用条件**: プロジェクト休眠、lockfileが変わり再生成が安い、パッケージマネージャのグローバルキャッシュが効く。
- **保護対象**: `node_modules` 内に置かれた手動patch（`patch-package` 等は再生成で消える）、`.venv` 内の手動インストールpackage。
- **利用ツール**: 各パッケージマネージャのキャッシュ（npm/pnpm store、pip cache）、`pnpm` のグローバルstoreのような重複排除機構。
- **実行方法**: 削除前に「lockfileから再生成可能か」「手動変更が混入していないか」を確認。可能ならパッケージマネージャのキャッシュ機構で重複を排除する方を先に検討。
- **副作用/再生成コスト**: 再インストール時間＋ネットワーク。オフライン環境では致命的。
- **効果確認**: 再生成後に install/build/test が通ること。
- **適用禁止条件**: lockfileと実体が乖離している可能性がある（`npm ls` 等で不整合がないか先に確認）。
