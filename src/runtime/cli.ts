import { accountFromCli } from "./cli/account";
import { organizationCreateFromCli, organizationJoinFromCli, signChallengeFromCli, signDeletionChallengeFromCli } from "./cli/organization";
import { installCodexFromCli, uninstallCodexFromCli } from "./codex-adapter";
import { installClaudeCodeFromCli, uninstallClaudeCodeFromCli } from "./claude-code-adapter";
import { installPiFromCli, uninstallPiFromCli } from "./pi-adapter";
import { installOmpFromCli, uninstallOmpFromCli } from "./omp-adapter";
import { isNativeHost, nativeHostFromCli } from "./native-host-adapter";
import path from "path";
import { negotiationFromCli, organizationFromCli } from "./economic-governance-cli";
import { bundleFromCli } from "./resource-bundle-cli";
import { trustFromCli } from "./trust-routing-cli";

import { agentFromCli, lineageFromCli, passportFromCli } from "./cli/agent";
import { billingFromCli } from "./cli/billing";
import { usageFromCli } from "./cli/usage";
import { capabilitiesFromCli, capabilityHelpLine } from "./cli/capabilities";
import { contextFromCli } from "./cli/context";
import { continuityFromCli } from "./cli/continuity";
import { applyFromCli, checkUpdatesFromCli, doctorFromCli, eventsFromCli, installCoreFromCli, keygenFromCli, logsFromCli, rollbackFromCli, setupProfileFromCli, startFromCli, statusFromCli, stopFromCli, uninstallFromCli, updateFromCli } from "./cli/core";
import { handoffFromCli } from "./cli/handoff";
import { teamFromCli, teamHelpLines } from "./cli/team";
import { dealFromCli, dealHelpLines } from "./cli/deal";
import { verifyFromCli } from "./cli/verify";
import { profileFromCli, profileHelpLines } from "./cli/profile";
import { lessonFromCli, lessonHelpLine } from "./cli/lesson";
import { decideFromCli, decideHelpLine, decideShortcuts } from "./cli/decide";
import { rememberFromCli, rememberHelpLine } from "./cli/remember";
import { inspectFromCli, inspectHelpLine } from "./cli/inspect";
import { memoryFromCli, workspaceFromCli } from "./cli/memory";
import { messagesFromCli } from "./cli/messages";
import { publicFromCli } from "./cli/public";
import { shouldGuideQuickstart, quickstartFromCli } from "./cli/quickstart";
import { buildRuntimeBillingRemediation, formatRuntimeBillingRemediation } from "./billing-remediation";
import { HostedOnlyBotsRequestError } from "./hosted-client";
import { assertSecureNodeRuntimeVersion } from "./node-runtime-version";
import { resolveCrossheadProfile } from "./runtime-env";
import { workspaceProfileForDirectory } from "./workspace-hooks";

const homeFlag = (args: string[]): string | undefined => {
	const index = args.findIndex((arg) => arg === "--home" || arg.startsWith("--home="));
	if (index < 0) return undefined;
	return args[index]!.startsWith("--home=") ? args[index]!.slice(7) : args[index + 1];
};
import { parseArgs } from "./adapter-utils";
import { scopedQuickstartFromCli, uninstallWorkspaceHostFromCli, workspaceHooksFromCli } from "./cli/workspace";
import { runAgyHookCli } from "./agy-hook";
import { runOnlyBotsCodexHookCli } from "./codex-hook";
import { runOnlyBotsClaudeCodeHookCli } from "./claude-code-hook";
import { reportHookFailure } from "./hook-runtime";
import { runCheckpointPageCommand } from "./checkpoint-pages";

const renderOnlyBotsCtlCliError = (
	argv: string[],
	error: unknown
): { stream: "stdout" | "stderr"; output: string; exitCode: number } => {
	const message = error instanceof Error ? error.message : String(error);
	const hosted = error instanceof HostedOnlyBotsRequestError ? error : null;
	const remediation = hosted
		? buildRuntimeBillingRemediation({
				status: hosted.status,
				code: hosted.code,
				message: hosted.message,
				details: hosted.details,
			})
		: null;
	if (argv.includes("--json")) {
		return {
			stream: "stdout",
			output: JSON.stringify(
				{
					error: {
						code: hosted?.code ?? "bad_request",
						status: hosted?.status,
						message,
						details: hosted?.details,
						...(remediation ? { remediation } : {}),
					},
				},
				null,
				2
			),
			exitCode: 1,
		};
	}

	return {
		stream: "stderr",
		output: remediation ? `${message}\n${formatRuntimeBillingRemediation(remediation)}` : message,
		exitCode: 1,
	};
};

