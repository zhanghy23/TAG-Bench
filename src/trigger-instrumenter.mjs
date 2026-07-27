import {
  access,
  cp,
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  locateTriggerSpecs,
  parseSource,
  tryLoadTypeScript
} from "./trigger-locator.mjs";
import { TRIGGER_PROBE_GLOBAL } from "./trigger-probe-runtime.mjs";

const SKIPPED_COPY_DIRECTORIES = new Set([
  ".git",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out"
]);

export async function instrumentTriggerSpecs({
  sourceRoot,
  outputRoot,
  triggerSpecs,
  force = false,
  typescript
}) {
  const root = resolve(sourceRoot);
  const instrumentedRoot = resolve(outputRoot);
  assertSeparateRoots(root, instrumentedRoot);
  await prepareOutputRoot({ root, instrumentedRoot, force });

  const ts = typescript === undefined ? tryLoadTypeScript(root) : typescript;
  const locationReport = await locateTriggerSpecs({
    sourceRoot: root,
    triggerSpecs,
    typescript: ts
  });
  const entries = locationReport.locations.map((location) => ({
    ...location,
    probeId: probeId(location.index, location.traceName)
  }));

  const byFile = new Map();
  for (const entry of entries) {
    if (entry.status !== "located") continue;
    const key = entry.anchor.sourceFile;
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(entry);
  }

  for (const [sourceFile, fileEntries] of byFile) {
    const outputPath = resolve(instrumentedRoot, sourceFile);
    const outputRelative = relative(instrumentedRoot, outputPath);
    if (!outputRelative || outputRelative.startsWith("..") || isAbsolute(outputRelative)) {
      for (const entry of fileEntries) {
        entry.status = "instrumentation_error";
        entry.reason = "anchor.sourceFile escapes instrumented root";
      }
      continue;
    }

    const source = await readFile(outputPath, "utf8");
    const ast = ts ? parseSource(ts, outputPath, source) : null;
    const edits = [];
    for (const entry of fileEntries) {
      const spec = triggerSpecs[entry.index];
      try {
        const planned = planProbeEdits({
          source,
          sourcePath: outputPath,
          ast,
          ts,
          spec,
          location: entry.location,
          probeId: entry.probeId,
          editOrder: entry.index
        });
        edits.push(...planned.edits);
        entry.status = "instrumented";
        entry.instrumentation = planned.instrumentation;
      } catch (error) {
        entry.status = "instrumentation_error";
        entry.reason = error.message;
      }
    }

    if (edits.length > 0) {
      await writeFile(outputPath, applyInsertions(source, edits), "utf8");
    }
  }

  return {
    version: 1,
    sourceRoot: root,
    instrumentedRoot,
    probeGlobal: TRIGGER_PROBE_GLOBAL,
    summary: summarize(entries),
    entries
  };
}

