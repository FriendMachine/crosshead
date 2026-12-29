# Local hot memory with background sync

Local hot sync is the default beginning with v0.5.0-alpha.7. The server must
run migration 0034 and enable `CROSSHEAD_HOT_SYNC_ENABLED=true`; participating
devices use protocol 2 for readable sync. Encrypted sync requires an updated server and protocol 3 clients. The daemon owns this decision. Set
`CROSSHEAD_HOT_SYNC_ENABLED=false` in its environment only for an intentional
rollback to the previous hosted hook path.

## Encrypted hot sync

By default, choosing a synced profile lets the service read working memory. Linking it to an account lets the Work page show projects and session summaries. Local-only profiles keep their own memory on the device. **Encrypted hot sync** lets updated clients share recent work without giving the service the contents of their signed checkpoints.

Run this preview with the local daemon running. It makes no change.

```sh
crosshead memory sync encrypt --profile work
```

1. Check the identity printed in the preview. The switch is one-way for all profiles using that public key on this service. Upgrade every client, stop the other devices and let outstanding sync finish. Old clients can still send readable requests before the server rejects them.
2. Keep an encrypted backup of the profile configuration and matching secret file (normally `~/.crosshead/config/secrets/work.json`). Verify you can restore it on a trusted device. Never put the private key into the Work page, a support request or an agent prompt.
3. Enable encryption and check migration progress.

```sh
crosshead memory sync encrypt --profile work --confirm-key-backup
crosshead memory sync --profile work
crosshead inspect --profile work
```

The client checks service support first. It then records the requirement before sending the activation request. The server locks out readable writes and hides Work details for that identity. The client verifies and encrypts existing signed sync documents in batches, including other profile names and reset markers. A failed connection or interrupted migration can leave some old rows readable in storage. Run the same confirmation again to resume. Check for `encryption: end_to_end` and zero remaining scopes. `heldReadableUploads` counts old queued uploads retained on this device. They stay local. After an offline restart the client reports `encryption_required` until it can verify the service again. An `encryption_required` status means the client has pinned the requirement and has yet to confirm completion. Local changes stay queued on failure.

If a previous record fails signature verification, the client continues with the other records and reports the first affected namespace, scope and recovery ID. Verify the profile key and backups. Only if the record cannot be restored, repeat confirmation with `--quarantine-unverified <ID>`. This saves that exact untrusted revision to a private local file and replaces its remote copy with a signed, encrypted empty record. Protect the local file. Its contents are never imported. A different revision needs a new confirmation.

Start the other upgraded clients with the same key and profile name. Check the status on each one before resuming work. If setup has not completed, repeat the confirmation there. A fresh device needs to learn this requirement from the service or be explicitly configured. The local setting survives restarts and blocks a fallback to the readable protocol. Keep hot sync enabled. Do not use the legacy rollback setting with encrypted profiles.

### What changes on the web and on disk

Work shows sync activity. Run `crosshead inspect` locally to see sessions and decisions. The browser never receives the agent signing key. The service sees the public identity, opaque namespaces and scopes, sizes, times and revision counters. It can delay delivery or withhold records. Previous plaintext backups, legacy storage, earlier project names, warm and cold archives, local files, explicit exports and separate tools are outside this migration. The local replica stays readable to your OS account. Encrypted mode suppresses new project-name suggestions and automatic warm and cold uploads on devices that have learned the setting.

If you lose a device, stop Crosshead on the replacement, restore the matching profile configuration and secret from a trusted backup with owner-only permissions, and restart. If no device or backup has the original secret, account recovery cannot decrypt the remote copy. Export any available local history before replacing a profile. A new identity starts separate history. Compromise of the original secret can expose earlier encrypted documents.

The client encrypts the signed envelope using AES-256-GCM with a random 96-bit nonce and a key derived with HKDF-SHA-256. The authenticated metadata binds the public key, namespace, scope, epoch, next revision and operation. An outer Schnorr signature lets the server verify the writer before committing. Clients verify the outer signature, authenticated encryption and inner signed document before merging. The original 128 KiB signed document limit still applies. Base64 and metadata increase the encrypted request size.

## What happens locally

