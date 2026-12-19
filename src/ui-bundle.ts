// SPDX-License-Identifier: AGPL-3.0-or-later
// The web UI's script, bundled when Dealscope itself is built or loaded (design §4, "Frontend").
// app.ts imports this as a macro, so the bundle is inlined: the executable embeds it, and running
// from source bundles it at start-up. Bun.build can't run inside a macro, so this calls the CLI.
import { join } from "node:path";

export function bundleUi(): string {
  const entry = join(import.meta.dir, "ui", "main.ts");
  const p = Bun.spawnSync(
    [process.execPath, "build", entry, "--target=browser", "--format=esm", "--minify"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } },
  );
  if (p.exitCode !== 0) {
    throw new Error(`bundling the web UI failed:\n${p.stderr.toString()}${p.stdout.toString()}`);
  }
  return p.stdout.toString();
}