function planProbeEdits({
  source,
  sourcePath,
  ast,
  ts,
  spec,
  location,
  probeId,
  editOrder
}) {
  const anchor = spec.anchor;
  const assertion = spec.probeAssertion;
  if (!assertion?.type) throw new Error("probeAssertion.type is required");
  const language = /\.[cm]?[jt]sx?$/i.test(sourcePath) ? sourceLanguage(sourcePath) : null;
  if (!language) throw new Error(`unsupported instrumented source type: ${sourcePath}`);

  if (assertion.type === "expression_result") {
    return {
      edits: expressionWrapperEdits({
        start: location.start,
        end: location.end,
        probeId,
        language,
        editOrder,
        method: "expression"
      }),
      instrumentation: {
        mode: "expression_wrapper",
        observationPoint: "after_expression"
      }
    };
  }

  if (assertion.type === "state_transition") {
    if (!assertion.expression) {
      throw new Error("state_transition requires probeAssertion.expression");
    }
    const statement = containingStatement(ts, ast, location);
    if (!statement) throw new Error("cannot identify containing statement for state_transition");
    const indent = indentationAt(source, statement.getStart(ast));
    return {
      edits: [
        {
          position: statement.getStart(ast),
          text: `${probeStateStatement(probeId, "before", assertion.expression)}\n${indent}`,
          order: insertionOrder(editOrder, 10)
        },
        {
          position: statement.getEnd(),
          text: `\n${indent}${probeStateStatement(probeId, "after", assertion.expression)}`,
          order: insertionOrder(editOrder, 40)
        }
      ],
      instrumentation: {
        mode: "state_transition",
        observationPoint: "before_and_after_statement"
      }
    };
  }

  if (assertion.type === "state_value" && !assertion.expression) {
    throw new Error("state_value requires probeAssertion.expression");
  }

  const observationPoint = normalizedObservationPoint(anchor);
  if (observationPoint === "after_expression") {
    const method = assertion.type === "state_value" ? "state_value" : "reached";
    return {
      edits: expressionWrapperEdits({
        start: location.start,
        end: location.end,
        probeId,
        language,
        editOrder,
        method,
        stateExpression: assertion.expression
      }),
      instrumentation: {
        mode: "expression_wrapper",
        observationPoint
      }
    };
  }

  if (observationPoint === "entry" && anchor.nodeType === "function") {
    const braceOffset = anchor.exactSource.lastIndexOf("{");
    if (braceOffset < 0) throw new Error("function entry anchor does not contain an opening brace");
    const position = location.start + braceOffset + 1;
    const indent = childIndentationAfter(source, position);
    return {
      edits: [{
        position,
        text: `\n${indent}${probeAtPointStatement(probeId, assertion)}`,
        order: insertionOrder(editOrder, 20)
      }],
      instrumentation: {
        mode: "function_entry",
        observationPoint: "entry"
      }
    };
  }

  if (observationPoint === "branch_entry") {
    const branch = branchEntry(ts, ast, location, assertion);
    if (!branch) throw new Error("cannot identify branch body for branch_entry");
    if (ts.isBlock(branch)) {
      const position = branch.getStart(ast) + 1;
      const indent = childIndentationAfter(source, position);
      return {
        edits: [{
          position,
          text: `\n${indent}${probeAtPointStatement(probeId, assertion)}`,
          order: insertionOrder(editOrder, 20)
        }],
        instrumentation: { mode: "branch_entry", observationPoint }
      };
    }
    const position = branch.getStart(ast);
    const indent = indentationAt(source, position);
    return {
      edits: [{
        position,
        text: `${probeAtPointStatement(probeId, assertion)}\n${indent}`,
        order: insertionOrder(editOrder, 10)
      }],
      instrumentation: { mode: "branch_entry", observationPoint }
    };
  }

  const statement = containingStatement(ts, ast, location);
  const statementStart = statement?.getStart(ast) ?? fallbackStatementStart(source, location.start);
  const statementEnd = statement?.getEnd() ?? fallbackStatementEnd(source, location.end);
  const indent = indentationAt(source, statementStart);
  if (observationPoint === "after_statement") {
    return {
      edits: [{
        position: statementEnd,
        text: `\n${indent}${probeAtPointStatement(probeId, assertion)}`,
        order: insertionOrder(editOrder, 40)
      }],
      instrumentation: { mode: "statement", observationPoint }
    };
  }

  return {
    edits: [{
      position: statementStart,
      text: `${probeAtPointStatement(probeId, assertion)}\n${indent}`,
      order: insertionOrder(editOrder, 10)
    }],
    instrumentation: {
      mode: "statement",
      observationPoint: "before_statement",
      normalizedFrom: observationPoint === "entry" ? "entry" : undefined
    }
  };
}

function expressionWrapperEdits({
  start,
  end,
  probeId,
  language,
  editOrder,
  method,
  stateExpression
}) {
  const parameter = language === "typescript"
    ? "(__htmlGameEvalValue: any)"
    : "(__htmlGameEvalValue)";
  let statement;
  if (method === "expression") {
    statement = `${probeAccessor()}?.("expression", ${JSON.stringify(probeId)}, __htmlGameEvalValue);`;
  } else if (method === "state_value") {
    statement = `${probeAccessor()}?.("state", ${JSON.stringify(probeId)}, (${stateExpression}), "value");`;
  } else {
    statement = `${probeAccessor()}?.("reached", ${JSON.stringify(probeId)});`;
  }
  const prefix = `(${parameter} => { ${statement} return __htmlGameEvalValue; })(`;
  return [
    {
      position: start,
      text: prefix,
      order: wrapperOpenOrder(end - start, editOrder)
    },
    {
      position: end,
      text: ")",
      order: wrapperCloseOrder(end - start, editOrder)
    }
  ];
}

function probeAtPointStatement(probeId, assertion) {
  if (assertion.type === "state_value") {
    return probeStateStatement(probeId, "value", assertion.expression);
  }
  return `${probeAccessor()}?.("reached", ${JSON.stringify(probeId)});`;
}

function probeStateStatement(probeId, phase, expression) {
  return `${probeAccessor()}?.("state", ${JSON.stringify(probeId)}, (${expression}), ${JSON.stringify(phase)});`;
}

function probeAccessor() {
  return `Reflect.get(globalThis, ${JSON.stringify(TRIGGER_PROBE_GLOBAL)})`;
}

function normalizedObservationPoint(anchor) {
  const point = String(anchor.observationPoint || "before_statement");
  if (point === "entry" && anchor.nodeType !== "function") return "entry";
  return point;
}

