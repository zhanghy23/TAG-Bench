import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, parse, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { normalizeTargetDefinitions } from "./target-contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = resolve(HERE, "..", "prompts", "game-generator.system.md");
const MAX_GENERATED_FILES = 200;
const IGNORED_BUILD_SEGMENTS = new Set(["dist", "build", "out"]);
const FORBIDDEN_SEGMENTS = new Set([".git", "node_modules"]);
const FORBIDDEN_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock"
]);

export async function generateGameProject({
  profile,
  targetPlan,
  outputRoot,
  force = false,
  createCompletion = createChatCompletion,
  systemPrompt
}) {
  const specification = normalizeTargetPlan(targetPlan);
  const root = safeOutputRoot(outputRoot);
  const existing = await stat(root).catch(() => null);
  if (existing && !force) {
    throw new Error(`game output root already exists: ${root}; use --force to replace it`);
  }
  const prompt = systemPrompt ?? await readSystemPrompt();
  const messages = [
    { role: "system", content: prompt },
    {
      role: "user",
      content: [
        "Generate the complete TypeScript game project described below.",
        "The overall description provides context; every structured condition/outcome requirement is authoritative.",
        "Implement each expectedOutcome so it occurs when its paired condition is reached. Do not combine distinct conditions merely because they concern the same feature.",
        "Return the complete project using the exact JSON file contract from the system instructions.",
        "",
        "SPECIFICATION NAME:",
        specification.name,
        "",
        "OVERALL GAME DESCRIPTION:",
        specification.description,
        "",
        `DETAILED REQUIREMENTS (${specification.targets.length}):`,
        JSON.stringify(specification.targets, null, 2)
      ].join("\n")
    }
  ];
  const response = await createCompletion(profile, messages, "Game Generation Agent");
  const parsed = extractJsonObject(response.text, "Game Generation Agent response");
  const project = validateGeneratedProject(parsed);
  await writeGeneratedProject(root, project.files, { force });

  return {
    version: 1,
    outputRoot: root,
    project: {
      version: project.version,
      name: project.name,
      implementationNotes: project.implementationNotes,
      fileCount: project.files.length,
      files: project.files.map((file) => file.path),
      ignoredBuildFiles: project.ignoredBuildFiles,
      typescriptFiles: project.files
        .filter((file) => [".ts", ".tsx"].includes(extname(file.path).toLowerCase()))
        .map((file) => file.path)
    },
    specification: {
      name: specification.name,
      description: specification.description,
      targetCount: specification.targets.length
    },
    messages,
    rawText: response.text,
    rawResponse: response.payload
  };
}

