# Open Code Review — managed provider disabled

MiniMax M Plan and OpenCode Go were canceled (#409). No replacement OCR provider is authorized. The managed configuration uses the reserved `disabled.invalid` endpoint and the `ocr-key disabled` command, which always exits nonzero without reading credentials, launching Infisical or printing secret values. Stale invocations of `ocr-key minimax` and `ocr-key opencode-go` also fail closed. No automatic fallback or new paid usage is permitted.

`pc-setup` owns binary installation; dotfiles owns the managed config. The existing config link and key launchers remain in place so upgrades do not overwrite unmanaged settings or delete sessions. Do not run a live OCR connectivity test until a new provider is authorized. User-managed settings, credential storage and session history are not changed by this ticket.
