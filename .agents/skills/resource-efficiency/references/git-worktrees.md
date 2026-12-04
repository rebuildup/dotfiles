# Git worktree の容量・残置・削除安全性

worktreeの*操作*（作成・切替・frontend）は [`worktree-workflow`](https://github.com/rebuildup/aude-skills/blob/main/skills/worktree-workflow/SKILL.md) が正本。このreferenceは、worktreeがディスクを圧迫する・散らかる場合の**判断**だけを扱う。

## 使われていない worktree の棚卸し

- **解決する問題**: 完了済みPR・放棄branchのworktreeが残り、target込みで数十GBを占有する。
- **適用条件**: ディスク逼迫、または worktree一覧が長くなり管理不能になった。
- **保護対象**: 未コミット変更・未追跡ファイルを持つworktree、レビュー中のPR checkout、他エージェント/セッションがカレントにしているworktree、進行中のCIが参照するworktree。
- **利用ツール**: `git worktree list`（`--porcelain` で `prunable` 属性を確認）、`wt list`（導入時）、各worktreeの `git status`、PRのmerge状態。
- **実行方法**: 一覧→各worktreeのclean状態と対応PR/branchの生死を確認→cleanかつmerge済みのものだけを削除候補にする。削除は `git worktree remove`（[`worktree-workflow`](https://github.com/rebuildup/aude-skills/blob/main/skills/worktree-workflow/SKILL.md) の手順に従う）。
- **prunable エントリ**: worktree directory が既に削除済みで `.git/worktrees/` の管理エントリだけが残る状態は `git worktree list --porcelain` の `prunable` 属性で検出する。この状態では `git status` も `git worktree remove` も実行できない。対処は `git worktree prune` で、branch・commit・ディスク使用量には一切触れず管理メタデータだけを除去する。prune は対象branchの全commitがremoteまたはPR経由で保存済みかを先に確認してから実行する（「リモート反映と安全削除の順序」参照）。
- **副作用/再生成コスト**: worktree内 `target/` 等は再生成可能だが再チェックアウト＋再ビルドの時間がかかる。未コミット変更は復旧不能なので絶対に保護する。
- **効果確認**: 削除後の空き容量と `git worktree list` / `git worktree prune` の整合。
- **適用禁止条件**: `git status` 未確認のworktree、dirtyなworktreeへの `--force` 削除、他者の作業中worktree。

## worktree ごとの target 蓄積

- **解決する問題**: worktreeごとに独立 `target/` があり、N個のworktreeでN倍の容量を消費する。
- **適用条件**: worktree数が多く、ディスクが逼迫。各worktreeが同じprofile/featureでビルドする場合は共有も選択肢。
- **保護対象**: ビルド中のworktree、条件の異なるworktree間での誤共有（[`build-artifacts.md`](build-artifacts.md) の「target 無条件共有の回避」参照）。
- **利用ツール**: `CARGO_TARGET_DIR`、worktree共通のtarget dir設定、`cargo clean` のworktree単位実行。
- **実行方法**: まず各worktreeのtargetサイズを測る。不要になったworktreeはworktreeごと削除（targetも一緒に消える）。残すworktree同士で条件が同じならtarget共有を検討、異なるなら独立を維持。
- **副作用/再生成コスト**: worktree削除＝そのworktreeの全ビルド成果物消失。共有＝ロック競合と条件差リスク。
- **効果確認**: worktree削除後の容量、残存worktreeのビルド時間。
- **適用禁止条件**: 「容量が足りないから」という理由だけで、現役worktreeのtargetを消すこと。worktree削除はbranch/PRの生死確認が先。

## 未コミット・未追跡の保護

- **解決する問題**: クリーンアップで未コミット変更や未追跡ファイル（ログ、生成物、ローカル設定）を失う。
- **適用条件**: worktree削除・リセット・cleanを検討するすべての場面。
- **保護対象**: `git status` の modified/untracked、stash、LFS未pushオブジェクト、worktree固有の `.env` 等ローカルファイル。
- **利用ツール**: `git status --porcelain`、`git stash list`、`git lfs` 状態確認。
- **実行方法**: 削除前に必ず `git status`。untrackedファイルは「本当に不要か」をファイル単位で確認し、必要なら別場所へ退避してから進める。
- **副作用/再生成コスト**: 未追跡ファイルはVCS管理外なので消すと復旧不能。
- **効果確認**: 削除後に必要なローカル状態が失われていないことの確認（ユーザーへの確認を含む）。
- **適用禁止条件**: 「untrackedはたぶん生成物だろう」という推測での削除。判断がつかないものは残す。

## リモート反映と安全削除の順序

- **解決する問題**: worktreeを消したあとで「あの変更pushしてなかった」となる事故。
- **適用条件**: branch/worktreeの削除判断。
- **保護対象**: ローカルにしかないcommit、未pushのbranch。
- **利用ツール**: `git log origin/<base>..<branch>`、`git branch -r --contains`、PRのstate。
- **実行方法**: 削除前に「全commitがremoteまたはPR経由で保存済みか」を確認する。未pushがあれば先にpushするか、ユーザーに確認する。
- **副作用/再生成コスト**: 未push commitの消失は復旧不能。
- **効果確認**: `git branch -r --contains <sha>` またはPR上のcommit存在。
- **適用禁止条件**: merge済みPRの存在だけで「全部push済み」とみなすこと（PRに含まれないlocal commitがありうる）。
