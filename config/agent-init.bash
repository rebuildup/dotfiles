# No Claude Code interception here.
#
# `claude` is the native Claude Code CLI, using its own official login.
# Alternative provider routes are explicit and process-scoped through the
# unified launcher (config/agents.toml + script/agent.ts):
#   agent-router list                             # configured routes
#   agent-router claude openrouter                # Claude Code via OpenRouter
#   agent-router claude deepseek -- -p 'say ok'   # Claude Code via DeepSeek
#   agent-router opencode kilo                   # explicit free-provider route
#   opencode-kilo -- run "…"               # shortcut form (agent-router shortcuts create)
#
# Do not re-introduce a shell function named `claude` or export
# ANTHROPIC_* credentials globally. Existing shells must be restarted
# (or run `unset -f claude` in Bash/Zsh) after this change.