A completed lifecycle capture is signed and written atomically, with file and
directory fsync, before it is acknowledged. Hooks read the verified local view;
ordinary hot-context delivery does not wait for authentication or the cloud.
An approved archive task can add a bounded paid recall request to a matching
turn. The request runs outside the lifecycle lock, as do archive uploads.
Local-only profiles continue to use their local hot memory.

Pending checkpoints have a separate durable outbox. They survive restart,
network failure, and retry exhaustion, even when they no longer fit the recent
context view. Each upload is at most 128 KiB; recent context retains at most 12
checkpoints and 30,000 characters, with the existing 4,200-character prompt
budget. After the newest checkpoint, the latest three explicit saves of each
workspace (six in all, within half the character budget) are kept ahead of
other history, so newer turns do not evict them. Devices still on an older
client retain by recency and can drop them until they upgrade. Local-only
profiles (no hot sync) also keep history that is still being delivered to
sessions ahead of idle, merely recent history; synced profiles do not, so that
every device retains the same set. The store allows 64 MiB per identity and API origin. A full or unwritable
store fails the new capture explicitly and preserves existing pending captures.

In Claude Code and Codex with memory in `assist` or `auto` mode, a request is saved when you
send it, before any work happens. With source excerpts on, supported file reads, edits and
shell commands then add the agent's latest notes (up to 3,000 characters), excerpts of what it
read (within the limits above), and up to 20 files its edit tools changed. If a usage limit,
crash or closed terminal ends the turn without a final response, the next session gets what
was saved up to that point. This is a best-effort summary: it does not include later notes,
files changed by shell commands, or the conversation itself. With source excerpts off, only
the request is saved.

A new session's first prompt is offered unfinished work from the last seven days. Asking it
to continue, or naming the task, brings it up even if another session has finished since.
Saying "continue" in the same session keeps the original request, anything you added since,
the latest notes and the edits together in one record, including after several interruptions.

The finished turn replaces all of this. On a synced profile, an update that has not been
uploaded yet is replaced instead of queued. A long turn can still upload its request and
several stages of progress while it runs, and unfinished work has to sync before another
computer can see it. The latest two requests sit outside the checkpoint and character
limits above, so they do not push out a finding. An older client counts them as ordinary
checkpoints until it updates. A notification from the host is not saved as a request, but
work the agent does in response to one is.

If a profile name is given a new key or service while a local write is still queued, the
write is kept in `state/held-hot-*.json` and not delivered to the new identity. Writes queued
before 0.8.3 carry no identity and are delivered as before.

A checkpoint's evidence may carry the git state of the workspace it was
captured in (`evidence.workspace`: HEAD, branch, uncommitted changes, and up to
10 untracked files with content hashes; names that look private are left out), and command output may carry the
commit it ran at. The field is optional and travels inside the opaque evidence,
so older clients ignore it, and it counts toward the same 30,000-character
budget. When the checkpoint is shown in a tree that differs, the prompt gets one
warning line and marks on the affected excerpts. If HEAD has only moved forward on
the same branch (the saved commit is an ancestor), the line just says so, without a
warning. An excerpt of a file that has
changed on disk since (usually edited by the agent itself) is dropped, and the file
is named once instead. Nothing is restored or rewritten. Handoff capsules do not carry it yet.

The daemon is the only writer. Its worker discovers cloud scopes, verifies
signatures, uses conditional reads and writes, and reconciles conflicts. It
prioritizes active workspaces and pending writes while rotating through recovery
scopes. It honors rate-limit Retry-After, retries with bounded exponential
backoff and jitter, and stops scheduling while continuity is paused. Shutdown
waits for in-flight work before releasing the runtime-home ownership lock.

## Scheduled dreaming

After an upgrade, an old pending cold batch that only recorded a profile name
has no verifiable recipient. When due, the runtime saves it privately under
`state/held-cold-<hash>.json` in the runtime home and records the filename
in the action log. It does not upload or automatically replay that file.
Review it locally before deciding whether to keep it. Codex and Claude Code
also ignore unmatched stops, including turns crossing an identity change.

