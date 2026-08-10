import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const BUILD_DIRECTORIES = ["dist", "build", "out"];

export async function prepareGameRoot(options) {
  const sourceRoot = resolve(options.root);
  const path = options.path || "/index.html";
  const metadata = await stat(sourceRoot).catch(() => null);
  if (!metadata?.isDirectory()) {
    throw new Error(`game root is not a directory: ${sourceRoot}`);
  }

  if (await isRunnableEntry(sourceRoot, path)) {
    return { sourceRoot, runtimeRoot: sourceRoot, built: false, installed: false };
  }
  if (options.autoBuild === false) {
    throw new Error(
      `game entry ${path} is not directly runnable under ${sourceRoot}; automatic build is disabled`
    );
  }

  const packagePath = join(sourceRoot, "package.json");
  const packageJson = await readJsonIfPresent(packagePath);
  if (!packageJson?.scripts?.build) {
    throw new Error(
      `game entry ${path} is not directly runnable under ${sourceRoot}, and package.json has no build script`
    );
  }

  let installed = false;
  if (!(await exists(join(sourceRoot, "node_modules")))) {
    const installArgs = await exists(join(sourceRoot, "package-lock.json"))
      ? ["ci"]
      : ["install"];
    console.log(`[prepare] dependencies missing; running npm ${installArgs[0]} in ${sourceRoot}`);
    await runCommand(npmCommand(), installArgs, sourceRoot);
    installed = true;
  }

  console.log(`[prepare] entry ${path} requires compilation; running npm run build`);
  await runCommand(npmCommand(), ["run", "build"], sourceRoot);

  for (const directory of BUILD_DIRECTORIES) {
    const candidate = join(sourceRoot, directory);
    if (await isRunnableEntry(candidate, path)) {
      console.log(`[prepare] runtime root: ${candidate}`);
      return { sourceRoot, runtimeRoot: candidate, built: true, installed };
    }
  }
  if (await isRunnableEntry(sourceRoot, path)) {
    return { sourceRoot, runtimeRoot: sourceRoot, built: true, installed };
  }
  throw new Error(
    `npm run build completed, but no runnable ${path} was found in dist/, build/, out/, or the source root`
  );
}

async function isRunnableEntry(root, urlPath) {
  const entry = resolveEntry(root, urlPath);
  const metadata = await stat(entry).catch(() => null);
  if (!metadata?.isFile()) return false;
  if (!/\.html?$/i.test(entry)) return true;
  const html = await readFile(entry, "utf8");
  for (const source of scriptSources(html)) {
    if (isExternalScriptSource(source)) continue;

    const cleanSource = source.split(/[?#]/, 1)[0];
    if (!cleanSource) return false;

    let decodedSource;
    try {
      decodedSource = decodeURIComponent(cleanSource);
    } catch {
      return false;
    }

    if (/\.(?:ts|tsx|jsx)$/i.test(decodedSource)) return false;

    const scriptPath = decodedSource.startsWith("/")
      ? resolve(root, `.${decodedSource}`)
      : resolve(dirname(entry), decodedSource);
    const scriptRelativePath = relative(root, scriptPath);
    if (scriptRelativePath.startsWith("..") || isAbsolute(scriptRelativePath)) return false;

    const scriptMetadata = await stat(scriptPath).catch(() => null);
    if (!scriptMetadata?.isFile()) return false;
  }
  return true;
}

function scriptSources(html) {
  const sources = [];
  const pattern = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
  for (const match of html.matchAll(pattern)) {
    sources.push((match[1] ?? match[2] ?? match[3] ?? "").trim());
  }
  return sources;
}

function isExternalScriptSource(source) {
  return source.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(source);
}

function resolveEntry(root, urlPath) {
  const cleanPath = decodeURIComponent(String(urlPath).split(/[?#]/, 1)[0]);
  const entry = resolve(root, `.${cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`}`);
  if (relative(root, entry).startsWith("..")) {
    throw new Error(`game path escapes root: ${urlPath}`);
  }
  return entry;
}

async function readJsonIfPresent(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`failed to read ${path}: ${error.message}`);
  }
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}

function runCommand(command, args, cwd) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`${command} ${args.join(" ")} exited with ${code ?? signal}`));
    });
  });
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}
