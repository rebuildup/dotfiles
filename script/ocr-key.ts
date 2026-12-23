#!/usr/bin/env bun
/** Retired OCR credential bridge. Keep stale launchers fail-closed (#409). */
if (import.meta.main) {
  process.stderr.write("ocr-key: no authorized OCR provider; credential retrieval disabled\n");
  process.exit(1);
}
