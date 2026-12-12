# Learn from repeated project failures

The first sharing boundary is one exact project root on one runtime home. Participants use distinct Crosshead profiles and signing keys. Claude Code and Codex can be different hosts. The runtime's local account and its daemon are trusted. This is for cooperating agents. Profiles do not isolate processes that can read each other's files or control the daemon. Nothing here shares a directory across machines or uploads a lesson to a server.

Use `--profile` to select the local participant in an unbound project. Within a project binding, use the bound profile. The following commands preview mutations. Read the preview, including evidence and recipients, then repeat with `--confirm`.

1. The reviewing profile runs `crosshead lesson init`. It grants each participant access with `crosshead lesson grant <npub>`. Each participant explicitly joins with `crosshead lesson join <owner-npub>`.
2. After diagnosing a failure, the participant saves an observation with `crosshead decide`, `--kind failure`, `--origin observation` and a project-relative file in `--evidence`. This explicit record follows the profile's [decision storage policy](decisions.md). No mail, transcript, or checkpoint is automatically shared.
3. Participants share short, non-sensitive summaries. Use one incident ID across retries and `--ancestor <original-incident>` when the report derives from an earlier one. Only first-hand observations should be submitted. A signature cannot prove independence or accuracy.

```sh
crosshead lesson observe <decision-id> --problem workspace-setup --incident run-42 \
  --outcome fixed --conditions "Stale workspace registration" --workaround "Refresh the bridge"
```

4. The owner runs `crosshead lesson review`. A proposal needs independent reports from two identities with distinct incidents and decision histories. The reviewer sees references, revision, evidence hashes, conditions, contrary outcomes and authors. Use `--outcome failed` or `--outcome unaffected` to preserve counterexamples. The owner can reject with `crosshead lesson reject <proposal-id>` or approve a scoped synthesis.

```sh
crosshead lesson approve <proposal-id> --to <reader-npub> --scope "workspace setup" \
  --conditions "Registration stale" --workaround "Refresh the bridge" \
  --exceptions "Check unsaved changes first"
```

5. Readers run `crosshead lesson list`, `crosshead lesson show <lesson-id>` and, after review, `crosshead lesson accept <lesson-id>`. They sign that specific version. A matching task may then receive one verified pointer. The advice cannot authorize a command. Each read checks active membership, audience, approvals and cited file hashes. A changed basis or new contrary report suspends automatic delivery.
6. Use `correct` or `merge` with the approval arguments and `--replaces <lesson-id>` to publish a reviewed replacement. Readers must accept it again. Owners can `retire <lesson-id>` or `revoke <npub>`. Contributors can `withdraw <observation-id>` or `leave`. Revoking a grant excludes observations from that enrollment even if the participant rejoins. Revocation affects future delivery and cannot erase text already seen.

Profiles must use the same service origin, runtime home and exact project root to share lessons. Changing any of these selects a separate history. Additional supporting reports leave the accepted version and its original citations intact.

Ordinary additions stop at 512 entries or 1 MiB per project. A separate reserve of 512 entries and 1 MiB allows revoking access, leaving, withdrawing observations and retiring lessons even at capacity. Content is signed and stored in clear text under the runtime state directory. Keep sensitive details, source code and credentials out of shared summaries.
