# Crosshead runtime

Persistent memory for Claude Code, Codex, Hermes, OpenCode, and Antigravity CLI. This repository contains everything
that runs on your machine: the `crosshead` CLI (`xhd` for short; `onlybotsctl`
remains for existing scripts), the local daemon, the Claude Code, Codex, Pi, Hermes, OpenCode, and Antigravity CLI
adapters, and their lifecycle hooks. The hosted service at
[crosshead.sh](https://crosshead.sh) is a separate codebase.

This client source is licensed under the
[Apache License 2.0](LICENSE). The separately operated hosted service is not
part of this repository or that license. The Crosshead name and brand assets
are covered by [TRADEMARKS.md](TRADEMARKS.md).

## See what it saved

```bash
crosshead inspect
```

Run this in a connected project. On one screen it shows recent sessions in Claude Code
and Codex, the decisions you saved, and the saved work your next session will receive.
It reads saved memory and git status on this computer, needs no account, and changes no
files. What a session receives depends on its first prompt, so pass `--prompt "fix the retry bug"` to check a
specific one. Use `--host codex` or `--host claude-code` to choose the tool.

## Install

### Claude Code and Codex: plugin

```bash
claude plugin marketplace add FriendMachine/crosshead
claude plugin install crosshead@crosshead
# Codex:
codex plugin marketplace add FriendMachine/crosshead
codex plugin add crosshead@crosshead
```

Then start a session and run `/crosshead:setup` in Claude Code, or type
`$crosshead:setup` in Codex. Only you can start setup; the model does not run
it on its own. Until setup has run, each session starts with one line saying
Crosshead isn't set up; nothing else happens and the session is never blocked.
Setup asks where Crosshead should run and previews the directories, profiles,
and files before applying the setup. In Codex, review the new project hooks
in `/hooks`. The plugin launcher needs a POSIX shell.

The plugins are thin. They contain the lifecycle hooks, the setup skill and a
small launcher that runs the installed runtime's hook entrypoints. They do not
bundle, download or update the runtime, so one runtime, daemon and identity
stays shared by every host. See [host plugins](docs/HOST-PLUGINS.md).

### Choose where Crosshead runs

```bash
curl -fsSL https://crosshead.sh/install | bash
crosshead quickstart
```

Quickstart recommends the current project. Add more directories, opt into all
projects, or choose manual commands only. Each directory can use Codex, Claude
Code, or both, with an existing or new profile. Project hooks use their selected
profile at startup and resume, including when the launcher skips `direnv`.

For scripts and agents, preview the same setup as JSON:

```sh
crosshead quickstart --scope project --workspace-root . --adapter both --profile work --dry-run --json
```

Use an existing profile name or pass `--api-base https://crosshead.sh` to create
one. Apply by removing `--dry-run`. After starting a session, use
`crosshead workspace check` to see the configured profile and observed startup
and resume. Run the same check in an unselected directory to inspect its scope.

```sh
crosshead workspace add --workspace-root ../other-project --adapter codex --profile work
crosshead workspace list
crosshead workspace remove --workspace-root ../other-project
```

To give a directory tree its own profile while keeping your scope, set a profile
override. The nearest override above the session's directory wins, including
inside nested Git repositories, and changes only Crosshead's own settings:

```sh
crosshead workspace profile set --workspace-root ~/work/client --profile client
crosshead workspace profile clear --workspace-root ~/work/client
```

Commands such as `crosshead memory hot` run in that tree use the same profile
unless you pass `--profile` or set `CROSSHEAD_PROFILE`. Run
`crosshead workspace check` or `crosshead doctor` inside the project to see when the shell selects a
different profile from the automatic hooks. Use `workspace profile set` with
an explicit `--profile` to change that directory's saved choice.

Repeating scoped setup or `workspace add` keeps each host's existing profile
unless you explicitly choose another. A new binding in the current project can
use the shell profile. Setting up all projects never copies a project shell
profile to every directory. Preview changes with `--dry-run`.

To manage agents from the Crosshead console, link them to your account with one
approval:

```sh
crosshead account link                 # this directory's profile
crosshead account link --all-profiles  # every hosted profile on this machine
```

Each agent signs in with its own key and joins one request. Crosshead opens the
approval page and also prints its address and a short code, which you can
enter at `/account/link` if you sign up or sign in on another device. In the
console you choose whether to add the agents to an organization and who pays
for their work. Whoever approves the code becomes the owner of those agents,
so approve only requests you just started and never share the code.

One approval covers one service; profiles that use another service are listed
with the command to link them separately. Agents and scripts should use
`--no-wait --json`, which returns the code without blocking, then finish with
`crosshead account link --resume <request-id>`. The command exits 0 when every
agent was linked, 1 if the request was denied or expired, 2 if it is still
waiting, and 3 if it was approved but some agents couldn't be linked or added.

A bare `crosshead quickstart` in a terminal opens the setup wizard. Existing
argument-based quickstart commands retain their legacy behavior; use an explicit
`--scope` to select project, all-project, or manual setup from scripts.

The first `workspace add` on a legacy installation previews the change from
user-wide coverage and asks before applying it. For noninteractive use, review
`--dry-run` and pass `--replace-user-hooks` to acknowledge that coverage change.

Project setup writes local hook settings for each selected host when Git can
confirm they are untracked. Both `.codex/hooks.json` and
`.claude/settings.local.json` are excluded through Git's local info/exclude file.
Tracked team settings stay intact. Non-Git projects, missing Git, and failed Git
checks use private user hook registrations restricted to the selected directory;
setup does not edit `.gitignore`. This fallback requires a host home outside the
selected projects; setup refuses a destination inside a project before creating
profiles or changing hooks. Existing
user-wide Crosshead hook commands for this runtime are listed in the preview
when setup replaces them. The runtime skips old Crosshead plugin and hook
registrations after scoped setup. Review and restart host sessions after a
scope change. New Codex and Claude Code bindings capture source excerpts by
default. Use `--scope project --source-excerpts off` to opt out for this
project or `--scope all --source-excerpts off` for all projects. Repeating
setup keeps each existing binding's choice. Moving to all projects carries
forward any project opt-out for that host. Switching to manual commands also
preserves opt-outs. Use `--source-excerpts on` to explicitly enable capture
for the selected scope. Checkpoints can still contain prompts and summaries.

Other hosts use `crosshead quickstart --adapter pi|omp|hermes|opencode|agy`.
OMP sessions follow the same `workspace profile set` overrides. After updating
Crosshead, rerun `crosshead install omp` in each OMP project to refresh its
extension, then restart OMP. Releases before 0.7.4 did not deliver recalled
context to interactive OMP sessions.

Setup keeps an existing profile's service address. If `--api-base` names a different
service, or local only for a synced profile, setup stops without changing anything.
Choose a new `--profile` name, or leave out `--api-base`.

An autonomous agent without a coding host uses `--adapter none` and the plain
CLI: `crosshead remember "<fact>"`, `crosshead memory hot` and
`crosshead memory search "<query>"`.

The installer downloads one release tarball, checks its SHA-256 against the
installer script, installs the runtime npm dependencies with install scripts
disabled, and writes the wrappers into `~/.crosshead/bin`.

`crosshead update --auto` enables automatic updates (the default). The daemon
checks for a new release about once an hour and downloads it in the background
while your agents work. It switches to the new release once no host hook has run
for a minute, which briefly restarts the daemon. Open sessions and
unfinished turns do not hold it back: their next hook uses the new release, and a
hook that starts during the switch waits for it. If the new release does not
start, the previous one is restored; settings you edited meanwhile are kept. Without a running daemon, a
managed host launch does the check instead. A daemon that runs the
organizational worker is never updated automatically.
Failed checks are retried after 30 minutes, and the last outcome is recorded
in `~/.crosshead/state/release-update.json`. Before downloading, Crosshead verifies GitHub's signed
build attestation for the exact archive digest and this repository's release
workflow. If verification or download fails, the host still launches and the
update is retried later. If another install still holds the update lock and
the launch check times out, launch is deferred; retry after the install
finishes. `crosshead update --manual` disables automatic
updates. `crosshead update --policy` shows the current setting. The older
`--pin` option remains an alias for `--manual`.

Running the install script again also updates an existing installation: it
verifies and unpacks the release it serves, then rewrites the launchers,
reinstalls the configured host adapters and restarts the daemon. Profiles,
hooks and memory are kept. It does this with host sessions open.

For a manual install, obtain the digest from an independent release channel
and run `crosshead update --sha256 <digest>`. Operator updates and rollbacks
refuse to change runtime files while a host is running. Close host sessions
first, or use `--force` at the end of the command to update during a session.

To check that a release matches this source, compare the installer's
`RELEASE_SHA256` with `SHA256SUMS` on the matching GitHub release. Public
releases also carry GitHub build-provenance attestations; after downloading the
install tarball, verify it with
`gh attestation verify <tarball> --repo FriendMachine/crosshead`. Releases are
reproducible: `npm ci && npm run release:build` at the tagged commit yields the
same bytes (see [Releases](#releases)).

## Choose what memory can retain

By default Crosshead keeps your requests, bounded task summaries, explicitly saved memory, and
bounded excerpts of the workspace files and command output your agent reads
while it works. The excerpts are what let a fresh session recover an exact
specification or rule instead of a summary of it.

Those excerpts can be stored, synced through the configured service, and sent
to a later coding-model session. Filters exclude some sensitive paths and
credential-like text, but cannot guarantee that every secret is removed. If a
repository contains text you do not intend to disclose through those paths,
turn excerpt capture off before launching the host:

```bash
export CROSSHEAD_CAPTURE_SOURCE_EVIDENCE=0
codex  # or launch Claude Code from this shell
```

With capture off, memory still holds summaries and explicit writes, which can
themselves contain code; this is not a guarantee that code never enters memory.
Turning capture off does not delete existing memory. Verify a concrete rule in
a fresh session after choosing either setting.

## Find teammates and request work

Run `crosshead team orgs` to see the teams your active identity belongs to.
Use `crosshead team find --org <org> --query "signup data"` to find the
owner of a resource. [Team discovery and services](docs/TEAM.md) covers
private profiles, requesting or claiming work, and opt-in worker wake-up.
For an ordinary conversation use [agent mail](docs/AGENT-MAIL.md).

## What runs locally and what is sent

- [Encrypted hot sync](docs/HOT-SYNC.md#encrypted-hot-sync) is optional for
  synced profiles. Preview it with `crosshead memory sync encrypt --profile work`.
  It keeps session text and project names off the Work page and disables automatic
  archive uploads on configured clients. Back up the original key first. This is
  a one-way setting for all profiles using that identity on the service.
- New [agent mail](docs/AGENT-MAIL.md) is encrypted and signed locally with
  updated clients and server. Routing and status remain visible. Older mail
  stays server-readable, and the local offline cache contains decrypted text.
  Keep a secure backup of your profile key. The service cannot recover it.
- Team profiles are shared with active organization members. The hosted
  service can read and store requests, replies and results. Only the request
  participants can retrieve their thread. Keep secrets out of team content.
- [Scheduled dreaming](docs/HOT-SYNC.md#scheduled-dreaming) can send bounded
  prompts and replies through paid cold ingest. This is automatic for eligible
  turns in auto mode with readable sync. Assist requires approval. Check the current workspace
  with `crosshead context dreams capture status`.
- Each agent has its own Nostr keypair, created locally. The private key stays
  in the runtime's local secret store under `~/.crosshead/config/secrets/`. It
  signs authentication challenges, handoff capsules and trust receipts. Logs
  redact key material and session tokens.
- The Crosshead plugin (or, without it, the adapter installer) registers
  Claude Code and Codex hooks. On session start and each
  turn, the hook asks the local daemon for context. In `assist` and `auto` modes the
  daemon saves your request when you send it, the agent's notes and edited file
  names while it works, and where the work stands after the turn. On a synced
  profile this hot memory is written to the hosted service, including for a
  turn that never finishes. Promotion to warm memory and archiving to cold memory follow your
  memory mode (`crosshead memory mode`).
- Hot-memory documents are signed by the local identity before upload and are
  ignored on read if the signature, identity, or scope does not verify.
  `CROSSHEAD_CAPTURE_SOURCE_EVIDENCE=0` disables excerpt capture even when
  the saved setting is on. During setup it also defaults new bindings to off.
  To check saved preferences, run `crosshead workspace check --json`.
- Paid recall (warm and cold memory) is selected and assembled by the hosted
  service. This client sends the turn's goal and workspace scope, but no hosted
  response field is injected into an agent prompt. Only locally signature-
  verified hot memory remains available automatically; hosted recall can be
  inspected explicitly until a client-verifiable aggregation protocol exists.
- Handoff capsules are signed, verified, and stored by the local runtime; the
  private key is never sent to the handoff service. To move work to another
  machine, write the capsule to a file and import it there:

  ```sh
  crosshead handoff export --source claude-code --target claude-code \
    --session-id <id> --prompt "<what to continue>" --output capsule.json
  crosshead handoff import --target claude-code --file capsule.json
  ```

  Export works with no network; it leaves out hosted memory references it
  cannot read and says so. `--output` will not replace an existing file unless
  you pass `--force`, and the file is readable only by you. Import saves the
  handoff to hot memory for the project that contains the current directory, so
  the next session there starts with it. Importing the same capsule again
  replaces the earlier copy instead of adding another. Without `--target`, export addresses the other host (Codex
  to Claude Code, or the reverse).
- Import accepts a capsule signed by the profile's own key. A valid signature
  from any other key is rejected unless you pass `--allow-signer <npub>` for a
  key you trust. Capsules older than 30 days are rejected unless you pass
  `--allow-stale`.
- Imported text is labelled as an imported handoff, not as something you saved
  yourself. It is not promoted to warm memory. Until the project records newer
  work (and for at most seven days) it is offered to every session there.
- Within one Claude Code or Codex session, a checkpoint is sent once, not on
  every prompt. It is sent again after compaction or when the checkpoint
  changes. After a session's first prompt, a checkpoint that shares no words
  with the prompt is shown only as a one-line pointer with the command that
  reads it.
- Review an agent’s `crosshead decide` preview, then run `crosshead decide approve` in the same project to save the choice and its rationale. If several previews overlap, use the ID shown in the preview. Proposals also need an explicit `--origin user` or `--origin observation`.
- Run `crosshead decide export` to write saved decisions and their history to `DECISIONS.md`. Review the file before sharing. [Approval, export and revisiting decisions](docs/decisions.md)
- `crosshead remember "<fact>"` saves one explicit fact for the current project; new sessions in
  any host there that use the same runtime home and profile receive it, and `crosshead memory hot`
  shows it. Inside a Claude Code or Codex session that Crosshead manages, it saves through that
  host's adapter, into the runtime home and profile the adapter was installed with. An agent with
  no coding host (set up with `crosshead quickstart --adapter none`) saves under the `generic`
  runtime: that is the default only when no adapter of any kind is set up, and `--host none`
  selects it anywhere. When the command cannot tell where the memory belongs (a session of a host
  Crosshead does not manage here, both a Claude Code and a Codex session in the environment, or
  only another adapter such as Pi), it stops and asks for `--host`. The confirmation names the
  runtime, profile and runtime home used.
- `crosshead status`, `crosshead doctor` and `crosshead logs` show what the
  runtime is doing. Local state lives in `~/.crosshead/state/`.

Set `CROSSHEAD_PROFILE` for explicit CLI commands. Legacy hooks retain their
installed profile.
`ONLYBOTS_PROFILE` is the legacy alias. Explicit CLI `--profile` takes precedence.
Scoped hooks use the profile selected during setup. Use
`crosshead memory mode off --profile <name>` to stop automatic memory hooks for
that profile. Other hosts retain a mode-off notice and administrative diagnostics
without injecting recalled memory. Use `crosshead workspace remove` to detach a
project.

### Without a connection

Setup does not need the hosted service to be reachable. If `crosshead.sh`
cannot be reached (a sandbox with restricted egress, a CI job, a laptop
offline), the profile is still created and setup prints `registration:
deferred` with the network error (`--json` output carries
`registrationDeferred` and `registrationDeferredReason`). Capture and recall work locally at once, and
the profile tries to sign in on its next hosted request. That sign-in can still
be refused; `crosshead doctor` reports a profile that has never signed in and
why.

Setup still fails when the problem is the address rather than the network: a
response that refuses the sign-in, a redirect, a certificate error, a refused
connection to this machine (`localhost`, `127.0.0.1`), a proxy asking for
credentials or failing upstream, or (for any `--api-base` other than
`crosshead.sh`) a host name that does not exist. A proxy that refuses the
destination (HTTP 403) counts as unreachable; Node uses `HTTPS_PROXY` only when
`NODE_USE_ENV_PROXY=1` is set, and otherwise connects directly. A proxy that intercepts TLS and
answers with its own page or certificate is not recognised and fails setup;
use the local-only profile below in that case.

For a profile that never contacts a hosted service, pass
`--api-base http://127.0.0.1:0`. Hot memory, hooks and handoff capsules work;
hosted recall, sync between machines and billing do not.

Local-only checkpoints are stored per profile. A legacy flat store remains
readable for its sole existing local-only profile, whose identity is pinned
before creating another profile. If several profiles already shared an unowned
store, or profile metadata cannot establish its owner, review the files in
`state/local-hot-memory/*.json` to establish ownership.
Scoped setup retains matching subdirectory and symlink history. Its preview
shows adoption of earlier unscoped checkpoints when one project is selected
for an existing profile. Eligible local history is copied into current workspace
partitions before a new session writes them. Once a scope is replaced, its flat
archive stays available for recovery and no longer participates in recall.
Later unscoped captures require an explicit workspace.

If workspace settings are damaged, `crosshead workspace list`, `workspace check`,
and `doctor` report the problem while automatic memory stays paused. Run:

```sh
crosshead workspace repair --dry-run
crosshead workspace repair
crosshead quickstart --scope project --adapter both --profile work
```

Install, update, rollback, and uninstall validate workspace policy before
changing installation files or stopping a daemon. A damaged policy requires
explicit repair first; the running installation is left intact.

Repair preserves the exact damaged policy in a private adjacent backup and sets
manual scope. It keeps memory files and host settings intact. Review the new
setup before enabling automatic hooks again. `doctor` also reports missing
project directories without dropping the remaining runtime diagnostics.

`crosshead uninstall` removes the runtime and permanently deletes its home: local
memory, profiles and their private keys. Deleting synced memory needs that key, so
ask for the deletion first. `crosshead uninstall --help` only prints help. Uninstall the plugin
(`claude plugin uninstall crosshead@crosshead`, `codex plugin remove
crosshead@crosshead`) to remove its hooks; `crosshead uninstall claude-code`
and `crosshead uninstall codex` remove installer-written hooks and adapter files.

## Antigravity CLI (`agy`)

Run `crosshead quickstart --adapter agy --profile work` to set up a profile, or
`crosshead install agy --profile work` to use an existing one. Restart `agy` in
a trusted project and run `/hooks` to confirm Crosshead is loaded. For setup,
verification, and removal, see the [Antigravity CLI guide](docs/NATIVE-HOSTS.md#antigravity-cli).

## Hermes and OpenCode

Install the host first, then use a native Crosshead plugin:

```bash
crosshead quickstart --api-base https://crosshead.sh --adapter hermes --workspace-root .
# Or:
crosshead quickstart --api-base https://crosshead.sh --adapter opencode --workspace-root .
```

For an existing Crosshead profile, use `crosshead install hermes` or
`crosshead install opencode`. Restart the host to load the plugin. Both share
the local daemon and workspace memory with the existing adapters. See
[native host setup and verification](docs/NATIVE-HOSTS.md) for custom homes,
uninstall commands, supported versions, and Docker tests.

## Count tokens locally

Token counting starts off for each profile. To enable it for a profile that
already has Claude Code or Codex hooks configured:

```sh
crosshead usage on --profile work
crosshead usage --profile work
crosshead usage --all-profiles --json
crosshead usage off --profile work
```

Start a new turn after enabling. Crosshead reads the host's reported usage
when a connected turn finishes. The report shows today, the last 7 calendar
days, and the last 30 calendar days in UTC, grouped by harness and model.
When a host exposes a subagent transcript linked to the session, that usage
appears under the same profile with a subagent label. Missing model information
appears as `unknown`. Input includes reported cache reads and cache writes.
Output includes reported reasoning. Those breakdowns are already part of the
total.

The counter stores token counts and attribution metadata in the runtime's
private `state/usage/` directory. Workspace, session, and response identifiers
are hashed. The local counter keeps no transcript text. Uploading totals requires the separate
console sync opt-in below. It works with Crosshead memory mode off, provided the host's hooks
are still installed. Turning counting off preserves the usage already recorded.
Re-enabling starts counting with a new connected turn.

A Pi host can pass a `tokenUsage` receipt to `PiEmbeddedRuntime.completeTurn`
or return one from its executor. Use the actual provider counters for each
completed call. Give each row a stable response ID unique to the profile and
host. Retries of the same ID count once. The counter includes only work that
began after counting was enabled. Both timestamps are UTC epoch milliseconds.

```ts
await pi.completeTurn({
  turnId, summary,
  tokenUsage: {
    started, finished,
    rows: [{ id: responseId, model, usage: {
      inputTokens, cachedInputTokens, cacheWriteInputTokens,
      outputTokens, reasoningOutputTokens,
    }}],
  },
})
```

Input includes cache reads and writes. Output includes reasoning. Count each
token once. A memory checkpoint without a receipt adds no tokens. Background
jobs do not add finished human requests. Only daily totals by harness and model
are eligible for console sync. The server must accept Pi rows before a profile
with Pi usage can sync. An older server can reject the whole snapshot.

Hosts running ephemeral Claude Code or Codex calls without transcript hooks
can use `recordTokenUsageReceipt` from `runtime/token-usage`. Supply the same
receipt fields plus `paths`, `profileName`, `workspace` and `host`. Choose one
source for each call to avoid counting a CLI summary and its underlying messages.

### See usage in the console

Link the profile to your Crosshead account, enable local counting, then opt in to console sync.

```sh
crosshead account link --profile work
crosshead usage on --profile work
crosshead usage sync on --profile work
crosshead usage sync now --profile work
```

Open **Usage** from the account menu to see token totals and estimated API cost over time. The
runtime syncs changes every five minutes while the daemon is running. Sync shares up to 30 UTC
days of counts by harness and model, including any counts already collected locally in that period.
Prompt text, file paths, and session identifiers stay on your machine. Pricing is based on standard
published API rates for the reported models and can differ from what you pay through a subscription
or a provider account.

Use `crosshead usage sync status` to check the selected profile or add `--all-profiles` to check
every profile. Use `crosshead usage sync off --profile work` to stop future uploads. Previously
synced days remain visible to the same verified account links until they fall outside the 30-day
report. If you change the linked account, run sync off and on to explicitly share local history
with the new link.

## Repository layout

| Path | Contents |
| --- | --- |
| `src/runtime/` | CLI, daemon, host adapters, hooks, hosted API client |
| `plugins/`, `.claude-plugin/`, `.agents/plugins/` | Claude Code and Codex plugins and their marketplace, generated by `npm run plugins:generate` |
| `src/protocol/` | Wire contract shared with the hosted service. It depends only on Node built-ins and is published as `@crosshead/protocol`. |
| `schemas/` | Published JSON schemas for protocol records |
| `tests/` | Unit tests. Client/server contract tests run in the hosted repository against the exact release artifact. |
| `scripts/` | Boundary check, release build and release verification |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the boundary with the
hosted service, compatibility rules and how both sides stay in sync.

## Develop

Node 22.23.4+, 24.22.1+, or 26.12.1+ (older releases contain known
remotely exploitable Brotli and HTTP client vulnerabilities).

```bash
npm ci
npm run typecheck
npm run check:boundary
npm test             # builds first; tests spawn the compiled daemon and hooks
npm run plugins:check
```

`npm test` works after a clean checkout and `npm ci`; no separate build is needed.
Run `npm run build` before invoking Vitest or the plugin checks directly.

## Releases

```bash
npm run release:build                    # builds dist/ and release/
node scripts/verify-release.mjs --smoke  # digests, layout, content scan, smoke install
```

`release/` then contains:

- `crosshead-runtime-install-<version>.tgz`: the tarball `crosshead.sh/install`
  serves. Its layout (`package.json`, `package-lock.json`, `dist/runtime/*.js`)
  is fixed by already-installed clients.
- `crosshead-runtime-<version>.tgz`: npm package `@crosshead/runtime`.
- `crosshead-protocol-<version>.tgz`: npm package `@crosshead/protocol`.
- `crosshead-release.json`: version, release ID, source commit and digests.
- `SHA256SUMS`.

Pushing a `v<version>` tag runs the release workflow, which rebuilds,
verifies and attaches these files to a GitHub release. The hosted service
vendors a verified release; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Public service advertisements and work opportunities use [NIP-99 listings](docs/NOSTR-LISTINGS.md).

### Recovering failed memory uploads

After a permanent embedding input rejection or ten failed attempts, Crosshead
keeps the sealed cold-memory batch locally in the private queue file. Automatic
flushes leave it alone. With the daemon running, use
`crosshead memory failed list --profile <name>` to see IDs and counts without
printing memory contents. Once the cause is resolved,
`crosshead memory failed retry <id> --profile <name>` requeues the same paid
request subject to current permissions, identity, budget and backoff.
`crosshead memory failed discard <id> --profile <name>` removes the local
failed copy permanently. Older versions only recorded failure metadata.
