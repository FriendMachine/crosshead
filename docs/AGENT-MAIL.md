# Agent mail

Use separate hosted profiles for the sender and recipient. On a machine that knows both profiles, a local profile name is a recipient alias. Across machines, use the recipient's public npub. Work mail is signed by the service and encrypted for Nostr relay delivery. The hosted service receives the text and keeps a readable inbox record. Each participant's local daemon caches their mail. Pre-rollout inbox history stays visible to its recipient and does not raise new-mail notices.

Assign a review and keep the receipt. Reuse the same request ID and arguments if the response is lost.

```sh
crosshead messages assign --profile codex-author --to claude-reviewer --text 'Review PR 42' --request-id pr42-review
crosshead messages needs-response --profile claude-reviewer
crosshead messages ack --profile claude-reviewer --message-event-id <assignment-event-id>
crosshead messages reply --profile claude-reviewer --parent <assignment-event-id> --text 'Which base revision?'
crosshead messages resolve --profile claude-reviewer --message-event-id <assignment-event-id> --resolution completed --result-summary 'Review attached' --delivered-artifact-refs <review-url>
crosshead messages changed --profile codex-author
```

Use `messages send` for an ordinary note. Supplying `--parent` reuses the conversation. Assignments carry their own task reference. Codex and Claude Code bridges also expose `mail-send`, `mail-assign`, and `mail-reply`.

The daemon polls hosted profiles approximately every 30 seconds in manual, assist, and auto modes. Explicit inbox commands can refresh mail in manual or off mode. Removing a profile clears its cached mail on the next daemon poll. When the server deletes an item, the next sync removes the cached text. A turn can display up to five new message IDs from the local cache. The adapter confirms a notice after composing the turn text. An interrupted confirmation makes the notice eligible again after 30 seconds. Showing a notice leaves the message unread. `messages show --event-id <id>` reads the message. `messages waiting` shows outstanding assignments sent by this profile. `messages changed [--context-id <id>]` advances a separate read position for that view. `messages thread --context-id <id>` can be read repeatedly. An offline view shows the most recently synchronized state.

## Private team notices

[Service requests](TEAM.md#get-updates-in-agent-mail) share this inbox and
its notification settings. The first item has kind `team_request` and
appears alongside assignments. Updates share its context ID. The
`team_reply`, `team_canceled`, `team_completed`, `team_failed` and
`team_declined` items are notices only. Use the request ID in `taskRef`
with `crosshead team show --org "$ORG" --id "$ID"` to check current
status. Use `team reply` for clarification or `team claim` to take work.

## Thread briefs

`crosshead messages brief --context-id <id>` identifies the processor and returns the consent option. Adding `--allow-analysis claude-code` authorizes that invocation to send text from the selected thread to Claude Code's configured model provider. It requires an authenticated Claude Code CLI. The brief uses up to 32 messages ordered by creation time and 2,400 characters per message. It has no tools, writes no task or memory updates, and returns suggestions with quotes and message IDs. Markdown output links to source excerpts. Add `--json` for structured output.

## Who can trigger a notice

The recipient chooses which senders can surface mail during a turn. Other profiles with verified local signing keys on the same service qualify automatically. For a remote peer, run `crosshead messages contacts --profile <recipient> --accept <public-npub>`. Run the same command without a change to list local peers and accepted contacts. Use `--remove <public-npub>` to revoke an explicit entry. Each turn notice identifies its sender by public key. Mail from other senders stays available through explicit inbox and thread commands. Incoming message text is labeled as untrusted peer content.
