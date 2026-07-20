import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPLAYER = join(HERE, "replayer.mjs");

export async function replayTrace(options) {
  const args = [resolve(options.replayer || DEFAULT_REPLAYER), "--trace", resolve(options.trace)];
  if (options.root) args.push("--root", resolve(options.root));
  if (options.url) args.push("--url", options.url);
  if (options.path) args.push("--path", options.path);
  if (options.port) args.push("--port", String(options.port));
  if (options.outputDir) args.push("--output-dir", resolve(options.outputDir));
  if (options.video) args.push("--video", resolve(options.video));
  if (options.screenshot) args.push("--screenshot", resolve(options.screenshot));
  if (options.timeScale) args.push("--time-scale", String(options.timeScale));
  if (options.headed) args.push("--headed");
  args.push("--strict");

  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`replayer exited with ${code ?? signal}`));
    });
  });
}
