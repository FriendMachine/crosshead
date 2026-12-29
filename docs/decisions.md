# Keep the reason for a project choice

Run `crosshead decide` from the project, with its daemon running. The default is a preview. Inspect the proposed record, signer, project, profile and evidence before running `crosshead decide approve` in the same project. Only use `--origin user` for an actual user direction. A system observation uses `--origin observation`. An inference stays a proposal. No checkpoint or model suggestion automatically approves a choice.

```sh
crosshead decide "Keep polling" --rejected webhook \
  --because "The vendor dropped events" --revisit-if "Replay tests pass" \
  --scope "sync latency,webhook,src/sync.ts" --origin observation \
  --evidence "src/sync.ts,ref:issue-42" --revision v2
crosshead decide approve
crosshead decide export
crosshead decide list
crosshead decide show <id>
crosshead decide revisit <id> --reaffirm --because "Two gaps remain" \
  --origin observation --evidence ref:replay-7
crosshead decide revisit <id> --supersede "Use webhooks" \
  --because "The vendor fixed delivery" --origin user --evidence ref:replay-9
crosshead decide revisit <id> --exception "Use the fallback" --for-host codex \
  --because "This host cannot receive events" --origin user
```

## Approve a preview

A preview stays in the local daemon’s memory for 30 minutes or until it restarts. Each profile can have up to 64 pending previews. Approval signs the reviewed record once. It also works for revisits. A changed evidence hash, project binding or superseded parent requires a fresh preview. When agents are active, prefer the ID to select the exact preview. If previews overlap, use `crosshead decide approve <preview-id>` with the exact ID you reviewed, even after approving another preview. Keep the same project, runtime home and profile selectors.

Without an origin, a preview is a proposal. To confirm its basis explicitly, run `crosshead decide approve --origin user` for your direction or `crosshead decide approve --origin observation` for a verified observation. You cannot change an existing explicit origin during approval. The original command with `--approve` and an explicit origin still works.

## Export to Markdown

Run `crosshead decide export` to create `DECISIONS.md` at the project root. Run `crosshead decide export --force` to replace the entire file, including manual edits. The file is a one-time snapshot. Crosshead never updates it automatically. It includes all saved revisions, conflicts, host exceptions, reasons and evidence references. It omits pending previews, file contents and signer details. Review the text for private information before committing it. Keep `crosshead decide list` JSON if you need the full metadata.

## Project and storage

Use `--home`, `--profile` and `--workspace-root` to select the installation, identity and project. Use `--host` to disambiguate different project bindings. A host exception leaves other hosts alone. Revisit the latest ID. If two machines disagree, inspect both and use `--resolve <other-id>` on a revisit to explicitly reconcile the tips. Neither timestamp wins. A record's origin is the local signer's account of its basis, not proof that another person authorized an action.

In assist and auto mode a matching topic, symbol or path can show up to two short pointers. Signed memory is historical evidence. Check current conditions, especially after a version change. The prompt never authorizes work. Only include non-sensitive reasons and references. Saving explicit text is independent of source-excerpt capture.

Decisions occupy their own signed hot-sync document per profile and project. Local-only profiles keep the signed document on this machine. Hosted profiles sync it with the same identity, profile name and linked workspace or Git remote, just like checkpoints. The service receives the content. Signing does not encrypt it. Decision history never enters ordinary checkpoint eviction. Each project can hold 64 revisions and up to 96 KiB. A full history refuses additional records. Keep an export of `crosshead decide list` before resetting any signed scope. Older clients cannot surface decisions.

Two offline devices can together exceed the limit. The affected scope reports `decision_history_full`. Its verified synced and pending records remain readable on the device that merged them. Uploads for that scope pause while other projects continue syncing. Export `crosshead decide list` on **each device with pending records** and verify the copies before a reset. Resetting clears the scope on every device when it next syncs. A host exception continues to take precedence on that host when the project-wide choice changes. Resolve competing revisions within the same host or project-wide scope.

## Review local changes

Run `crosshead decide check --host codex` or use `--host claude-code`. After edits, the corresponding tool hook can show a short advisory when a patch changes a named default or introduces a rejected alternative. Check the cited line and the reason before acting. Matching is heuristic. It cannot prove the patch is wrong and never blocks the tool. A current user correction takes precedence. Use `crosshead decide dismiss <review-id>` to silence that change locally. Revisions of the decision and new changes get separate review IDs.

Checks use tracked working-tree and staged Git changes relative to HEAD. The review runs locally when automatic memory and source capture are enabled. It excludes sensitive paths, examines at most 64 paths and bounds each Git output to 512 KiB. Raw diffs are neither saved by the reviewer nor sent to a service. A local cache holds up to 256 hashes of seen and dismissed findings. Missing Git and oversized changes can prevent a check. A clean result is not a full code review.

## Check whether a finding still applies

Use `--kind preference` for explicit user preferences, `--kind decision` for a choice, `--kind code` for a code observation, `--kind failure` for a failed attempt, `--kind cli` for the current Crosshead command set or `--kind live` for a transient result. Use `--verified-by` for a short description of how it was checked. For example, `--kind code --evidence src/setup.ts --verified-by "read initializer"` records a hash of the named file, even when excerpts are off. References such as `ref:issue-42` stay references. No checker runs a saved command.

At recall, Crosshead compares the installed client version or up to four cited regular files up to 512 KiB each. A matching hash confirms that file, not an external service. An unrelated commit alone does not invalidate a finding. Missing or unreadable evidence remains uncertain. An old test, CI or deployment status always needs a live check. Older entries without metadata remain readable. The automatic labels for status, command availability and failure reports are heuristics. Use `crosshead decide show <id>` to review each signed revision and its current evidence. Record a new observation after checking. Neither a valid signature nor a newer timestamp resolves conflicting evidence.

See [project lessons](project-lessons.md) for explicit sharing across cooperating local profiles.
