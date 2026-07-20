import { readFile, readdir, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";

const DEFAULT_MAX_BYTES = 600 * 1024;
const DEFAULT_MAX_FILE_BYTES = 160 * 1024;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".cache",
  ".parcel-cache",
  ".turbo",
  ".vite",
  "coverage",
  "dist",
  "node_modules",
  "zipped"
]);
const SKIPPED_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock"
]);
const TEXT_EXTENSIONS = new Set([
  ".c",
  ".cjs",
  ".css",
  ".frag",
  ".glsl",
  ".h",
  ".htm",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".less",
  ".md",
  ".mjs",
  ".php",
  ".sass",
  ".scss",
  ".sh",
  ".ts",
  ".tsx",
  ".txt",
  ".vert",
  ".wgsl",
  ".xml"
]);
const TEXT_FILENAMES = new Set([
  ".babelrc",
  ".browserslistrc",
  ".editorconfig",
  ".eslintrc",
  ".gitignore",
  ".prettierrc",
  "Dockerfile",
  "Makefile"
]);

export async function collectSourceSnapshot(sourceRoot, options = {}) {
  const root = resolve(sourceRoot);
  const metadata = await stat(root).catch(() => null);
  if (!metadata?.isDirectory()) {
    throw new Error(`source root is not a directory: ${root}`);
  }

  const maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES);
  const maxFileBytes = positiveInteger(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
  const candidates = [];
  await walk(root, root, candidates);
  candidates.sort(compareCandidates);

  const files = [];
  const omitted = [];
  let includedBytes = 0;
  for (const candidate of candidates) {
    const data = await readFile(candidate.absolutePath);
    if (data.includes(0)) {
      omitted.push({ path: candidate.path, reason: "binary" });
      continue;
    }
    if (data.byteLength > maxFileBytes) {
      omitted.push({ path: candidate.path, reason: "file-size-limit", bytes: data.byteLength });
      continue;
    }
    if (includedBytes + data.byteLength > maxBytes) {
      omitted.push({ path: candidate.path, reason: "snapshot-size-limit", bytes: data.byteLength });
      continue;
    }
    files.push({ path: candidate.path, content: data.toString("utf8") });
    includedBytes += data.byteLength;
  }

  if (!files.length) throw new Error(`no readable source files found under ${root}`);
  return {
    version: 1,
    rootName: basename(root),
    includedFileCount: files.length,
    includedBytes,
    omittedFileCount: omitted.length,
    omitted,
    files
  };
}

export function formatSourceSnapshot(snapshot) {
  const header = {
    version: snapshot.version,
    rootName: snapshot.rootName,
    includedFileCount: snapshot.includedFileCount,
    includedBytes: snapshot.includedBytes,
    omittedFileCount: snapshot.omittedFileCount,
    omitted: snapshot.omitted
  };
  const sections = snapshot.files.map(
    (file) => `===== SOURCE FILE: ${file.path} =====\n${file.content}`
  );
  return [`SOURCE SNAPSHOT METADATA\n${JSON.stringify(header, null, 2)}`, ...sections].join("\n\n");
}

async function walk(root, directory, output) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absolutePath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(root, absolutePath, output);
      continue;
    }
    if (!entry.isFile() || !isSourceFile(entry.name)) continue;
    output.push({
      absolutePath,
      path: relative(root, absolutePath).split(sep).join("/")
    });
  }
}

function isSourceFile(name) {
  if (SKIPPED_FILES.has(name)) return false;
  if (/\.(?:min|bundle)\.(?:js|css)$/i.test(name)) return false;
  return TEXT_FILENAMES.has(name) || TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

function compareCandidates(left, right) {
  return sourcePriority(left.path) - sourcePriority(right.path) || left.path.localeCompare(right.path);
}

function sourcePriority(path) {
  const lower = path.toLowerCase();
  const name = basename(lower);
  if (name === "index.html" || name === "package.json") return 0;
  if (name.startsWith("readme") || /(?:vite|webpack|rollup).*config/.test(name)) return 1;
  if (/^(?:src|source|js|scripts)\//.test(lower)) return 2;
  return 3;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}
