import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

export async function locateTriggerSpecs({ sourceRoot, triggerSpecs, typescript }) {
  const root = resolve(sourceRoot);
  const ts = typescript === undefined ? tryLoadTypeScript(root) : typescript;
  const locations = [];

  for (const [index, spec] of triggerSpecs.entries()) {
    locations.push(await locateOne({ root, spec, index, ts }));
  }

  return {
    version: 2,
    sourceRoot: root,
    summary: summarize(locations),
    locations
  };
}

async function locateOne({ root, spec, index, ts }) {
  const base = {
    index,
    traceName: spec?.traceName,
    purpose: spec?.purpose,
    anchor: spec?.anchor || null
  };
  if (spec?.status !== "source_grounded" || !spec?.anchor) {
    return { ...base, status: "skipped", reason: "trigger spec is not source_grounded" };
  }

  const sourceFile = String(spec.anchor.sourceFile || "");
  const sourcePath = resolve(root, sourceFile);
  const relativePath = relative(root, sourcePath);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return { ...base, status: "unresolved", reason: "anchor.sourceFile escapes source root" };
  }

  let source;
  try {
    source = await readFile(sourcePath, "utf8");
  } catch (error) {
    return {
      ...base,
      status: "unresolved",
      reason: `cannot read anchor.sourceFile: ${error.message}`
    };
  }

  const exactSource = String(spec.anchor.exactSource || "");
  if (!exactSource) {
    return { ...base, status: "unresolved", reason: "anchor.exactSource is empty" };
  }

  const fileMatches = findOccurrences(source, exactSource);
  const parsed = ts ? parseSource(ts, sourcePath, source) : null;
  const scope = parsed
    ? findSymbolScope(ts, parsed, spec.anchor.symbol)
    : { node: null, description: String(spec.anchor.symbol || ""), status: "parser-unavailable" };
  const scopeMatches = scope.node
    ? fileMatches.filter(
      (start) => start >= scope.node.getStart(parsed) && start + exactSource.length <= scope.node.getEnd()
    )
    : [];

  let matches;
  let matchScope;
  if (scopeMatches.length === 1) {
    matches = scopeMatches;
    matchScope = "symbol";
  } else if (fileMatches.length === 1) {
    matches = fileMatches;
    matchScope = "sourceFile";
  } else {
    matches = scope.node ? scopeMatches : fileMatches;
    matchScope = scope.node ? "symbol" : "sourceFile";
  }

  if (matches.length === 0) {
    return {
      ...base,
      status: "unresolved",
      symbolStatus: scope.status,
      fileMatchCount: fileMatches.length,
      reason: "anchor.exactSource was not found uniquely in the requested scope"
    };
  }
  if (matches.length !== 1) {
    return {
      ...base,
      status: "ambiguous",
      symbolStatus: scope.status,
      fileMatchCount: fileMatches.length,
      scopedMatchCount: matches.length,
      reason: `anchor.exactSource has ${matches.length} matches in ${matchScope}`
    };
  }

  const start = matches[0];
  const end = start + exactSource.length;
  const startPosition = lineAndColumn(source, start);
  const endPosition = lineAndColumn(source, end);
  return {
    ...base,
    status: "located",
    sourcePath,
    matchScope,
    symbolStatus: scope.status,
    fileMatchCount: fileMatches.length,
    location: {
      start,
      end,
      startLine: startPosition.line,
      startColumn: startPosition.column,
      endLine: endPosition.line,
      endColumn: endPosition.column
    }
  };
}

export function findSymbolScope(ts, sourceFile, symbol) {
  const raw = String(symbol || "").trim();
  if (!raw) {
    return { node: sourceFile, description: "source file", status: "source-file" };
  }
  const parts = raw.split(".");
  if (parts.length > 1) {
    const className = parts[0];
    const memberName = parts.slice(1).join(".");
    const classNode = findNode(ts, sourceFile, (node) =>
      ts.isClassDeclaration(node) && node.name?.text === className
    );
    if (!classNode) return { node: null, description: raw, status: "not-found" };
    const member = classNode.members.find((node) => {
      if (memberName === "constructor") return ts.isConstructorDeclaration(node);
      return node.name?.getText(sourceFile) === memberName;
    });
    return {
      node: member || null,
      description: raw,
      status: member ? "verified" : "not-found"
    };
  }

  const declaration = findNode(ts, sourceFile, (node) => {
    if (
      (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name?.text === raw
    ) {
      return true;
    }
    return ts.isVariableDeclaration(node) && node.name?.getText(sourceFile) === raw;
  });
  return {
    node: declaration || null,
    description: raw,
    status: declaration ? "verified" : "not-found"
  };
}

export function parseSource(ts, sourcePath, source) {
  return ts.createSourceFile(
    sourcePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(ts, sourcePath)
  );
}

export function tryLoadTypeScript(sourceRoot) {
  const requireFromGame = createRequire(resolve(sourceRoot, "package.json"));
  try {
    return requireFromGame("typescript");
  } catch {
    return null;
  }
}

function findNode(ts, root, predicate) {
  let found = null;
  function visit(node) {
    if (found) return;
    if (predicate(node)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}

function findOccurrences(source, exactSource) {
  const matches = [];
  let offset = 0;
  while (offset <= source.length - exactSource.length) {
    const index = source.indexOf(exactSource, offset);
    if (index < 0) break;
    matches.push(index);
    offset = index + Math.max(1, exactSource.length);
  }
  return matches;
}

function lineAndColumn(source, offset) {
  const prefix = source.slice(0, offset);
  const lines = prefix.split("\n");
  return {
    line: lines.length,
    column: lines.at(-1).length + 1
  };
}

function summarize(locations) {
  const summary = { total: locations.length };
  for (const location of locations) {
    summary[location.status] = (summary[location.status] || 0) + 1;
  }
  return summary;
}

function scriptKind(ts, fileName) {
  if (/\.tsx$/i.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.(?:mjs|cjs|js)$/i.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
