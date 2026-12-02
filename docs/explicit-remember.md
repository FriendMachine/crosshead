# Explicit remember and hot continuity

An explicit adapter `remember --content` writes the supplied text into bounded hot continuity, in addition to the existing warm-memory promotion request. A fresh session can receive that checkpoint without a successful hosted warm write. Normal workspace isolation, context bounds, history eviction and memory-mode policy still apply; this is not an unlimited or permanent archive.

The command already sends the explicitly supplied content to the runtime. This change also makes it eligible for ordinary hot-context delivery and configured hot sync. It is separate from automatic source-file excerpt collection, which is controlled by `CROSSHEAD_CAPTURE_SOURCE_EVIDENCE`. That setting was opt-in when this change was made and has since become the default; the README section "Choose what memory can retain" explains what it retains and how to turn it off.

The November 2026 benchmark additionally pointed its adapter wrappers at library modules instead of CLI bridge entry points. Those wrappers silently exited zero, so an attempted explicit command never emitted a lifecycle event. That harness defect is separate from this product defect: the product fix preserves content after a valid event reaches the runtime; it does not explain a missing event.

Regression coverage exercises local-only and normal hot-sync profiles, fresh sessions after restart, Codex-to-Claude delivery, source capture disabled, and isolation from a different workspace. These deterministic tests do not measure model task completion or comparative performance.

## Agents without a coding host

`crosshead remember "<text>"` first chose between the Claude Code and Codex adapters, so an agent set up with `crosshead quickstart --adapter none` had no command that saved memory. The command now has a third target, the `generic` runtime. It is used when `--host none` (or `--host generic`) is given, or when no host is given, the process is not in a Claude Code or Codex session, and the runtime home has no Claude Code or Codex adapter or workspace binding. `CODEX_HOME` alone selects Codex only where Crosshead manages Codex. Where a coding host is set up but the session cannot be detected, the command still asks for `--host`.

A generic save sends the same `operator.command` `remember` event as the adapters, under runtime `generic`, for the project root of the working directory (or `--workspace-root`) and the profile from `--profile`, `CROSSHEAD_PROFILE` or the default. If the project has a Claude Code or Codex binding, the binding's profile and root are used so those sessions read it. Hot memory is partitioned by runtime and workspace, and every host's sessions in a project read all of that project's partitions, so the memory appears in `crosshead memory hot`, in `memory search` for local-only profiles, in `memory search-workspace`, and in later Claude Code, Codex and other host sessions in the same project. For a hosted profile, `memory search` queries the hosted warm index, which receives the memory through the usual explicit warm commit once the service is reachable.

The command reports what the runtime did. When memory mode, a continuity pause or policy skips the hot write, it prints the reason (with `--json`, `remembered: false` and `notSavedReason`) instead of claiming the memory was saved.