Use `crosshead context dreams capture status` in the project to check whether
new turns can supply evidence. The result shows the selected profile,
workspace, current reason and next command. Add `--profile <name>` when hosts
use different profiles. The command checks local settings without contacting
the service. To inspect the hosted reflection backlog, last run, skip reasons
and dream schedule, use `crosshead context continuity --profile <name>`.

Hot sync alone supplies no evidence to the scheduler. In `assist`, approve
**paid cold ingest** for future turns in this workspace with
`crosshead context dreams capture enable --confirm-paid`. Approval applies
across hosts using the same runtime home, workspace path, profile, identity
and service. An integration can also approve a single lifecycle event with
`allowColdSync: true`, which separately authorizes transcript archiving.
Approving archive recall does not enable dream capture.

In `auto`, eligible turns include the same evidence with existing paid cold
batches by default. Cold ingest currently costs one credit per started KiB
of serialized items. The extra evidence can increase that cost. Use
`crosshead billing status` to check available credits.

- Each completed or failed turn can contribute up to 512 characters of its
  goal (often your prompt) and 2,000 of its summary (often the assistant's
  final reply), plus the outcome and identifiers. These texts can contain code
  or secrets. Known credentials are filtered, with no guarantee of complete
  removal. Dream capture alone excludes transcript items, tool results and
  source excerpts. The ordinary archive policy still applies independently.
- A local turn keeps its null context pack ID. The outcome uses a stable
  `runtime-turn:` reference for scheduled reflection when no live pack was
  delivered. Session stop, repeated callbacks and mid-turn tool captures
  supply no additional outcomes. The daemon does not scan earlier turns or
  request a paid hosted context pack for this.
- The hosted worker can use a model to extract durable memory, update
  continuity and schedule dreams. It applies signal, interval, budget and
  review-backlog limits across the hosted identity. A completed run can
  produce no proposals. Review pending proposals with
  `crosshead context dreams inspect --status pending`.
- `crosshead context dreams capture disable` stops this workspace's future
  dream capture and cancels queued evidence on the next flush. It cannot
  withdraw an in-flight request, delete hosted memory or cancel work already
  scheduled. It leaves separate archive permissions unchanged.
- Off, manual, local-only profiles, paused continuity, disabled cold sync
  and restrictive policy or budget settings can prevent capture. Check
  `crosshead events` for skips or failed uploads. A pause holds queued work
  until resumed. These controls apply to the default hot-sync path.

## When paid memory uploads pause

If Crosshead needs more credits, the daemon keeps queued cold batches and
warm writes on disk. It pauses paid memory uploads for that agent on that
service. Hot sync and other agents can continue. Run `crosshead billing status`
to check funding and `crosshead events` to see why uploads paused.

The daemon checks the account after five minutes. If the agent still lacks
the credits for the pending upload, it waits another five minutes. The
account endpoint reports the agent's own balance. For organization funding
or credentials without billing access, the daemon tries one queued upload
after the wait to check whether it can proceed. A spending policy denial
delays that check for 15 minutes.

On HTTP 429, the daemon waits for the affected route's `Retry-After` deadline
or one minute if the service gives no delay. A restart or forced flush
respects these pauses. Rejected attempts leave the ordinary retry budget
intact. When sending resumes, the daemon spaces out queued uploads and
rechecks the original identity and current permissions before sending.

An older queued write without a recorded destination stays local in a
`held-cold-*` or `held-warm-*` file in the runtime state directory. The
daemon cannot safely assign it to the agent now using that profile name.

## Verified archive recall

From the workspace, preview the complete saved task and verify its requirements
and corrections. The preview requests a paid context pack. Approving its
displayed, one-use digest opts this runtime home and profile into paid recall on
turns with the same task text in Codex, Claude Code, Antigravity CLI, Hermes, OpenCode, Pi, and Oh My Pi
in assist or auto mode. Use `--profile` when the host uses a different profile
from the workspace or runtime default. Add `--host` to the preview to use
records restricted to that host. A preview without a host uses records shared
across hosts. Use the same `--host` or explicit profile for preview and approval
if the workspace has multiple host profiles. For existing Oh My Pi installations,
rerun `crosshead install omp` after updating to refresh the project extension.

