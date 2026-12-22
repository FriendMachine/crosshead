// Crosshead runs git in whatever directory a coding session is in, including
// repositories the user only just cloned. A clone cannot carry a .git/config,
// but it can carry a directory laid out as a bare repository, whose config git
// would otherwise obey, including settings that name a command to run.
// Refuse those embedded repositories, and never start a file-system monitor.
export const SAFE_GIT_ARGS: readonly string[] = ["-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false"];