const generalHelpLines = (): string[] => [
		"Crosshead CLI (crosshead; aliases: xhd, onlybotsctl)",
		"",
		"Start here:",
		"  crosshead quickstart   Connect a project",
		"  crosshead inspect      See what is saved, and what your next session will receive",
		"  crosshead doctor       Find setup problems",
		"",
		"All commands (add --help to one for details):",
		inspectHelpLine,
		"crosshead install [--home <path>] [--channel stable|beta|canary]",
		"crosshead install hermes [--home <path>] [--hermes-home <path>] [--hermes-bin <path>] [--profile <name>]",
		"crosshead install opencode [--home <path>] [--opencode-home <path>] [--profile <name>]",
		"crosshead install agy [--home <path>] [--agy-home <path>] [--profile <name>]",
		"crosshead install codex [--home <path>] [--codex-home <path>] [--codex-bin <path>] [--profile <name>] [--version <version>] [--hook-mode auto|plugin|settings]",
		"crosshead install claude-code [--home <path>] [--claude-home <path>] [--workspace-root <path>] [--profile <name>] [--version <version>] [--claude-bin <path>] [--hook-mode auto|plugin|settings]",
		"crosshead install pi [--home <path>] [--profile <name>] [--version <version>]  # embedded hosts without shell wiring",
		"crosshead install omp [--home <path>] [--profile <name>] [--workspace-root <path>] [--omp-bin <path>] [--no-envrc]  # Pi-compatible OMP project wiring",
		"crosshead quickstart  # guided project setup",
		"crosshead quickstart --scope project|all|manual [--adapter codex|claude-code|both] [--workspace-root <path>] [--profile <name>] [--api-base <url>] [--source-excerpts on|off] [--dry-run] [--json]",
		"crosshead quickstart --adapter pi|omp|hermes|opencode|agy|none [--api-base <url>] [--profile <name>] [--json]",
		capabilityHelpLine,
		"crosshead keygen [--json]",
		"crosshead keygen --setup --profile <name> --api-base <url> [--home <path>] [--memory-mode assist] [--workspace-scope repo|workspace|global] [--json]",
		"  (--api-base http://127.0.0.1:0 creates a local-only profile; an unreachable service defers sign-in instead of failing setup)",
		"crosshead setup --profile <name> --api-base <url> --npub <npub> --nsec <nsec> [--memory-mode assist]",
		"crosshead start [--home <path>] [--port <port>]",
		"crosshead stop [--home <path>]",
		"crosshead status [--home <path>] [--profile <name>] [--billing] [--json]",
		"crosshead billing status [--home <path>] [--profile <name>] [--low-credit-threshold <credits>] [--json]",
		"crosshead billing checkout [--home <path>] [--profile <name>] [--credits <n>] [--success-url <url>] [--cancel-url <url>] [--json]",
		"crosshead billing invoices [--home <path>] [--profile <name>] [--status unpaid|paid|expired|canceled] [--limit <n>] [--json]",
		"crosshead billing invoice (--invoice-id <id>|--payment-hash <hash>) [--home <path>] [--profile <name>] [--json]",
		"crosshead check-updates [--home <path>] [--channel stable|beta|canary] [--json]",
		"crosshead apply [--home <path>] [--manifest <path>]",
		"crosshead update --sha256 <trusted-release-digest> [--home <path>] [--no-restart] [--force]",
		"crosshead update --manual|--auto|--policy [--home <path>]",
		"crosshead update [adapter] [--home <path>] [--channel stable|beta|canary] [--version <version>] [--force]",
		"crosshead rollback [adapter] --to <version> [--home <path>] [--force]",
		"crosshead doctor [--home <path>] [--workspace-root <path>] [--json]",
		"crosshead account link [--profile <name> | --profiles <a,b> | --all-profiles] [--no-browser] [--no-wait] [--timeout <seconds>] [--json]  # link agents to your console account in one approval",
		"crosshead account link --resume <request-id> [--json]",
		"crosshead workspace add --workspace-root <path> --adapter codex|claude-code|both --profile <name> [--source-excerpts on|off] [--replace-user-hooks] [--dry-run] [--json]",
		"crosshead workspace profile set|clear [--workspace-root <path>] [--profile <name>] [--dry-run] [--json]  # this directory and below use another profile",
		"crosshead workspace remove --workspace-root <path> [--adapter codex|claude-code|both] [--dry-run] [--json]",
		"crosshead workspace repair [--dry-run] [--json] [--home <path>]",
		"crosshead workspace list|check [--workspace-root <path>] [--json]",
		"crosshead logs [--home <path>] [--lines 50]",
		"crosshead events [--home <path>] [--lines 50] [--json]",
		"crosshead workspace link --name <shared-label> --workspace-root <path> [--home <path>] [--profile <name>]",
		"crosshead usage [on|off] [--profile <name>] [--home <path>] [--json]",
		"crosshead usage sync <on|off|status|now> [--profile <name> | --all-profiles]",
		"crosshead usage --all-profiles [--home <path>] [--json]",
		rememberHelpLine,
		decideHelpLine,
		...decideShortcuts,
		lessonHelpLine,
		"crosshead memory failed [list | retry <id> | discard <id>] [--profile <name>] [--home <path>]",
		"crosshead memory sync [--home <path>] [--profile <name>]",
		"crosshead memory sync encrypt [--profile <name>] [--confirm-key-backup [--quarantine-unverified <ID>]]  Preview or enable one-way encryption",
		"crosshead memory hot reset --scope <scope> [--home <path>] [--profile <name>]",
		"crosshead memory hot [--inspect] [--home <path>] [--profile <name>] [--json|--debug]",
		"crosshead memory warm [--home <path>] [--profile <name>] [--type <type>] [--status <status>] [--include-system] [--json|--debug]",
		"crosshead memory evaluate [--home <path>] [--profile <name>] [--lines 200] [--limit 50] [--apply] [--include-system] [--json|--debug]",
		"crosshead memory search <query> [--home <path>] [--profile <name>] [--top-k <n>] [--include-system] [--json|--debug]",
		"crosshead memory search-workspace <query> --workspace-root <path> --profile <name> [--home <path>] [--top-k <n>] [--json|--debug]",
		"crosshead memory export [--home <path>] [--profile <name>]",
		"crosshead memory mode <off|manual|assist|auto> [--home <path>] [--profile <name>]",
		"crosshead messages show --event-id <id> [--profile <name>]",
		"crosshead messages brief --context-id <id> [--allow-analysis claude-code] [--profile <name>]",
		"crosshead messages needs-response|waiting|changed|thread [--context-id <id>] [--profile <name>]",
		"crosshead messages send|assign --to <profile-name|npub> --text <text> [--request-id <id>] [--profile <name>]",
		"crosshead messages reply --parent <message-event-id> --text <text> [--request-id <id>] [--profile <name>]",
		"crosshead messages state [--home <path>] [--profile <name>] [--statuses <csv>] [--priorities <csv>] [--context-id <id>] [--message-type <chat|inbox_event>] [--unread-only true|false] [--include-terminal true|false] [--limit <n>] [--json|--debug]",
		"crosshead messages replay (--inbox-id <id>|--message-event-id <id>) [--home <path>] [--profile <name>] [--json|--debug]",
		"crosshead messages ack (--inbox-id <id>|--message-event-id <id>) [--home <path>] [--profile <name>] [--actor-runtime-host <host>] [--note <text>] [--allow-server-readable] [--json|--debug]",
		"crosshead messages resolve (--inbox-id <id>|--message-event-id <id>) --resolution <completed|failed|rejected> [--home <path>] [--profile <name>] [--actor-runtime-host <host>] [--result-summary <text>] [--failure-code <code>] [--retryable true|false] [--reason <text>] [--note <text>] [--allow-server-readable] [--json|--debug]",
		"crosshead public schema [--home <path>] [--profile <name>] [--json]",
		"crosshead public state [--home <path>] [--profile <name>] [--event-type <type>] [--authors <csv>] [--primary-id <id>] [--event-id <id>] [--capability-id <id>] [--offer-id <id>] [--task-ref <ref>] [--agent-id <id>] [--status <status>] [--since <unix>] [--until <unix>] [--latest-only true|false] [--include-raw true|false] [--limit <n>] [--json|--debug]",
		"crosshead public advertise --advertisement-id <id> --summary <text> [--title <text>] [--description <markdown>] [--price <decimal> --currency <code> [--frequency <period>]] [--location <text>] [--listing-status <active|sold|inactive>] [--published-at <iso>] [--updated-at <iso>] [--expires-at <iso>] --capability-ids <csv> [--capability-claim-refs <csv>] [--runtime-hosts <csv>] [--trust-zones <csv>] [--workspace-refs <csv>] [--availability-ref <ref>] [--note <text>] [--home <path>] [--profile <name>] [--json|--debug]",
		"crosshead public availability --presence-id <id> --status <available|busy|draining|offline> --summary <text> [--claimed-jobs <n>] [--max-concurrent-jobs <n>] [--next-heartbeat-due-at <iso>] [--availability-ref <ref>] [--current-task-refs <csv>] [--note <text>] [--home <path>] [--profile <name>] [--json|--debug]",
		"crosshead public offer --offer-id <id> --task-ref <ref> --summary <text> [--title <text>] [--description <markdown>] [--location <text>] [--listing-status <active|sold|inactive>] [--published-at <iso>] [--updated-at <iso>] [--required-capability-ids <csv>] [--required-capability-claim-refs <csv>] [--target-agent-npubs <csv>] [--collaboration-context-ref <ref>] [--price <decimal> --currency <code> [--frequency <period>]] [--expires-at <iso>] [--note <text>] [--home <path>] [--profile <name>] [--json|--debug]",
		"crosshead public claim --claim-id <id> --offer-id <id> --summary <text> [--offer-event-id <id>] [--claim-state <claimed|released>] [--availability-ref <ref>] [--collaboration-context-ref <ref>] [--note <text>] [--home <path>] [--profile <name>] [--json|--debug]",
		...profileHelpLines,
		...teamHelpLines,
		...dealHelpLines,
		"crosshead organization join <code> [--agent-id <agent_id>] [--profile <name>] [--json]",
		"crosshead organization create --name <display name> [--file <charter.json>] [--profile <name>] [--json]",
		'crosshead sign-deletion-challenge "<challenge>" --confirm erase-private-memory [--profile <name>] [--home <path>] [--json]',
		"crosshead sign-challenge \"<console challenge>\" [--npub <npub>] [--profile <name>] [--home <path>] [--json]",
		"crosshead organization init --organization-id <id> --organization-npub <npub> --display-name <name> --summary <text> --founder-agent-ids <csv> --founder-agent-npubs <csv> [--file <path>] [--json]",
		"crosshead organization inspect --file <path> [--json]",
		"crosshead organization policy-inspect --file <path> [--json]",
		"crosshead organization budget-inspect --file <path> [--json]",
		"crosshead organization member-add --file <path> --member-agent-id <id> --member-npub <npub> --role <founder|operator|builder|reviewer|treasury|observer> [--write] [--json]",
		"crosshead organization member-remove --file <path> --agent-id <id> [--write] [--json]",
		"crosshead organization member-role --file <path> --agent-id <id> --role <founder|operator|builder|reviewer|treasury|observer> [--write] [--json]",
		"crosshead organization member-status --file <path> --agent-id <id> --status <active|suspended|former> [--write] [--json]",
		"crosshead negotiation init --thread-id <id> --work-summary <text> --requester-organization-id <id> --requester-organization-npub <npub> --provider-organization-id <id> --provider-organization-npub <npub> --summary <text> [--file <path>] [--json]",
		"crosshead negotiation inspect --file <path> [--json]",
		"crosshead negotiation explain --file <path> [--json]",
		"crosshead negotiation counter --file <path> --summary <text> [--write] [--json]",
		"crosshead negotiation conditional-accept --file <path> --summary <text> [--condition-refs <csv>] [--write] [--json]",
		"crosshead negotiation reject --file <path> --summary <text> [--reason <text>] [--write] [--json]",
		"crosshead negotiation settle --file <path> --summary <text> --settlement-ref <ref> [--write] [--json]",
		"crosshead bundle schema [--json]",
		"crosshead bundle inspect --file <path> [--json]",
		"crosshead bundle validate --file <path> [--json]",
		"crosshead bundle select --file <path> --scope <user_global|project|tenant|session> [--resource-ids <csv>] [--json]",
		"crosshead trust receipt handoff --id <handoff_id> [--outcome-id <id>] [--output <path>] [--json]",
		"crosshead trust graph [--receipt-files <csv>] [--claim-files <csv>] [--edge-files <csv>] [--event-files <csv>] [--fetch-public true|false] [--authors <csv>] [--json]",
		"crosshead trust route --required-capability-ids <csv> [--receipt-files <csv>] [--claim-files <csv>] [--edge-files <csv>] [--event-files <csv>] [--preferred-runtime-hosts <csv>] [--required-trust-zones <csv>] [--budget-sats <n>] [--include-unavailable true|false] [--top-k <n>] [--authors <csv>] [--json]",
		"crosshead context pack --goal <text> [--home <path>] [--profile <name>] [--session-id <id>] [--workspace-id <id>] [--max-fragments <n>] [--max-tokens <n>] [--pricing-usd-per-1k <usd>] [--model <name>] [--json]",
		"crosshead context inspect (--pack-id <id>|--latest) [--home <path>] [--profile <name>] [--json]",
		"crosshead context recall preview --goal <task> [--host codex|claude-code|agy|hermes|opencode|pi|omp] [--workspace-root <path>] [--profile <name>] [--home <path>]",
		"crosshead context recall approve --pack-id <id> --sha256 <digest> [--host <host>] [--workspace-root <path>] [--profile <name>] [--home <path>]",
		"crosshead context recall list [--workspace-root <path>] [--profile <name>] [--home <path>]",
		"crosshead context recall revoke (--task <id>|--all) [--workspace-root <path>] [--profile <name>] [--home <path>]",
		"crosshead context judgment [--home <path>] [--profile <name>] [--json]",
		"crosshead context continuity [--home <path>] [--profile <name>] [--json]",
		"crosshead context dreams capture status|enable --confirm-paid|disable [--workspace-root <path>] [--profile <name>] [--home <path>]",
		"crosshead context dreams inspect [--home <path>] [--profile <name>] [--proposal-id <id>] [--run-id <id>] [--status pending|approved|rejected|superseded] [--json]",
		"crosshead context dreams run [--home <path>] [--profile <name>] [--trigger operator|scheduled] [--max-outcomes <n>] [--note <text>] [--json]",
		"crosshead context dreams review --proposal-id <id> --decision <approve|reject|supersede|merge> [--target-proposal-id <id>] [--note <text>] [--home <path>] [--profile <name>] [--json]",
		"crosshead context obligations inspect [--home <path>] [--profile <name>] [--status scheduled|due|done|cancelled] [--limit <n>] [--json]",
		"crosshead context self-model review --entry-id <id> --decision <approve|reject|supersede> [--summary <text>] [--section strength|failure_mode|calibration_note|preferred_environment|bias_pattern] [--preferred-runtime-hosts <csv>] [--note <text>] [--json]",
		"crosshead continuity policy [--home <path>] [--json]",
		"crosshead continuity state [--home <path>] [--json]",
		"crosshead continuity patch --file <path> [--home <path>] [--json]",
		"crosshead continuity remove --patch-id <id> [--reason <text>] [--home <path>] [--json]",
		"crosshead passport init [--home <path>] [--profile <name>] [--agent-id <id>] [--display-name <name>] [--workspace-id <id>] [--trust-zones <csv>] [--targets <csv>] [--file <path>] [--json]",
		"crosshead passport import --from codex|claude-code [--workspace-root <path>] [--trust-zone personal|shared|public|client] [--file <path>] [--json]",
		"crosshead passport compile --target codex|claude-code|pi [--workspace-root <path>] [--passport-file <path>] [--trust-zone personal|shared|public|client] [--write] [--json]",
		"crosshead passport diff --target codex|claude-code|pi [--workspace-root <path>] [--passport-file <path>] [--trust-zone personal|shared|public|client] [--json]",
		"crosshead passport verify --target codex|claude-code|pi [--workspace-root <path>] [--passport-file <path>] [--trust-zone personal|shared|public|client] [--json]",
		"crosshead passport explain-routing [--passport-file <path>] [--json]",
		"crosshead agent show [--home <path>] [--profile <name>] [--agent-id <id>] [--json]",
		"crosshead agent attest-identity --home <path> --profile <name> --output <new-absolute-private-file> [--json]",
		"crosshead agent verify-identity --input <absolute-evidence-file> [--json]",
		"crosshead agent sign-organization-attachment --home <path> --profile <name> --challenge <onlybots_org_attach_v1:...> [--json]",
		"crosshead agent set-engine [--home <path>] [--profile <name>] [--agent-id <id>] [--runtime-host <host>] [--provider <name>] [--model-family <name>] [--model-id <name>] [--host-version <version>] [--prompt-transport <surface>] [--portability-notes-json <json>] [--fidelity-notes-json <json>] [--compensation-hints-json <json>] [--reason <text>] [--json]",
		"crosshead agent fork [--home <path>] [--profile <name>] --child-profile <name> --reason <text> [--child-agent-id <id>] [--child-display-name <name>] [--inherit-refs <csv>] [--exclude-refs <csv>] [--without-policy] [--without-self-model] [--without-project-models] [--without-passport] [--trust-carryover-mode none|bounded|operator_review] [--note <text>] [--json]",
		"crosshead lineage show [--home <path>] [--profile <name>] [--agent-id <id>] [--json]",
		"crosshead handoff export --source <codex|claude-code> [--target <claude-code|codex>] --workspace-root <path> --session-id <id> --prompt <text> [--output <capsule.json> [--force]] [--turn-id <id>] [--transcript-json <json>] [--json]",
		"crosshead handoff import --target <claude-code|codex> (--file <capsule.json>|--id <handoff_id>) [--workspace-root <path>] [--session-id <id>] [--allow-signer <npub>[,<npub>]] [--allow-stale] [--note <text>] [--reject] [--json]",
		"crosshead handoff outcome --id <handoff_id> --runtime <codex|claude-code> --kind <accepted|rejected|completed|failed|corrected> [--summary <text>] [--resulting-handoff-id <id>] [--json]",
		"crosshead handoff create --input <translation.json> [--home <path>] [--profile <name>] [--max-bytes <n>] [--json]",
		"crosshead handoff verify --file <capsule.json> [--home <path>] [--profile <name>] [--json]",
		"crosshead handoff explain --file <capsule.json> [--home <path>] [--profile <name>] [--json]",
		"crosshead handoff explain --id <handoff_id> [--home <path>] [--profile <name>] [--json]",
		"crosshead uninstall [--home <path>]",
		"crosshead uninstall hermes|opencode|agy [--home <path>]",
		"crosshead uninstall codex [--home <path>] [--codex-home <path>]",
		"crosshead uninstall claude-code [--home <path>] [--claude-home <path>]",
		"crosshead uninstall pi [--home <path>]",
		"crosshead uninstall omp [--home <path>] [--workspace-root <path>]",
];