export function validateGeneratedProject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("generated project must be an object");
  }
  if (value.version !== 1) throw new Error("generated project.version must be 1");
  const name = requiredString(value.name, "generated project.name");
  const implementationNotes =
    typeof value.implementationNotes === "string" ? value.implementationNotes.trim() : "";
  if (!Array.isArray(value.files) || value.files.length === 0) {
    throw new Error("generated project.files must be a non-empty array");
  }
  if (value.files.length > MAX_GENERATED_FILES) {
    throw new Error(`generated project has more than ${MAX_GENERATED_FILES} files`);
  }

  const paths = new Set();
  const files = [];
  const ignoredBuildFiles = [];
  value.files.forEach((file, index) => {
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      throw new Error(`generated project file ${index + 1} must be an object`);
    }
    const path = normalizeProjectPath(file.path, index);
    const pathKey = path.toLowerCase();
    if (paths.has(pathKey)) throw new Error(`generated project has duplicate file path ${path}`);
    paths.add(pathKey);
    if (typeof file.content !== "string") {
      throw new Error(`generated project file ${path} content must be a string`);
    }
    if (file.content.includes("\0")) {
      throw new Error(`generated project file ${path} contains binary data`);
    }
    if (isBuildOutputPath(path)) {
      ignoredBuildFiles.push(path);
      return;
    }
    files.push({ path, content: file.content });
  });

  const packageFile = files.find((file) => file.path === "package.json");
  if (!packageFile) throw new Error("generated project must include root package.json");
  let packageJson;
  try {
    packageJson = JSON.parse(packageFile.content);
  } catch {
    throw new Error("generated project package.json must contain valid JSON");
  }
  if (typeof packageJson?.scripts?.build !== "string" || !packageJson.scripts.build.trim()) {
    throw new Error("generated project package.json must define scripts.build");
  }
  if (packageJson.type !== "module") {
    throw new Error('generated project package.json must define "type": "module"');
  }
  if (packageJson.scripts.build.trim() !== "vite build") {
    throw new Error('generated project package.json scripts.build must be exactly "vite build"');
  }
  const declaredPackages = {
    ...(packageJson.dependencies || {}),
    ...(packageJson.devDependencies || {})
  };
  if (declaredPackages.vite !== "5.4.21") {
    throw new Error('generated project must declare exact Vite version "5.4.21"');
  }
  if (declaredPackages.typescript !== "5.6.3") {
    throw new Error('generated project must declare exact TypeScript version "5.6.3"');
  }
  if (Object.keys(declaredPackages).some((name) => name.startsWith("@vitejs/"))) {
    throw new Error("generated project must not use Vite plugins");
  }
  if (!files.some((file) => [".ts", ".tsx"].includes(extname(file.path).toLowerCase()))) {
    throw new Error("generated project must include at least one TypeScript source file");
  }
  if (!files.some((file) => file.path === "index.html")) {
    throw new Error("generated project must include root index.html");
  }
  if (!files.some((file) => file.path === "tsconfig.json")) {
    throw new Error("generated project must include root tsconfig.json");
  }
  if (!files.some((file) => file.path === "src/main.ts")) {
    throw new Error("generated project must include root src/main.ts");
  }

  return { version: 1, name, implementationNotes, files, ignoredBuildFiles };
}

export async function writeGeneratedProject(outputRoot, files, { force = false } = {}) {
  const root = safeOutputRoot(outputRoot);
  const existing = await stat(root).catch(() => null);
  if (existing && !force) {
    throw new Error(`game output root already exists: ${root}; use --force to replace it`);
  }
  if (existing) await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  for (const file of files) {
    const destination = resolve(root, ...file.path.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.content, "utf8");
  }
  return root;
}

function normalizeTargetPlan(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("game generation target plan must be an object");
  }
  const name = requiredString(value.name, "game generation target plan.name");
  const description = requiredString(
    value.description,
    "game generation target plan.description"
  );
  if (!Array.isArray(value.targets) || value.targets.length === 0) {
    throw new Error("game generation target plan.targets must be a non-empty array");
  }
  const normalizedTargets = normalizeTargetDefinitions(value.targets, {
    allowLegacy: true,
    assignIds: true,
    label: "game generation target plan.targets"
  });
  return {
    version: normalizedTargets.every((target) => target.kind === "structured") ? 2 : 1,
    name,
    description,
    targets: normalizedTargets.map((target) => target.value)
  };
}

function normalizeProjectPath(value, index) {
  const raw = requiredString(value, `generated project file ${index + 1} path`)
    .replaceAll("\\", "/");
  if (isAbsolute(raw) || /^[A-Za-z]:\//.test(raw)) {
    throw new Error(`generated project file path must be relative: ${raw}`);
  }
  const normalized = posix.normalize(raw);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`generated project file path escapes the output root: ${raw}`);
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => FORBIDDEN_SEGMENTS.has(segment))) {
    throw new Error(`generated project file path uses a forbidden directory: ${normalized}`);
  }
  if (FORBIDDEN_FILENAMES.has(posix.basename(normalized))) {
    throw new Error(`generated project file path uses a forbidden lockfile: ${normalized}`);
  }
  return normalized;
}

function isBuildOutputPath(path) {
  return path.split("/").some((segment) => IGNORED_BUILD_SEGMENTS.has(segment));
}

function safeOutputRoot(value) {
  const root = resolve(requiredString(value, "game output root"));
  const parsed = parse(root);
  if (root === parsed.root || root === resolve(".")) {
    throw new Error(`refusing unsafe game output root: ${root}`);
  }
  return root;
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

async function readSystemPrompt() {
  return readFile(SYSTEM_PROMPT_PATH, "utf8");
}
