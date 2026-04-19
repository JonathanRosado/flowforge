import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

function expandHome(p) {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export function resolvePaths(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== "string") {
    throw new Error("resolvePaths: workspaceRoot is required and must be a string");
  }
  const absWorkspace = resolve(workspaceRoot);

  const override = process.env.FLOWFORGE_STATE_DIR;
  let stateDir;
  if (override && override.length > 0) {
    const expanded = expandHome(override);
    // Only absolute paths or ~/-prefixed paths are accepted for the override.
    // Rejecting relative paths prevents surprise behavior when cwd differs from workspace root.
    if (!isAbsolute(expanded)) {
      throw new Error(
        `FLOWFORGE_STATE_DIR must be absolute or start with '~/': got ${override}`,
      );
    }
    stateDir = expanded;
  } else {
    stateDir = join(absWorkspace, ".flowforge");
  }

  return {
    stateDir,
    stateFile: join(stateDir, "STATE.jsonl"),
    gatesDir: join(absWorkspace, "gates"),
  };
}
