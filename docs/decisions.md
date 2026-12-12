# Keep the reason for a project choice

Run `crosshead decide` from the project, with its daemon running. The default is a preview. Inspect the proposed record, signer, project, profile and evidence before adding `--approve` to the same command. Only use `--origin user` for an actual user direction. A system observation uses `--origin observation`. An inference stays a proposal. No checkpoint or model suggestion automatically approves a choice.

```sh
crosshead decide "Keep polling" --rejected webhook \
  --because "The vendor dropped events" --revisit-if "Replay tests pass" \
  --scope "sync latency,webhook,src/sync.ts" --origin observation \
  --evidence "src/sync.ts,ref:issue-42" --revision v2
crosshead decide list
crosshead decide show <id>
crosshead decide revisit <id> --reaffirm --because "Two gaps remain" \
  --origin observation --evidence ref:replay-7
crosshead decide revisit <id> --supersede "Use webhooks" \
  --because "The vendor fixed delivery" --origin user --evidence ref:replay-9
crosshead decide revisit <id> --exception "Use the fallback" --for-host codex \
  --because "This host cannot receive events" --origin user
```

Use `--home`, `--profile` and `--workspace-root` to select the installation, identity and project. Use `--host` to disambiguate different project bindings. A host exception leaves other hosts alone. Revisit the latest ID. If two machines disagree, inspect both and use `--resolve <other-id>` on a revisit to explicitly reconcile the tips. Neither timestamp wins. A record's origin is the local signer's account of its basis, not proof that another person authorized an action.

In assist and auto mode a matching topic, symbol or path can show up to two short pointers. Signed memory is historical evidence. Check current conditions, especially after a version change. The prompt never authorizes work. Only include non-sensitive reasons and references. Saving explicit text is independent of source-excerpt capture.

Decisions occupy their own signed hot-sync document per profile and project. Local-only profiles keep the signed document on this machine. Hosted profiles sync it with the same identity, profile name and linked workspace or Git remote, just like checkpoints. The service receives the content. Signing does not encrypt it. Decision history never enters ordinary checkpoint eviction. Each project can hold 64 revisions and up to 96 KiB. A full history refuses additional records. Keep an export of `crosshead decide list` before resetting any signed scope. Older clients cannot surface decisions.
