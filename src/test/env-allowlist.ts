// Tests run in whatever shell launched them — a CodeHydra workspace terminal
// (GIT_OPTIONAL_LOCKS, `_CH_*` plumbing, `CH_*` config overrides), a Claude
// session (`CLAUDE_CODE_*`), pnpm (`npm_*`). An allowlist, not a denylist: a
// test sees what the OS and the tools it spawns need, plus what it sets up
// itself, and a new kind of leak cannot slip in unnoticed. Runs before any
// worker is forked. Names compare case-insensitively (Windows env is).
const ALLOWED_ENV = new Set(
  [
    // Processes and tools (git, node, the real claude/opencode binaries)
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TERM",
    "TZ",
    "LANG",
    "LANGUAGE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_RUNTIME_DIR",
    // Windows system
    "PATHEXT",
    "COMSPEC",
    "SYSTEMROOT",
    "WINDIR",
    "SYSTEMDRIVE",
    "OS",
    "USERPROFILE",
    "USERNAME",
    "USERDOMAIN",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "PSMODULEPATH",
    // Without it, a runner image's PowerShell rebuilds its module cache on
    // every start (~24s), and the blocking-process scan times out.
    "PSMODULEANALYSISCACHEPATH",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    // The pkg base-binary cache CI restores (.github/actions/setup). Without it
    // every Windows run downloads the binary, and a failed download makes pkg
    // compile Node from source for 40+ minutes.
    "PKG_CACHE_PATH",
    // Network: proxies and corporate CAs
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // Test runner and CI (timeouts widen under CI)
    "CI",
    "NODE_ENV",
    "TEST",
    "FORCE_COLOR",
    "NO_COLOR",
  ].map((name) => name.toUpperCase())
);

/** Delete every variable a test must not see from `env`. */
export function stripTestEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (ALLOWED_ENV.has(name) || name.startsWith("LC_") || name.startsWith("VITEST")) continue;
    delete env[key];
  }
}