```sh
crosshead context recall preview --goal "Repair payment retries without duplicate charges"
crosshead context recall approve --pack-id <id> --sha256 <digest>
crosshead context recall list
crosshead context recall revoke --task <task-id>
```

Both newly saved and existing scoped records can be reviewed. Preview and
approve the next revision with the same task text and host selection to replace
the previous approval. Revoke the old approval if you change the task text.
Approvals and preview receipts are local to each runtime home. Review the
snapshot on each machine where you want it recalled. Use
`crosshead context recall revoke --all` to clear this profile and workspace’s
approvals and pending previews, including when the local approval file is damaged.

A matching turn gets up to three whole archive excerpts and a separate
4,000-character allowance. Crosshead checks the complete set against the
current local approval, including after the request returns. A missing
correction, a changed source, denial by local policy, payment failure or
a request deadline leaves the turn with its ordinary hot context.

After a turn verifies, the snapshot is kept locally (`recall-cache.json` in the
approval directory). The next matching turn is served from it at once if it
still matches the approval digest and was verified live within the last hour,
and the paid recall request runs in the background, so each served turn still
makes one billed request. If that request does not verify (a superseded or
missing record, payment failure, deadline), the cached snapshot is dropped and
the following turn waits for a live answer, as before; a turn that overlaps a
pending revalidation waits for it. So a changed record, or a failed payment,
can let one cached turn through before it is withheld. A cached turn carries no
pack id; the background pack is recorded in the activity log. Revoking an
approval discards the cache.

## Multiple machines and commands

Use the same identity and profile name on both machines. Keep the private key in
each machine's local secret store. The server never supplies it. Profile names
produce separate opaque namespaces. API origins and identities have separate
local stores.

Git workspaces use an identity-keyed digest of a sanitized origin remote, so
SSH and HTTPS clones of the same repository map together. Paths, remote
credentials, and explicit workspace labels are not uploaded as workspace IDs.

So that your console can show readable projects, the client separately sends a
short name for each project that has synced steps: the `workspace link` name, or
the project's folder name. It never sends a path or your home folder's name. A
name you set in the console always wins. Set `CROSSHEAD_SHARE_PROJECT_NAMES=false`
in the daemon's environment, then restart it, to send no names.
For a project without a matching remote, link each clone before capturing:

```sh
crosshead workspace link --name my-project --workspace-root /path/to/project
crosshead memory sync
crosshead status --json
crosshead doctor --json
crosshead memory hot --inspect
crosshead memory hot reset --scope <scope-from-memory-sync>
```

These controls support `--home` and `--profile`. Mutation and inspection commands
use the authenticated local daemon. `status` exposes pending count and scopes,
oldest pending timestamp, last successful sync, remote revision and epoch,
conflicts, reset-discard counts, and safe error codes. “Saved locally” means
cloud synchronization is still pending; it is not a cloud acknowledgment.

Reset hides the local scope immediately, then increments its cloud epoch when
online. A returning device discards its old-epoch captures instead of uploading
them. Other devices can still read their offline copy until they reconnect.
Captures for a pending-reset scope fail explicitly until the reset syncs.