function containingStatement(ts, ast, location) {
  if (!ts || !ast) return null;
  let node = smallestContainingNode(ts, ast, location.start, location.end);
  while (node && !ts.isStatement(node)) node = node.parent;
  return node || null;
}

function branchEntry(ts, ast, location, assertion) {
  if (!ts || !ast) return null;
  let node = smallestContainingNode(ts, ast, location.start, location.end);
  while (node && !ts.isIfStatement(node)) node = node.parent;
  if (!node) return null;
  const expectsFalse = assertion.type === "expression_result" && assertion.expected === false;
  return expectsFalse && node.elseStatement ? node.elseStatement : node.thenStatement;
}

function smallestContainingNode(ts, ast, start, end) {
  let smallest = ast;
  function visit(node) {
    if (node.getStart(ast) <= start && node.getEnd() >= end) {
      smallest = node;
      ts.forEachChild(node, visit);
    }
  }
  visit(ast);
  return smallest;
}

function fallbackStatementStart(source, start) {
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const prefix = source.slice(lineStart, start);
  return /^\s*$/.test(prefix) ? start : lineStart + prefix.search(/\S|$/);
}

function fallbackStatementEnd(source, end) {
  const semicolon = source.indexOf(";", end);
  const lineEnd = source.indexOf("\n", end);
  if (semicolon >= 0 && (lineEnd < 0 || semicolon < lineEnd)) return semicolon + 1;
  return lineEnd < 0 ? source.length : lineEnd;
}

function indentationAt(source, position) {
  const lineStart = source.lastIndexOf("\n", position - 1) + 1;
  return source.slice(lineStart, position).match(/^[\t ]*/)?.[0] || "";
}

function childIndentationAfter(source, position) {
  const followingIndent = source.slice(position).match(/^\r?\n([\t ]+)\S/)?.[1];
  return followingIndent || `${indentationAt(source, position)}  `;
}

function applyInsertions(source, edits) {
  const sorted = [...edits].sort(
    (left, right) => left.position - right.position || left.order - right.order
  );
  let output = "";
  let offset = 0;
  for (const edit of sorted) {
    if (edit.position < offset || edit.position > source.length) {
      throw new Error(`invalid probe insertion position ${edit.position}`);
    }
    output += source.slice(offset, edit.position);
    output += edit.text;
    offset = edit.position;
  }
  output += source.slice(offset);
  return output;
}

function wrapperOpenOrder(length, index) {
  return 1000000 - Math.min(length, 999999) + index / 100000;
}

function wrapperCloseOrder(length, index) {
  return Math.min(length, 999999) - index / 100000;
}

function insertionOrder(index, phase) {
  return phase * 100000 + index;
}

function sourceLanguage(sourcePath) {
  return /\.(?:ts|tsx)$/i.test(sourcePath) ? "typescript" : "javascript";
}

async function prepareOutputRoot({ root, instrumentedRoot, force }) {
  const existing = await lstat(instrumentedRoot).catch(() => null);
  if (existing) {
    if (!force) {
      throw new Error(`instrumented output root already exists: ${instrumentedRoot}; pass --force to replace it`);
    }
    await rm(instrumentedRoot, { recursive: true, force: true });
  }
  await mkdir(dirname(instrumentedRoot), { recursive: true });
  await cp(root, instrumentedRoot, {
    recursive: true,
    filter: (sourcePath) => {
      const rel = relative(root, sourcePath);
      if (!rel) return true;
      return !SKIPPED_COPY_DIRECTORIES.has(rel.split(/[\\/]/, 1)[0]);
    }
  });

  const sourceModules = join(root, "node_modules");
  const outputModules = join(instrumentedRoot, "node_modules");
  if (await exists(sourceModules)) {
    await symlink(sourceModules, outputModules, "dir");
  }
}

function assertSeparateRoots(root, instrumentedRoot) {
  const outputRelative = relative(root, instrumentedRoot);
  const sourceRelative = relative(instrumentedRoot, root);
  if (
    root === instrumentedRoot ||
    (!outputRelative.startsWith("..") && !isAbsolute(outputRelative)) ||
    (!sourceRelative.startsWith("..") && !isAbsolute(sourceRelative))
  ) {
    throw new Error("source root and instrumented output root must not contain one another");
  }
}

function probeId(index, traceName) {
  return `${String(index + 1).padStart(3, "0")}:${String(traceName || `trace-${index + 1}`)}`;
}

function summarize(entries) {
  const summary = { total: entries.length };
  for (const entry of entries) {
    summary[entry.status] = (summary[entry.status] || 0) + 1;
  }
  return summary;
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}