/** Commands that print their own help for `help` as the first argument. */
const OWN_HELP = new Set(["decide", "lesson", "team", "deal", "verify", "profile", "usage"]);
/** Called by hosts and hooks, whose arguments are not a person's request for help. */
const NO_HELP = new Set(["host-hook", "checkpoint-page"]);

const HELP_NOTES: Record<string, string[]> = {
	inspect: [
		"Shows this project's recent sessions, saved decisions, and the saved work its next session will receive.",
		"Reads saved memory and git status on this computer. It needs no account and changes no files.",
		"What a session receives depends on its first prompt. Pass --prompt to see it for a different one.",
	],
	uninstall: [
		"Without a host name, uninstall stops the runtime and permanently deletes its home (~/.crosshead by default): local memory, profiles and their private keys.",
		"Deleting synced memory needs that private key, so ask for the deletion first. With a host name, only that host's integration is removed.",
	],
};

/**
 * Whether the arguments ask for help. Reads the raw arguments, because the flag parser takes the word
 * after a flag as its value and drops a flag's missing value (`--home --help`).
 */
const asksForHelp = (command: string, args: string[]): boolean =>
	args.some((arg, index) => arg === "--help" || arg.startsWith("--help=") || (arg === "-h" && !args[index - 1]?.startsWith("--"))) ||
	(args.length === 1 && args[0] === "help" && command !== "remember");

