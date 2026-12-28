---
"@dinkuskit/email": patch
---

Keep confirmations queued when a busy mail run is near the sandbox call limit. Previously a confirmation could show as sent without reaching the store's email sender.
