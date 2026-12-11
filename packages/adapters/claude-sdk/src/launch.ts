/**
 * `@tacet/adapter-claude-sdk/launch`: what launching a Claude Code Worker needs, without the
 * Agent SDK. The PTY adapter (#15) runs the same binary interactively and uses these too.
 */
export {
  AuthRoutingError,
  authEnv,
  type ClaudeAuthRoute,
  claudeEnvAllow,
  SubprocessScrubError,
  withSubprocessScrub,
} from './auth.js';
export { removeClaudeConfigDir, repoOf, sweepClaudeConfigDirs } from './config-dirs.js';
export { removeMcpConfig, writeMcpConfig } from './mcp-config.js';
export {
  gitDirs,
  mergeSettings,
  type NarrowedSandbox,
  type NeededPath,
  narrowedSandbox,
  READ_BLOCK_ROOTS,
  SCRUB_WRITE_ROOTS,
  type SessionSandbox,
  sessionSandbox,
  toolchainReads,
} from './narrow.js';
export {
  ANCESTOR_PLACEHOLDERS,
  CHECKOUT_RESIDUE,
  HOME_PLACEHOLDERS,
  liveMountCheck,
  type MountCheck,
  placeholderSnapshot,
  removeSandboxPlaceholders,
  removeSandboxResidue,
  residueSnapshot,
  SANDBOX_ENV,
  SANDBOX_MOUNT_POINTS,
  SANDBOX_PLACEHOLDERS,
  type SandboxResidue,
} from './placeholders.js';
export {
  CLAUDE_TMP_BUDGET,
  claudeTmpEnv,
  type HeldResidue,
  makeClaudeTmpdir,
  refuseSharedCwd,
  releaseClaudeTmpdir,
  releaseSessionResidue,
  sweepClaudeTmpdirs,
} from './private-tmp.js';