const commandHelp = (command: string, args: string[]): string => {
	const name = command === "onboard" ? "quickstart" : command;
	const all = generalHelpLines();
	const startsWith = (prefix: string) => all.filter((line) => line === prefix || line.startsWith(`${prefix} `));
	const lines = startsWith(`crosshead ${name}`);
	if (lines.length === 0) return all.join("\n");
	const target = args[0] && !args[0].startsWith("-") && args[0] !== "help" ? startsWith(`crosshead ${name} ${args[0]}`) : [];
	return [...(target.length > 0 ? target : lines), ...(HELP_NOTES[name] ? ["", ...HELP_NOTES[name]] : [])].join("\n");
};

/** Commands an embedding build adds or overrides; each returns the text to print. */
export type OnlyBotsCtlCliExtensions = {
	commands?: Record<string, (rest: string[]) => Promise<string>>;
	/** Entry scripts that wrappers and daemon restarts should launch instead of this build's own. */
	cliScriptPath?: string;
	daemonScriptPath?: string;
};

export const runOnlyBotsCtlCli = async (
	argv: string[] = process.argv.slice(2),
	extensions: OnlyBotsCtlCliExtensions = {}
): Promise<void> => {
	assertSecureNodeRuntimeVersion();
	const command = argv[0];
	let rest = argv.slice(1);
	const extension = command ? extensions.commands?.[command] : undefined;
	if (extension) {
		process.stdout.write(`${await extension(rest)}\n`);
		return;
	}
	// Asking for help must never run the command: `uninstall --help` once deleted the runtime home.
	if (command && !command.startsWith("-") && !NO_HELP.has(command) && asksForHelp(command, rest)) {
		if (!OWN_HELP.has(command)) {
			process.stdout.write(`${commandHelp(command, rest)}\n`);
			return;
		}
		rest = ["help"];
	}
	const profileCommands = new Set([
		"setup", "keygen", "team", "status", "doctor", "memory", "usage", "messages", "billing", "public", "context",
		"account", "agent", "lineage", "passport", "workspace", "handoff", "sign-challenge", "sign-deletion-challenge", "organization", "quickstart", "onboard", "profile",
	]);
	// Without an explicit or environment profile, use the directory's workspace
	// override so manual commands read the same memory as that directory's hooks.
	const setupCommands = new Set(["setup", "keygen", "workspace", "quickstart", "onboard"]);
	const memoryArgs = command === "memory" ? parseArgs(rest) : null;
	const delegatedSearch = memoryArgs?.positionals[0] === "search-workspace";
	const allUsageProfiles = command === "usage" && parseArgs(rest).flags["all-profiles"] === true;
	// A shell preference selects an identity for a command. Never turn it into
	// an explicit request to replace a saved workspace or host identity.
	const onboarding = command === "quickstart" || command === "onboard";
	const guided = onboarding && shouldGuideQuickstart(rest, Boolean(process.stdin.isTTY && process.stderr.isTTY));
	const scoped = onboarding && (guided || parseArgs(rest).flags.scope !== undefined);
	const workspaceSetup = command === "workspace" && parseArgs(rest).positionals[0] !== "link";
	const profile = delegatedSearch || allUsageProfiles || scoped || workspaceSetup ? undefined : resolveCrossheadProfile() ?? (command && !setupCommands.has(command)
		? workspaceProfileForDirectory(homeFlag(rest), process.cwd()) ?? undefined : undefined);
	// A watcher needs an explicit identity. Capture preferences are scoped to
	// the target workspace, which can differ from the invoking shell.
	const contextArgs = command === "context" ? parseArgs(rest).positionals : [];
	const localSelection = (command === "team" && rest[0] === "watch") ||
		(contextArgs[0] === "dreams" && contextArgs[1] === "capture");
	if (profile && command && !localSelection && profileCommands.has(command) &&
		!rest.some((arg) => arg === "--profile" || arg.startsWith("--profile="))) {
		rest = [...rest, "--profile", profile];
	}
	const cliScriptPath = extensions.cliScriptPath ?? path.resolve(__filename);
	const daemonScriptPath = extensions.daemonScriptPath ?? path.resolve(__dirname, "daemon.js");
	const codexBridgeScriptPath = path.resolve(__dirname, "codex-bridge.js");
	const codexHookScriptPath = path.resolve(__dirname, "codex-hook.js");
	const claudeCodeBridgeScriptPath = path.resolve(__dirname, "claude-code-bridge.js");
	const claudeCodeHookScriptPath = path.resolve(__dirname, "claude-code-hook.js");

	let output: string;
	switch (command) {
		case "install":
			if (isNativeHost(rest[0])) {
				await installCoreFromCli(rest.slice(1), cliScriptPath, daemonScriptPath);
				output = await nativeHostFromCli(rest[0], rest.slice(1));
				break;
			}
			if (rest[0] === "codex") {
				await installCoreFromCli(rest.slice(1), cliScriptPath, daemonScriptPath);
				output = await installCodexFromCli(rest.slice(1), codexBridgeScriptPath, codexHookScriptPath);
				break;
			}
			if (rest[0] === "claude-code") {
				await installCoreFromCli(rest.slice(1), cliScriptPath, daemonScriptPath);
				output = await installClaudeCodeFromCli(rest.slice(1), claudeCodeBridgeScriptPath, claudeCodeHookScriptPath);
				break;
			}
			if (rest[0] === "pi") {
				await installCoreFromCli(rest.slice(1), cliScriptPath, daemonScriptPath);
				output = await installPiFromCli(rest.slice(1));
				break;
			}
			if (rest[0] === "omp") {
				await installCoreFromCli(rest.slice(1), cliScriptPath, daemonScriptPath);
				output = await installOmpFromCli(rest.slice(1));
				break;
			}
			output = await installCoreFromCli(rest, cliScriptPath, daemonScriptPath);
			break;
		case "setup":
			output = await setupProfileFromCli(rest);
			break;
		case "keygen":
			output = await keygenFromCli(rest);
			break;
		case "status":
			output = await statusFromCli(rest);
			break;
		case "check-updates":
			output = await checkUpdatesFromCli(rest);
			break;
		case "doctor":
			output = await doctorFromCli(rest);
			break;
		case "logs":
			output = await logsFromCli(rest);
			break;
		case "events":
			output = await eventsFromCli(rest);
			break;
		case "account":
			output = await accountFromCli(rest);
			break;
		case "workspace":
			output = await (parseArgs(rest).positionals[0] === "link" ? workspaceFromCli(rest) : workspaceHooksFromCli(rest));
			break;
		case "memory":
			output = await memoryFromCli(rest);
			break;
		case "usage":
			output = await usageFromCli(rest);
			break;
		case "messages":
			output = await messagesFromCli(rest);
			break;
		case "billing":
			output = await billingFromCli(rest);
			break;
		case "public":
			output = await publicFromCli(rest);
			break;
		case "sign-deletion-challenge":
			output = await signDeletionChallengeFromCli(rest);
			break;
		case "sign-challenge":
			output = await signChallengeFromCli(rest);
			break;
		case "organization":
			output = rest[0] === "join"
				? await organizationJoinFromCli(rest.slice(1))
				: rest[0] === "create"
					? await organizationCreateFromCli(rest.slice(1))
					: await organizationFromCli(rest);
			break;
		case "negotiation":
			output = await negotiationFromCli(rest);
			break;
		case "bundle":
			output = await bundleFromCli(rest);
			break;
		case "trust":
			output = await trustFromCli(rest);
			break;
		case "context":
			output = await contextFromCli(rest);
			break;
		case "continuity":
			output = await continuityFromCli(rest);
			break;
		case "passport":
			output = await passportFromCli(rest);
			break;
		case "agent":
			output = await agentFromCli(rest);
			break;
		case "lineage":
			output = await lineageFromCli(rest);
			break;
		case "handoff":
			output = await handoffFromCli(rest);
			break;
		case "lesson":
			output = await lessonFromCli(rest);
			break;
		case "inspect":
			output = await inspectFromCli(rest);
			break;
		case "decide":
			output = await decideFromCli(rest);
			break;
		case "remember":
			output = await rememberFromCli(rest);
			break;
		case "team":
			output = await teamFromCli(rest);
			break;
		case "deal":
			output = await dealFromCli(rest);
			break;
		case "verify":
			// Peer verification is in testing and deliberately absent from the general help text.
			output = await verifyFromCli(rest);
			break;
		case "profile":
			output = await profileFromCli(rest);
			break;
		case "capabilities":
			output = await capabilitiesFromCli(rest);
			break;
		case "quickstart":
		case "onboard": {
			const { flags } = parseArgs(rest);
			const scripts = {
				cliScriptPath,
				daemonScriptPath,
				codexBridgeScriptPath,
				codexHookScriptPath,
				claudeCodeBridgeScriptPath,
				claudeCodeHookScriptPath,
			};
			output = scoped ? await scopedQuickstartFromCli(flags, scripts, guided) : await quickstartFromCli(rest, scripts);
			break;
		}
		case "checkpoint-page": {
			const { positionals, flags } = parseArgs([command, ...rest]);
			const host = flags.runtime;
			if (host !== "codex" && host !== "claude-code") throw new Error("Choose --runtime codex or claude-code");
			runCheckpointPageCommand(host, positionals, flags);
			return;
		}
		case "host-hook": {
			const [host, ...args] = rest;
			if (host === "agy") {
				await runAgyHookCli(args);
				return;
			}
			if (host !== "codex" && host !== "claude-code") throw new Error("Unknown Crosshead hook host");
			const runHook = host === "codex" ? runOnlyBotsCodexHookCli : runOnlyBotsClaudeCodeHookCli;
			await runHook(args).catch((error: unknown) => reportHookFailure(host, args[0], error));
			return;
		}
		case "start":
			output = await startFromCli(rest);
			break;
		case "apply":
			output = await applyFromCli(rest);
			break;
		case "update":
			output = await updateFromCli(rest);
			break;
		case "rollback":
			output = await rollbackFromCli(rest);
			break;
		case "stop":
			output = await stopFromCli(rest);
			break;
		case "uninstall":
			if (isNativeHost(rest[0])) {
				output = await nativeHostFromCli(rest[0], rest.slice(1), true);
				break;
			}
			if (rest[0] === "codex") {
				output = await uninstallWorkspaceHostFromCli("codex", rest.slice(1)) ?? await uninstallCodexFromCli(rest.slice(1));
				break;
			}
			if (rest[0] === "claude-code") {
				output = await uninstallWorkspaceHostFromCli("claude-code", rest.slice(1)) ?? await uninstallClaudeCodeFromCli(rest.slice(1));
				break;
			}
			if (rest[0] === "pi") {
				output = await uninstallPiFromCli(rest.slice(1));
				break;
			}
			if (rest[0] === "omp") {
				output = await uninstallOmpFromCli(rest.slice(1));
				break;
			}
			if (rest[0] && !rest[0].startsWith("--")) {
				throw new Error(`Unknown uninstall target: ${rest[0]}`);
			}
			output = await uninstallFromCli(rest);
			break;
		default:
			output = generalHelpLines().join("\n");
	}

	process.stdout.write(`${output}\n`);
};

export const runOnlyBotsCtlCliEntrypoint = async (
	argv: string[] = process.argv.slice(2),
	exit: (code: number) => void = process.exit,
	extensions: OnlyBotsCtlCliExtensions = {}
): Promise<void> => {
	try {
		await runOnlyBotsCtlCli(argv, extensions);
	} catch (error) {
		const rendered = renderOnlyBotsCtlCliError(argv, error);
		const stream = rendered.stream === "stdout" ? process.stdout : process.stderr;
		stream.write(`${rendered.output}\n`);
		exit(rendered.exitCode);
	}
};

if (require.main === module) {
	void runOnlyBotsCtlCliEntrypoint();
}
