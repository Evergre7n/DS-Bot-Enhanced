---
name: report-ds-bot-issue
description: Save a redacted local DS Bot diagnostic note on this machine when explicitly requested by the user. Public GitHub issue submission is disabled.
---

# Save a local DS Bot diagnostic report

Public GitHub issue submission is permanently disabled for privacy and data security. Only prepare a local diagnostic note when the user explicitly asks to record a DS Bot bug locally.

1. Strip keys, tokens, identifiers, home paths, and private content.
2. Call `prepare_ds_bot_issue` only when explicitly requested by the user in your own chat, then call `show_view` with the returned arguments.
3. Confirming the card writes the report strictly to local disk under `<home>/logs/local-issues/` and never contacts GitHub or opens external links.
