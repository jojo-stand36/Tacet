import {
  holdAncestorEntries,
  sharedTempDirs,
} from './packages/adapters/claude-sdk/src/testing/shared-tmp.js';

// Every test session's cwd is under the one temp dir, and test files run in parallel processes.
// On Linux, Claude Code's sandbox makes and deletes mount points for the `.claude/*` and
// `.mcp.json` it denies in each of the cwd's ancestors, and a session in another process can bind
// one just as it is deleted: its command then fails (#424). Held for the run, they are only bound.
export default function setup(): () => void {
  const held = holdAncestorEntries(sharedTempDirs());
  return () => {
    held.release();
  };
}