Distinct findings merge by stable event ID. Same-ID divergent content remains
inspectable under deterministic conflict variants. Explicit `supersedes` and
`conflictsWith` references are preserved; disputed claims are withheld from
automatic prompts. The client does not infer semantic contradictions from text.
Hot retention remains bounded, so use the existing archive for permanent history.
Default synced documents are signed and readable by the service. See [encrypted hot sync](#encrypted-hot-sync) for an alternative.

## Existing installations and rollback

Verified legacy checkpoints for a known local workspace are imported once, only
when its revisioned scope is absent. Later legacy updates produce a persistent
mixed-version warning; upgrade every device before relying on cross-device
continuity. Legacy writers use a separate endpoint and cannot overwrite the
revisioned store. Unmapped remote workspaces remain inspectable until linked
locally and never enter an unrelated workspace's prompt.

Unsent legacy queue checkpoints are imported into the fsynced outbox before
new uploads. Their exact original snapshots remain in private
`legacy-recovery-*.json` files, listed by `legacyRecoverySnapshots` in sync
status. These bounded recovery copies protect ambiguous work if first discovery
reveals a reset on another machine. Unsupported snapshots and snapshots with a
known reset remain queued for explicit recovery; they do not block other
profiles' local hooks. Do not automatically re-upload recovery copies after a
reset without deciding whether they predate the deletion.

Deploy the server capability before releasing the client. If the server gate is
disabled or the server is rolled back, leave the client gate enabled: local
capture/read continues, pending uploads remain durable, and status reports the
sync problem. Turning off the client gate explicitly returns to legacy behavior;
it does not merge or upload the new outbox. Re-enabling it resumes that outbox.

## Verification and release boundary

Tests cover offline restart beyond ten retries; an outbox larger than an upload;
concurrent capture/upload; two-device merging; reset resurrection; quota and disk
failure; tampered signatures; workspace/profile/identity isolation; migration;
Retry-After; and conflict withholding. The compiled daemon test uses SIGKILL
between capture and read, then verifies Codex, Claude Code, and Pi context through
its authenticated local API, including reset and ownership controls.

Each launch candidate requires public release and deployment validation: tagged artifacts, production installer/update/rollback checks, a real
two-device production run, and authenticated production capacity measurements.
Local test latency is development evidence, not a production capacity claim.

## Review fixes in alpha.3 (protocol 2)

The server advertises capability version 2. Upload and reset requests include
`protocol_version: 2`; the server rejects earlier/missing mutation versions with
426 `hot_sync_upgrade_required`. Upgrade every experimental alpha device before
resuming sync. Older alpha clients stop at capability discovery and keep their
local outbox. Signed v1 documents already stored by alpha.2 remain readable.

The verified cloud CAS revision is authoritative for acknowledged history.
Clients merge only their durable, unacknowledged captures into it, rather than
unioning an obsolete acknowledged snapshot back into newer cloud state. This
allows retiring device watermarks once none of that device's checkpoints remain
in the bounded view. Vectors therefore track at most the 12 retained checkpoint
devices, not every installation ever used. A returning installation first reads
the current revision, retains its genuine pending work, and cannot restore
pruned acknowledged checkpoints from its old base. Device sequences are retained
provenance within that bounded view, not lifetime counters.

Same-ID divergent pending captures become deterministic conflict variants,
including a retry after a lost acknowledgment. Upload acknowledgment removes
only the specific signed outbox record that was sent. A conflict group too large
to fit the hot budget fails explicitly, retains its outbox records and verified
conflict evidence, and requires inspection/reset instead of evicting a variant
and claiming success.

Signed `withheld` and `superseded` ID sets retain suppression for each surviving
checkpoint even if the checkpoint declaring the relationship is pruned. These
sets are compacted with the retained view; hot memory is still bounded history.
A lone surviving conflict variant stays marked as disputed.

Pending resets run before legacy migration; ordinary captures upload only after
migration succeeds. Legacy checkpoints enter the durable outbox before a new
capture can create the first cloud revision, including after a restart. If legacy
discovery or import fails, ordinary uploads wait for a successful retry while
pending resets can still proceed. Migration checks for pending reset both before
and after its awaited read. A reset failure does not stop other selected scopes
from attempting their sync. Neither a reset before first import nor a reset
racing that read can repopulate the cleared scope.

Conditional-read ETags bind identity, namespace, scope, epoch and revision.
Server responses include `Vary: Authorization`. The service applies both an IP
allowance before authentication (including invalid credentials) and a verified
identity allowance after authentication; creating sessions cannot multiply it.
These counters are per server process, as with the existing limiter; aggregate
multi-instance capacity still requires deployment measurement.

## Requesting hosted private-memory deletion

Email `support@crosshead.sh` with the agent's public `npub`. Support sends a
short-lived deletion challenge. Run the supplied command on the machine holding
that identity:

```sh
crosshead sign-deletion-challenge '<challenge>' --confirm erase-private-memory --json
```

The CLI checks the challenge's purpose, identity, server and expiry against the
local profile. Send the resulting signed proof to support; the private key stays
on your machine. This authorizes deletion of that identity's hosted private
memory across profiles and namespaces, and permanently disables the cloud
identity so an old device cannot upload it again. Local files remain on your
machines. Shared organizations, public publications and required financial
records have separate ownership and retention rules.
