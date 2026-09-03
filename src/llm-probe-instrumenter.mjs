import {
  access,
  cp,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { TRIGGER_PROBE_GLOBAL } from "./trigger-probe-runtime.mjs";

const MAX_ATTEMPTS = 3;
const SKIPPED_COPY_DIRECTORIES = new Set([
  ".git",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out"
]);

export async function createLlmProbeInstrumentationSession({
  profile,
  sourceRoot,
  outputRoot,
  force = false,
  resume = false,
  autoBuild = true,
  path = "/index.html",
  systemPrompt,
  onCall,
  createCompletion = createChatCompletion,
  validateBuild
}) {
  if (typeof systemPrompt !== "string" || systemPrompt.trim().length === 0) {
    throw new Error("probe instrumentation system prompt is required");
  }
  const root = resolve(sourceRoot);
  const instrumentedRoot = resolve(outputRoot);
  assertSeparateRoots(root, instrumentedRoot);
  await prepareOutputRoot({ root, instrumentedRoot, force, resume });

  const entries = [];
  const sites = new Map();
  const knownProbeFiles = new Map();
  const batches = [];

  function createBatchEntries(batchIndex, plans, traces) {
    if (!Array.isArray(plans) || !Array.isArray(traces) || plans.length !== traces.length) {
      throw new Error("probe instrumentation batch requires aligned plans and traces");
    }
    if (batchIndex !== batches.length) {
      throw new Error(
        `probe instrumentation batches must be restored in order: expected batch ${batches.length + 1}, received ${batchIndex + 1}`
      );
    }
    const entryStart = entries.length;
    const batchEntries = plans.map((plan, index) => {
      const trace = traces[index];
      const globalIndex = entryStart + index;
      const sourceProbe = isSourceProbePlan(plan);
      const probeId = sourceProbe
        ? makeProbeId(globalIndex, trace?.name)
        : null;
      const probes = sourceProbe
        ? probesForPlan(plan, probeId)
        : [];
      return {
        index: globalIndex,
        targetId: plan?.targetId || null,
        traceName: trace?.name || plan?.traceName || null,
        purpose: trace?.purpose || plan?.purpose || null,
        probeId,
        status: sourceProbe ? "pending" : nonSourceEntryStatus(plan),
        verificationMode: sourceProbe
          ? sourceProbeDisposition(plan)
          : nonSourceEntryStatus(plan),
        requirementSatisfied:
          ["skip", "requirement_missing"].includes(plan?.status) ? false : null,
        visualProbe: plan?.status === "visual_fallback"
          ? structuredClone(plan.visualProbe)
          : null,
        implementationEvidence: Array.isArray(plan?.implementationEvidence)
          ? structuredClone(plan.implementationEvidence)
          : [],
        reason: sourceProbe
          ? null
          : plan?.reason || "probe plan does not use a source probe",
        anchor: plan?.anchor || null,
        probeTemplate: plan?.probeTemplate || null,
        assertion: plan?.assertion || null,
        siteKey: probes[0]?.siteKey || null,
        siteKeys: probes.map((probe) => probe.siteKey),
        probes
      };
    });
    return {
      entryStart,
      batchEntries,
      activeEntries: batchEntries.filter((entry) => entry.status === "pending")
    };
  }

  function commitBatch(batchIndex, batchEntries, activeEntries) {
    const instrumentedEntries = activeEntries.filter(
      (entry) => entry.status === "pending"
    );
    const touchedSiteKeys = new Set();
    for (const entry of instrumentedEntries) {
      entry.status = "instrumented";
      entry.reason = null;
      entry.instrumentation = {
        mode: "llm_exact_replacement",
        probeDisposition: entry.verificationMode,
        probeTemplate: entry.probeTemplate,
        siteKey: entry.siteKey,
        siteKeys: entry.siteKeys
      };
      for (const probe of entry.probes) {
        knownProbeFiles.set(probe.probeId, probe.anchor.sourceFile);
        const existingSite = sites.get(probe.siteKey) || {
          siteKey: probe.siteKey,
          sourceFile: probe.anchor.sourceFile,
          symbol: probe.anchor.symbol,
          originalAnchor: probe.anchor.exactSource,
          revision: 0,
          logicalProbes: []
        };
        existingSite.logicalProbes.push({
          probeId: probe.probeId,
          identityKey: probe.identityKey,
          probeTemplate: probe.probeTemplate,
          assertion: probe.assertion
        });
        sites.set(probe.siteKey, existingSite);
        touchedSiteKeys.add(probe.siteKey);
      }
    }
    for (const key of touchedSiteKeys) {
      const site = sites.get(key);
      site.revision = Number(site.revision || 0) + 1;
      site.currentProbeIds = site.logicalProbes.map((probe) => probe.probeId);
    }
    entries.push(...batchEntries);
    batches.push({
      batchIndex,
      total: batchEntries.length,
      instrumented: instrumentedEntries.length,
      skipped: batchEntries.length - instrumentedEntries.length
    });
  }

  return {
    async restoreBatch({ batchIndex, plans, traces }) {
      const { batchEntries, activeEntries } = createBatchEntries(
        batchIndex,
        plans,
        traces
      );
      const sourceCache = new Map();
      const missingProbeIds = [];
      for (const entry of activeEntries) {
        for (const probe of entry.probes) {
          let source = sourceCache.get(probe.anchor.sourceFile);
          if (source == null) {
            source = await readFile(
              safeSourcePath(instrumentedRoot, probe.anchor.sourceFile),
              "utf8"
            );
            sourceCache.set(probe.anchor.sourceFile, source);
          }
          const beginCount = countOccurrences(source, markerBegin(probe.probeId));
          const endCount = countOccurrences(source, markerEnd(probe.probeId));
          if (beginCount === 0 && endCount === 0) {
            missingProbeIds.push(probe.probeId);
            continue;
          }
          requireMarkerPair(source, probe.probeId);
        }
      }
      if (missingProbeIds.length > 0) {
        return { restored: false, missingProbeIds };
      }
      commitBatch(batchIndex, batchEntries, activeEntries);
      return { restored: true, entries: batchEntries };
    },

    async instrumentBatch({
      batchIndex,
      plans,
      traces,
      scenarios,
      probeMessages,
      acceptedProbeResponseText
    }) {
      const { entryStart, batchEntries, activeEntries } = createBatchEntries(
        batchIndex,
        plans,
        traces
      );

      if (activeEntries.length > 0) {
        const requests = activeEntries.flatMap((entry) =>
          entry.probes.map((probe) => ({ entry, probe }))
        ).map(({ entry, probe }) => {
          const plan = plans[entry.index - entryStart];
          const anchorContextSites = [...sites.values()]
            .filter((site) =>
              site.sourceFile === probe.anchor.sourceFile &&
              probe.anchor.exactSource.includes(site.originalAnchor)
            )
            .map((site) => ({
              siteKey: site.siteKey,
              originalAnchor: site.originalAnchor,
              probeTemplate: site.logicalProbes[0]?.probeTemplate || null,
              probeIds: site.logicalProbes.map((candidate) => candidate.probeId)
            }));
          const activeNestedSites = activeEntries
            .flatMap((candidate) => candidate.probes)
            .filter((candidate) =>
              candidate.probeId !== probe.probeId &&
              candidate.anchor.sourceFile === probe.anchor.sourceFile &&
              candidate.anchor.exactSource !== probe.anchor.exactSource &&
              probe.anchor.exactSource.includes(candidate.anchor.exactSource)
            )
            .map((candidate) => ({
              siteKey: candidate.siteKey,
              originalAnchor: candidate.anchor.exactSource,
              probeTemplate: candidate.probeTemplate,
              probeIds: [candidate.probeId]
            }));
          const identicalWithProbeIds = [
            ...activeEntries
              .flatMap((candidate) => candidate.probes)
              .filter((candidate) =>
                candidate.identityKey === probe.identityKey &&
                candidate.probeId !== probe.probeId
              )
              .map((candidate) => candidate.probeId),
            ...(sites.get(probe.siteKey)?.logicalProbes || [])
              .filter((candidate) => candidate.identityKey === probe.identityKey)
              .map((candidate) => candidate.probeId)
          ];
          return {
            probeId: probe.probeId,
            targetId: entry.targetId,
            traceName: entry.traceName,
            purpose: entry.purpose,
            siteKey: probe.siteKey,
            existingSiteProbeIds: (sites.get(probe.siteKey)?.logicalProbes || [])
              .map((candidate) => candidate.probeId),
            siteRevision: Number(sites.get(probe.siteKey)?.revision || 0),
            anchorContextSites: mergeAnchorContextSites([
              ...anchorContextSites,
              ...activeNestedSites
            ]),
            replacementContextSites: mergeAnchorContextSites([
              ...anchorContextSites,
              ...activeNestedSites
            ]),
            identicalWithProbeIds,
            probeTemplate: probe.probeTemplate,
            triggerBoundary: plan.triggerBoundary,
            anchor: probe.anchor,
            assertion: probe.assertion
          };
        });
        const stageTemp = await mkdtemp(join(dirname(instrumentedRoot), ".llm-probe-batch-"));
        const stageRoot = join(stageTemp, "source");
        await copySourceRoot(instrumentedRoot, stageRoot);
        await linkDependencies(instrumentedRoot, stageRoot);
        let pendingRequests = requests;
        const touchedSourceFiles = new Set();
        let completed = false;
        let lastError = null;
        try {
          for (let attemptIndex = 0; attemptIndex < MAX_ATTEMPTS; attemptIndex++) {
            if (attemptIndex > 0) {
              console.log(
                `[trace] repairing ${pendingRequests.length} remaining probe request(s) ` +
                `for batch ${batchIndex + 1}, attempt ${attemptIndex + 1}/${MAX_ATTEMPTS}`
              );
            }
            const sourceFiles = await currentSourceFiles({
              root: stageRoot,
              requests: pendingRequests,
              maxFileBytes: Number(profile.maxSourceFileBytes || 100000)
            });
            const instrumentationPrompt = makeInstrumentationPrompt({
              requests: pendingRequests,
              sites: [...sites.values()],
              sourceFiles,
              repairError: attemptIndex > 0 ? lastError : null
            });
            const messages = attemptIndex === 0
              ? [
                  { role: "system", content: systemPrompt },
                  ...probeMessages.slice(1),
                  { role: "assistant", content: acceptedProbeResponseText },
                  { role: "user", content: instrumentationPrompt }
                ]
              : [
                  { role: "system", content: systemPrompt },
                  { role: "user", content: instrumentationPrompt }
                ];
            const response = await createCompletion(
              profile,
              messages,
              attemptIndex === 0
                ? `Probe Instrumentation Agent batch ${batchIndex + 1}`
                : `Probe Instrumentation Agent batch ${batchIndex + 1} repair ${attemptIndex}`
            );
            const call = parseInstrumentationCall({
              batchIndex,
              attemptIndex,
              messages,
              requests: pendingRequests,
              sourceFiles,
              response
            });
            let round = null;
            if (!call.parseError) {
              round = await validatePatchRound({
                value: call.output,
                requests: pendingRequests,
                root: stageRoot,
                knownProbeFiles,
                autoBuild,
                path,
                validateBuild
              });
              for (const group of round.acceptedGroups) {
                for (const edit of group.edits) {
                  await applyEdits(stageRoot, [edit]);
                  touchedSourceFiles.add(edit.sourceFile);
                }
              }
              const acceptedThisRound = new Set(round.acceptedProbeIds);
              pendingRequests = pendingRequests.filter(
                (request) => !acceptedThisRound.has(request.probeId)
              );
              call.acceptedProbeIds = round.acceptedProbeIds;
              call.remainingProbeIds = pendingRequests.map((request) => request.probeId);
              call.validationErrors = round.errors;
              call.validationError = pendingRequests.length > 0
                ? summarizePatchErrors(round.errors, pendingRequests)
                : null;
            }
            if (call.parseError) {
              call.validationError = call.parseError;
              call.acceptedProbeIds = [];
              call.remainingProbeIds = pendingRequests.map((request) => request.probeId);
            }
            if (onCall) await onCall(call);

            if (pendingRequests.length === 0) {
              await publishSourceFiles(stageRoot, instrumentedRoot, touchedSourceFiles);
              completed = true;
              break;
            }
            lastError = call.validationError || "one or more probe edits remain invalid";
            if (call.acceptedProbeIds?.length > 0) {
              console.log(
                `[trace] locked ${call.acceptedProbeIds.length} validated probe(s); ` +
                `${pendingRequests.length} remain for repair`
              );
            }
            console.warn(
              `[trace] Probe Instrumentation Agent batch ${batchIndex + 1} ` +
              `attempt ${attemptIndex + 1} rejected remaining edits: ${lastError}`
            );
          }
          if (!completed) {
            await publishSourceFiles(stageRoot, instrumentedRoot, touchedSourceFiles);
            downgradePendingEntriesToCompositeRequired({
              activeEntries,
              pendingRequests,
              attempts: MAX_ATTEMPTS,
              reason: lastError
            });
            console.warn(
              `[trace] Probe Instrumentation Agent batch ${batchIndex + 1} ` +
              `could not produce valid edits for ${pendingRequests.length} probe(s) after ` +
              `${MAX_ATTEMPTS} attempts; continuing with composite_required fallback`
            );
          }
        } finally {
          await rm(stageTemp, { recursive: true, force: true });
        }

      }
      commitBatch(batchIndex, batchEntries, activeEntries);
      return batchEntries;
    },

    report() {
      return {
        version: 2,
        mode: "llm_exact_replacement",
        sourceRoot: root,
        instrumentedRoot,
        probeGlobal: TRIGGER_PROBE_GLOBAL,
        summary: summarize(entries),
        entries,
        sites: [...sites.values()],
        batches
      };
    }
  };
}

function parseInstrumentationCall({
  batchIndex,
  attemptIndex,
  messages,
  requests,
  sourceFiles,
  response
}) {
  let output = null;
  let parseError = null;
  try {
    output = extractJsonObject(
      response.text,
      `Probe Instrumentation Agent batch ${batchIndex + 1} response`
    );
  } catch (error) {
    parseError = error.message;
  }
  return {
    stage: "probe-instrumentation-batch",
    batchIndex,
    attemptIndex,
    input: { messages, requests, sourceFiles },
    output,
    parseError,
    validationError: null,
    rawText: response.text,
    rawResponse: response.payload
  };
}

function makeInstrumentationPrompt({
  requests,
  sites,
  sourceFiles,
  repairError = null
}) {
  const relevantSiteKeys = new Set(
    requests.flatMap((request) => [
      request.siteKey,
      ...(request.anchorContextSites || []).map((site) => site.siteKey),
      ...(request.replacementContextSites || []).map((site) => site.siteKey)
    ])
  );
  const relevantSites = sites.filter((site) => relevantSiteKeys.has(site.siteKey));
  return [
    repairError
      ? "Repair only the remaining failed single-probe requests listed below."
      : "Instrument every supplied single-probe request in the current source.",
    repairError
      ? `PREVIOUS VALIDATION OR BUILD ERROR: ${repairError}`
      : null,
    repairError
      ? "Edits that already passed validation are locked into CURRENT SOURCE FILES. Treat every existing TRACE_PROBE marker as immutable. Do not return, rewrite, or mention any probeId or siteKey that is not listed in INSTRUMENTATION REQUESTS."
      : null,
    "The CURRENT SOURCE FILES are authoritative and include every previously accepted edit. Base currentExactSource and replacement on this latest source, not on an earlier response.",
    "An anchor may be a unique enclosing registration, assignment, call, or statement because its nested callback or branch text was repeated elsewhere. In that case, apply function_reached or branch_reached inside the one intended nested runtime span identified by the target and triggerBoundary; never emit a reached probe merely after callback registration.",
    "Use one edit for all requests sharing a siteKey. Preserve existing probes and never nest expression wrappers.",
    "Do not reformat surrounding game code. Outside probe blocks, only add braces when required to preserve a one-line control-flow body's behavior.",
    "When existingSiteProbeIds is non-empty, include every existing marker pair in currentExactSource and make the replacement differ only by the newly requested probe blocks.",
    "Return the version 1 exact-replacement JSON contract from the system instructions.",
    "",
    "INSTRUMENTATION REQUESTS:",
    JSON.stringify({ requests }, null, 2),
    "",
    "EXISTING SITES:",
    JSON.stringify({ sites: relevantSites }, null, 2),
    "",
    "CURRENT SOURCE FILES:",
    JSON.stringify({ sourceFiles }, null, 2)
  ].filter((line) => line != null).join("\n");
}

async function validatePatchRound({
  value,
  requests,
  root,
  knownProbeFiles: _knownProbeFiles,
  autoBuild,
  path,
  validateBuild
}) {
  if (!Array.isArray(value.edits)) {
    return emptyPatchRound("edits must be an array");
  }
  const requestById = new Map(requests.map((request) => [request.probeId, request]));
  const errors = [];
  const acceptedGroups = [];
  const representedProbeIds = new Set();
  const temp = await mkdtemp(join(dirname(root), ".llm-probe-round-"));
  const roundRoot = join(temp, "source");
  try {
    await copySourceRoot(root, roundRoot);
    await linkDependencies(root, roundRoot);
    for (const [editIndex, edit] of value.edits.entries()) {
      const label = `edit ${editIndex + 1}`;
      try {
        const probeIds = [...new Set(
          (Array.isArray(edit?.probeIds) ? edit.probeIds : [])
            .filter((probeId) => requestById.has(probeId))
        )];
        if (probeIds.length === 0) {
          throw new Error("does not identify any pending probeId");
        }
        const preparedEdit = await prepareBuildOnlyEdit({
          edit,
          root: roundRoot,
          label
        });
        await applyEdits(roundRoot, [preparedEdit]);
        probeIds.forEach((probeId) => representedProbeIds.add(probeId));
        acceptedGroups.push({
          probeIds,
          siteKeys: Array.isArray(edit?.siteKeys)
            ? [...new Set(edit.siteKeys)]
            : [...new Set(probeIds.map((probeId) => requestById.get(probeId)?.siteKey).filter(Boolean))],
          edits: [preparedEdit]
        });
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
      }
    }
    const acceptedProbeIds = new Set(
      acceptedGroups.flatMap((group) => group.probeIds)
    );
    for (const request of requests) {
      if (!acceptedProbeIds.has(request.probeId) && !representedProbeIds.has(request.probeId)) {
        errors.push(`missing edit for probeId ${JSON.stringify(request.probeId)}`);
      }
    }
    if (acceptedGroups.length > 0) {
      try {
        await validatePreparedSourceRoot({
          root: roundRoot,
          autoBuild,
          path,
          validateBuild
        });
      } catch (error) {
        return {
          acceptedGroups: [],
          acceptedProbeIds: [],
          errors: [
            ...errors,
            `candidate edits failed the build together: ${error.message}`
          ]
        };
      }
    }
    return {
      acceptedGroups,
      acceptedProbeIds: [...acceptedProbeIds],
      errors
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function prepareBuildOnlyEdit({ edit, root, label }) {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
    throw new Error("must be an object");
  }
  if (
    typeof edit.sourceFile !== "string" ||
    typeof edit.currentExactSource !== "string" ||
    edit.currentExactSource.length === 0 ||
    typeof edit.replacement !== "string"
  ) {
    throw new Error(
      "requires sourceFile, non-empty currentExactSource, and replacement"
    );
  }
  const sourcePath = safeSourcePath(root, edit.sourceFile);
  const source = await readFile(sourcePath, "utf8");
  const start = uniqueIndex(source, edit.currentExactSource, `${label} currentExactSource`);
  return {
    sourceFile: edit.sourceFile,
    currentExactSource: edit.currentExactSource,
    replacement: edit.replacement,
    start,
    end: start + edit.currentExactSource.length
  };
}

function emptyPatchRound(error) {
  return { acceptedGroups: [], acceptedProbeIds: [], errors: [error] };
}

function occurrenceCounts(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return counts;
}

function validateEditMembership({
  edit,
  label,
  requests,
  requestById,
  probeCounts,
  siteCounts
}) {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
    return `${label} must be an object`;
  }
  if (!Array.isArray(edit.probeIds) || edit.probeIds.length === 0) {
    return `${label} must include probeIds`;
  }
  if (!Array.isArray(edit.siteKeys) || edit.siteKeys.length === 0) {
    return `${label} must include siteKeys`;
  }
  const unknownProbeId = edit.probeIds.find((probeId) => !requestById.has(probeId));
  if (unknownProbeId) {
    return `${label} contains a probeId that is not pending: ${JSON.stringify(unknownProbeId)}`;
  }
  const duplicateProbeId = edit.probeIds.find((probeId) => probeCounts.get(probeId) > 1);
  if (duplicateProbeId) {
    return `probeId ${JSON.stringify(duplicateProbeId)} appears in more than one edit`;
  }
  const expectedSiteKeys = new Set(requests.map((request) => request.siteKey));
  const unknownSiteKey = edit.siteKeys.find((siteKey) => !expectedSiteKeys.has(siteKey));
  if (unknownSiteKey) {
    return `${label} contains a siteKey that is not pending: ${JSON.stringify(unknownSiteKey)}`;
  }
  const duplicateSiteKey = edit.siteKeys.find((siteKey) => siteCounts.get(siteKey) > 1);
  if (duplicateSiteKey) {
    return `siteKey ${JSON.stringify(duplicateSiteKey)} appears in more than one edit`;
  }
  const listedProbeIds = new Set(edit.probeIds);
  const expectedProbeIds = requests
    .filter((request) => edit.siteKeys.includes(request.siteKey))
    .map((request) => request.probeId);
  if (
    expectedProbeIds.length !== listedProbeIds.size ||
    expectedProbeIds.some((probeId) => !listedProbeIds.has(probeId))
  ) {
    return `${label} must include every pending probe sharing its siteKey(s)`;
  }
  return null;
}

async function validatePreparedSourceRoot({
  root,
  autoBuild,
  path,
  validateBuild
}) {
  if (validateBuild) {
    await validateBuild({ root, path, autoBuild });
  } else {
    await prepareGameRoot({ root, path, autoBuild });
  }
}

function summarizePatchErrors(errors, pendingRequests) {
  const fallback = `${pendingRequests.length} probe request(s) still require valid edits`;
  if (!Array.isArray(errors) || errors.length === 0) return fallback;
  return errors.join("; ");
}

async function publishSourceFiles(stageRoot, instrumentedRoot, sourceFiles) {
  await Promise.all(
    [...sourceFiles].map(async (sourceFile) => {
      const source = await readFile(safeSourcePath(stageRoot, sourceFile), "utf8");
      await writeFile(safeSourcePath(instrumentedRoot, sourceFile), source, "utf8");
    })
  );
}

async function validatePatch({ value, requests, root, knownProbeFiles }) {
  if (value?.version !== 1) {
    throw new Error(`returned version ${JSON.stringify(value?.version)}, expected 1`);
  }
  if (!Array.isArray(value.edits)) throw new Error("edits must be an array");
  const requestById = new Map(requests.map((request) => [request.probeId, request]));
  const expectedSiteKeys = new Set(requests.map((request) => request.siteKey));
  const seenProbeIds = new Set();
  const seenSiteKeys = new Set();
  const edits = [];

  for (const [editIndex, edit] of value.edits.entries()) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) {
      throw new Error(`edit ${editIndex + 1} must be an object`);
    }
    if (!Array.isArray(edit.probeIds) || edit.probeIds.length === 0) {
      throw new Error(`edit ${editIndex + 1} must include probeIds`);
    }
    if (!Array.isArray(edit.siteKeys) || edit.siteKeys.length === 0) {
      throw new Error(`edit ${editIndex + 1} must include siteKeys`);
    }
    for (const probeId of edit.probeIds) {
      if (!requestById.has(probeId)) {
        throw new Error(`edit ${editIndex + 1} contains unknown probeId ${JSON.stringify(probeId)}`);
      }
      if (seenProbeIds.has(probeId)) {
        throw new Error(`probeId ${JSON.stringify(probeId)} appears in more than one edit`);
      }
      seenProbeIds.add(probeId);
    }
    for (const key of edit.siteKeys) {
      if (!expectedSiteKeys.has(key)) {
        throw new Error(`edit ${editIndex + 1} contains unknown siteKey ${JSON.stringify(key)}`);
      }
      if (seenSiteKeys.has(key)) {
        throw new Error(`siteKey ${JSON.stringify(key)} appears in more than one edit`);
      }
      seenSiteKeys.add(key);
    }
    const editRequests = edit.probeIds.map((probeId) => requestById.get(probeId));
    const requiredSiteKeys = new Set(editRequests.map((request) => request.siteKey));
    for (const key of edit.siteKeys) {
      if (!requiredSiteKeys.has(key)) {
        throw new Error(`edit ${editIndex + 1} siteKey is not represented by its probeIds`);
      }
    }
    for (const key of requiredSiteKeys) {
      if (!edit.siteKeys.includes(key)) {
        throw new Error(`edit ${editIndex + 1} omits siteKey ${JSON.stringify(key)}`);
      }
    }
    const allowedFiles = new Set(editRequests.map((request) => request.anchor.sourceFile));
    if (!allowedFiles.has(edit.sourceFile)) {
      throw new Error(`edit ${editIndex + 1} sourceFile does not match its probe requests`);
    }
    if (
      typeof edit.currentExactSource !== "string" ||
      edit.currentExactSource.length === 0 ||
      typeof edit.replacement !== "string" ||
      edit.replacement.length === 0
    ) {
      throw new Error(`edit ${editIndex + 1} requires currentExactSource and replacement`);
    }
    if (edit.currentExactSource === edit.replacement) {
      throw new Error(`edit ${editIndex + 1} does not change the source`);
    }
    const sourcePath = safeSourcePath(root, edit.sourceFile);
    const source = await readFile(sourcePath, "utf8");
    const start = uniqueIndex(source, edit.currentExactSource, `edit ${editIndex + 1} currentExactSource`);
    const end = start + edit.currentExactSource.length;
    for (const request of editRequests) {
      const existingSiteProbeIds = request.existingSiteProbeIds || [];
      const currentSiteMatched = existingSiteProbeIds.length > 0 &&
        containsEveryMarkerPair(edit.currentExactSource, existingSiteProbeIds);
      if (existingSiteProbeIds.length > 0 && !currentSiteMatched) {
        throw new Error(
          `edit ${editIndex + 1} currentExactSource omits existing site markers for ${request.probeId}`
        );
      }
      if (
        !edit.currentExactSource.includes(request.anchor.exactSource) &&
        !currentSiteMatched &&
        !matchesInstrumentedAnchor(
          edit.currentExactSource,
          request,
          request.anchorContextSites
        )
      ) {
        throw new Error(
          `edit ${editIndex + 1} does not contain original anchor for ${request.probeId}`
        );
      }
      if (
        request.probeTemplate !== "function_reached" &&
        request.probeTemplate !== "branch_reached" &&
        !edit.replacement.includes(request.anchor.exactSource) &&
        !currentSiteMatched &&
        !matchesInstrumentedAnchor(
          edit.replacement,
          request,
          request.replacementContextSites
        )
      ) {
        throw new Error(
          `edit ${editIndex + 1} replacement removes original anchor for ${request.probeId}`
        );
      }
      validateProbeCode(edit.replacement, request);
    }
    validateNonProbeCodePreserved(edit, editRequests);
    if (editRequests.every((request) =>
      Array.isArray(request.existingSiteProbeIds) &&
      request.existingSiteProbeIds.length > 0
    )) {
      const withoutNewProbes = stripProbeBlocks(
        edit.replacement,
        edit.probeIds
      );
      if (withoutNewProbes !== edit.currentExactSource) {
        throw new Error(
          `edit ${editIndex + 1} changes an existing site beyond adding the requested probe blocks`
        );
      }
    }
    for (const marker of markersIn(edit.currentExactSource)) {
      if (!edit.replacement.includes(marker)) {
        throw new Error(`edit ${editIndex + 1} removes existing marker ${marker}`);
      }
    }
    const expressionSiteCount = new Set(
      editRequests
        .filter((request) => request.probeTemplate === "expression_result")
        .map((request) => request.siteKey)
    ).size;
    if (expressionSiteCount > 0) {
      const wrapperCount = (
        edit.replacement.match(
          /\(\s*\(?__htmlGameEvalValue(?:\s*:\s*any)?\)?\s*=>/g
        ) || []
      ).length;
      if (wrapperCount > expressionSiteCount) {
        throw new Error(`edit ${editIndex + 1} nests or duplicates expression wrappers`);
      }
    }
    edits.push({
      sourceFile: edit.sourceFile,
      currentExactSource: edit.currentExactSource,
      replacement: edit.replacement,
      start,
      end
    });
  }

  for (const probeId of requestById.keys()) {
    if (!seenProbeIds.has(probeId)) {
      throw new Error(`missing edit for probeId ${JSON.stringify(probeId)}`);
    }
  }
  for (const key of expectedSiteKeys) {
    if (!seenSiteKeys.has(key)) throw new Error(`missing edit for siteKey ${JSON.stringify(key)}`);
  }
  rejectOverlappingEdits(edits);
  const simulated = await simulateEdits(root, edits);
  const expectedProbeFiles = new Map(knownProbeFiles);
  for (const request of requests) {
    expectedProbeFiles.set(request.probeId, request.anchor.sourceFile);
  }
  for (const [probeId, sourceFile] of expectedProbeFiles) {
    const source = simulated.get(sourceFile) ?? await readFile(safeSourcePath(root, sourceFile), "utf8");
    requireMarkerPair(source, probeId);
  }
  return { edits };
}

function validateProbeCode(replacement, request) {
  requireMarkerPair(replacement, request.probeId);
  const id = JSON.stringify(request.probeId);
  if (request.probeTemplate === "expression_result") {
    requireSnippet(replacement, `?.("expression", ${id}, __htmlGameEvalValue)`, request.probeId);
    return;
  }
  if (request.probeTemplate === "statement_state_value") {
    requireSnippet(replacement, `?.("state", ${id},`, request.probeId);
    requireSnippet(replacement, `"value")`, request.probeId);
    return;
  }
  if (request.probeTemplate === "statement_state_transition") {
    requireSnippet(replacement, `?.("state", ${id},`, request.probeId);
    requireSnippet(replacement, `"before")`, request.probeId);
    requireSnippet(replacement, `"after")`, request.probeId);
    return;
  }
  requireSnippet(replacement, `?.("reached", ${id})`, request.probeId);
}

function requireSnippet(source, snippet, probeId) {
  if (!source.includes(snippet)) {
    throw new Error(`probe ${JSON.stringify(probeId)} is missing required runtime call ${snippet}`);
  }
}

function matchesInstrumentedAnchor(source, request, contextSites = []) {
  const anchor = request.anchor.exactSource;
  const trustedProbeIds = [...new Set(
    contextSites.flatMap((site) => site.probeIds || [])
  )];
  if (
    trustedProbeIds.length > 0 &&
    containsEveryMarkerPair(source, trustedProbeIds) &&
    containsCodeTokenSequence(
      stripProbeBlocks(source, trustedProbeIds),
      anchor
    )
  ) {
    return true;
  }
  const exactSites = contextSites.filter(
    (site) => site.originalAnchor === anchor
  );
  const positioned = contextSites
    .filter((site) => site.originalAnchor !== anchor)
    .map((site) => {
      const start = anchor.indexOf(site.originalAnchor);
      return {
        ...site,
        start,
        end: start + site.originalAnchor.length
      };
    })
    .filter((site) => site.start >= 0)
    .sort((left, right) => left.start - right.start || right.end - left.end);
  const selected = [];
  let anchorCursor = 0;
  for (const site of positioned) {
    if (site.start < anchorCursor) continue;
    selected.push(site);
    anchorCursor = site.end;
  }
  if (selected.length === 0) {
    return exactSites.some((site) =>
      ["function_reached", "branch_reached"].includes(site.probeTemplate) &&
      containsMarkerPair(source, site.probeIds)
    );
  }

  const prefix = anchor.slice(0, selected[0].start);
  let matchedPrefix = prefix;
  let prefixStart = prefix.length > 0 ? source.indexOf(prefix) : 0;
  if (prefixStart < 0 && prefix.trimEnd() !== prefix) {
    matchedPrefix = prefix.trimEnd();
    prefixStart = source.indexOf(matchedPrefix);
  }
  if (prefixStart < 0) return false;
  let sourceCursor = prefixStart + matchedPrefix.length;

  for (const [index, site] of selected.entries()) {
    const nextAnchorStart = selected[index + 1]?.start ?? anchor.length;
    const nextFragment = anchor.slice(site.end, nextAnchorStart);
    let nextSourceStart = nextFragment.length > 0
      ? source.indexOf(nextFragment, sourceCursor)
      : source.length;
    let matched = false;
    while (nextSourceStart >= sourceCursor) {
      const interval = source.slice(sourceCursor, nextSourceStart);
      if (
        containsMarkerPair(interval, site.probeIds) &&
        (
          interval.includes(site.originalAnchor) ||
          ["function_reached", "branch_reached"].includes(site.probeTemplate)
        )
      ) {
        matched = true;
        break;
      }
      if (nextFragment.length === 0) break;
      nextSourceStart = source.indexOf(nextFragment, nextSourceStart + 1);
    }
    if (!matched) return false;
    sourceCursor = nextSourceStart + nextFragment.length;
  }
  return true;
}

function containsMarkerPair(source, probeIds = []) {
  return probeIds.some((probeId) => {
    const begin = source.indexOf(markerBegin(probeId));
    const end = source.indexOf(markerEnd(probeId), begin);
    return begin >= 0 && end >= begin;
  });
}

function containsEveryMarkerPair(source, probeIds = []) {
  return probeIds.every((probeId) => {
    const begin = markerBegin(probeId);
    const end = markerEnd(probeId);
    return countOccurrences(source, begin) === 1 &&
      countOccurrences(source, end) === 1 &&
      source.indexOf(begin) < source.indexOf(end);
  });
}

function stripProbeBlocks(source, probeIds = []) {
  let stripped = source;
  for (const probeId of probeIds) {
    const begin = markerBegin(probeId);
    const end = markerEnd(probeId);
    const beginIndex = stripped.indexOf(begin);
    const endIndex = stripped.indexOf(end, beginIndex);
    if (beginIndex < 0 || endIndex < beginIndex) continue;
    const endTokenIndex = endIndex + end.length;
    const lineStart = stripped.lastIndexOf("\n", beginIndex - 1) + 1;
    const nextNewline = stripped.indexOf("\n", endTokenIndex);
    const lineEnd = nextNewline < 0 ? stripped.length : nextNewline;
    const prefixOnLine = stripped.slice(lineStart, beginIndex);
    const suffixOnLine = stripped.slice(endTokenIndex, lineEnd);
    let removeStart = beginIndex;
    let removeEnd = endTokenIndex;
    if (prefixOnLine.trim().length === 0 && suffixOnLine.trim().length === 0) {
      removeStart = lineStart;
      if (nextNewline >= 0) {
        removeEnd = nextNewline + 1;
      } else if (removeStart > 0 && stripped[removeStart - 1] === "\n") {
        removeStart--;
      }
    } else if (
      prefixOnLine.trim().length === 0 &&
      suffixOnLine.trim().length > 0 &&
      lineStart > 0 &&
      stripped[lineStart - 1] === "\n"
    ) {
      removeStart = lineStart - 1;
    }
    stripped = stripped.slice(0, removeStart) + stripped.slice(removeEnd);
  }
  return stripped;
}

function validateNonProbeCodePreserved(edit, requests) {
  if (requests.some((request) =>
    request.probeTemplate === "expression_result" ||
    request.probeTemplate === "statement_state_transition"
  )) {
    return;
  }
  const withoutNewProbes = stripProbeBlocks(edit.replacement, edit.probeIds);
  const currentTokens = tokenizeCode(edit.currentExactSource, { includeComments: true });
  const replacementTokens = tokenizeCode(withoutNewProbes, { includeComments: true });
  if (
    tokenArraysEqual(currentTokens, replacementTokens) ||
    differsOnlyByBalancedAddedBraces(currentTokens, replacementTokens) ||
    (
      requests.every((request) => request.probeTemplate === "function_reached") &&
      differsOnlyByExpressionArrowExpansion(currentTokens, replacementTokens)
    )
  ) {
    return;
  }
  throw new Error("edit changes game code outside probe instrumentation");
}

function containsCodeTokenSequence(source, snippet) {
  const sourceTokens = tokenizeCode(source);
  const snippetTokens = tokenizeCode(snippet);
  if (snippetTokens.length === 0 || snippetTokens.length > sourceTokens.length) return false;
  outer: for (let start = 0; start <= sourceTokens.length - snippetTokens.length; start++) {
    for (let offset = 0; offset < snippetTokens.length; offset++) {
      if (sourceTokens[start + offset] !== snippetTokens[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function tokenArraysEqual(left, right) {
  return left.length === right.length && left.every((token, index) => token === right[index]);
}

function differsOnlyByBalancedAddedBraces(currentTokens, replacementTokens) {
  const memo = new Map();
  function visit(currentIndex, replacementIndex, addedBraceDepth) {
    const key = `${currentIndex}:${replacementIndex}:${addedBraceDepth}`;
    if (memo.has(key)) return memo.get(key);
    if (replacementIndex === replacementTokens.length) {
      return currentIndex === currentTokens.length && addedBraceDepth === 0;
    }
    let matched = false;
    if (
      currentIndex < currentTokens.length &&
      currentTokens[currentIndex] === replacementTokens[replacementIndex]
    ) {
      matched = visit(currentIndex + 1, replacementIndex + 1, addedBraceDepth);
    }
    if (!matched && replacementTokens[replacementIndex] === "{") {
      matched = visit(currentIndex, replacementIndex + 1, addedBraceDepth + 1);
    }
    if (
      !matched &&
      replacementTokens[replacementIndex] === "}" &&
      addedBraceDepth > 0
    ) {
      matched = visit(currentIndex, replacementIndex + 1, addedBraceDepth - 1);
    }
    memo.set(key, matched);
    return matched;
  }
  return visit(0, 0, 0);
}

function differsOnlyByExpressionArrowExpansion(currentTokens, replacementTokens) {
  for (let arrowIndex = 0; arrowIndex < replacementTokens.length - 2; arrowIndex++) {
    if (
      replacementTokens[arrowIndex] !== "=>" ||
      replacementTokens[arrowIndex + 1] !== "{" ||
      replacementTokens[arrowIndex + 2] !== "return"
    ) {
      continue;
    }
    let braceDepth = 0;
    let closingBraceIndex = -1;
    for (let index = arrowIndex + 1; index < replacementTokens.length; index++) {
      if (replacementTokens[index] === "{") braceDepth++;
      if (replacementTokens[index] === "}") braceDepth--;
      if (braceDepth === 0) {
        closingBraceIndex = index;
        break;
      }
    }
    if (
      closingBraceIndex < 0 ||
      replacementTokens[closingBraceIndex - 1] !== ";"
    ) {
      continue;
    }
    const collapsed = [
      ...replacementTokens.slice(0, arrowIndex + 1),
      ...replacementTokens.slice(arrowIndex + 3, closingBraceIndex - 1),
      ...replacementTokens.slice(closingBraceIndex + 1)
    ];
    if (
      tokenArraysEqual(currentTokens, collapsed) ||
      differsOnlyByBalancedAddedBraces(currentTokens, collapsed)
    ) {
      return true;
    }
  }
  return false;
}

function tokenizeCode(source, { includeComments = false } = {}) {
  const tokens = [];
  const punctuators = [
    ">>>=", "===", "!==", ">>>", "**=", "&&=", "||=", "??=", "=>",
    "==", "!=", "<=", ">=", "++", "--", "&&", "||", "??", "?.",
    "**", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>"
  ];
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (source.startsWith("//", index)) {
      const end = source.indexOf("\n", index + 2);
      const next = end < 0 ? source.length : end;
      if (includeComments) tokens.push(source.slice(index, next));
      index = next;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      const next = end < 0 ? source.length : end + 2;
      if (includeComments) tokens.push(source.slice(index, next));
      index = next;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      const quote = character;
      let next = index + 1;
      while (next < source.length) {
        if (source[next] === "\\") {
          next += 2;
          continue;
        }
        if (source[next] === quote) {
          next++;
          break;
        }
        next++;
      }
      tokens.push(source.slice(index, next));
      index = next;
      continue;
    }
    const identifier = source.slice(index).match(/^[A-Za-z_$][A-Za-z0-9_$]*/)?.[0];
    if (identifier) {
      tokens.push(identifier);
      index += identifier.length;
      continue;
    }
    const number = source.slice(index).match(/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?n?)/)?.[0];
    if (number) {
      tokens.push(number);
      index += number.length;
      continue;
    }
    const punctuator = punctuators.find((candidate) => source.startsWith(candidate, index));
    if (punctuator) {
      tokens.push(punctuator);
      index += punctuator.length;
      continue;
    }
    tokens.push(character);
    index++;
  }
  return tokens;
}

function mergeAnchorContextSites(sites) {
  const merged = new Map();
  for (const site of sites) {
    const existing = merged.get(site.siteKey);
    if (!existing) {
      merged.set(site.siteKey, {
        ...site,
        probeIds: [...new Set(site.probeIds)]
      });
      continue;
    }
    existing.probeIds = [...new Set([...existing.probeIds, ...site.probeIds])];
  }
  return [...merged.values()];
}

function markerBegin(probeId) {
  return `/* TRACE_PROBE_BEGIN ${probeId} */`;
}

function markerEnd(probeId) {
  return `/* TRACE_PROBE_END ${probeId} */`;
}

function requireMarkerPair(source, probeId) {
  const begin = markerBegin(probeId);
  const end = markerEnd(probeId);
  if (countOccurrences(source, begin) !== 1 || countOccurrences(source, end) !== 1) {
    throw new Error(`probe ${JSON.stringify(probeId)} must have exactly one marker pair`);
  }
  if (source.indexOf(begin) > source.indexOf(end)) {
    throw new Error(`probe ${JSON.stringify(probeId)} marker order is invalid`);
  }
}

function markersIn(source) {
  return source.match(/\/\* TRACE_PROBE_(?:BEGIN|END) [^*\r\n]+ \*\//g) || [];
}

function countOccurrences(source, value) {
  let count = 0;
  let cursor = 0;
  while ((cursor = source.indexOf(value, cursor)) >= 0) {
    count++;
    cursor += value.length;
  }
  return count;
}

function uniqueIndex(source, exact, label) {
  const start = source.indexOf(exact);
  if (start < 0) throw new Error(`${label} was not found`);
  if (source.indexOf(exact, start + exact.length) >= 0) {
    throw new Error(`${label} is not unique`);
  }
  return start;
}

function rejectOverlappingEdits(edits) {
  const byFile = new Map();
  for (const edit of edits) {
    if (!byFile.has(edit.sourceFile)) byFile.set(edit.sourceFile, []);
    byFile.get(edit.sourceFile).push(edit);
  }
  for (const [sourceFile, fileEdits] of byFile) {
    const sorted = [...fileEdits].sort((left, right) => left.start - right.start);
    for (let index = 1; index < sorted.length; index++) {
      if (sorted[index].start < sorted[index - 1].end) {
        throw new Error(`source edits overlap in ${sourceFile}`);
      }
    }
  }
}

async function simulateEdits(root, edits) {
  const result = new Map();
  const files = [...new Set(edits.map((edit) => edit.sourceFile))];
  for (const sourceFile of files) {
    let source = await readFile(safeSourcePath(root, sourceFile), "utf8");
    const fileEdits = edits
      .filter((edit) => edit.sourceFile === sourceFile)
      .sort((left, right) => right.start - left.start);
    for (const edit of fileEdits) {
      source =
        source.slice(0, edit.start) +
        edit.replacement +
        source.slice(edit.end);
    }
    result.set(sourceFile, source);
  }
  return result;
}

async function applyEdits(root, edits) {
  const simulated = await simulateEdits(root, edits);
  await Promise.all(
    [...simulated].map(([sourceFile, source]) =>
      writeFile(safeSourcePath(root, sourceFile), source, "utf8")
    )
  );
}

async function currentSourceFiles({ root, requests, maxFileBytes }) {
  const sourceFiles = [];
  for (const sourceFile of [...new Set(requests.map((request) => request.anchor.sourceFile))]) {
    const source = await readFile(safeSourcePath(root, sourceFile), "utf8");
    const fileRequests = requests.filter((request) => request.anchor.sourceFile === sourceFile);
    sourceFiles.push({
      sourceFile,
      content: source.length <= maxFileBytes
        ? source
        : sourceExcerpts(source, fileRequests, maxFileBytes),
      complete: source.length <= maxFileBytes,
      totalCharacters: source.length
    });
  }
  return sourceFiles;
}

function sourceExcerpts(source, requests, maxFileBytes) {
  const excerpts = [];
  const radius = Math.max(1000, Math.floor(maxFileBytes / Math.max(2, requests.length * 2)));
  for (const request of requests) {
    let anchorStart = source.indexOf(request.anchor.exactSource);
    if (anchorStart < 0) {
      for (const site of request.anchorContextSites || []) {
        for (const probeId of site.probeIds || []) {
          anchorStart = source.indexOf(markerBegin(probeId));
          if (anchorStart >= 0) break;
        }
        if (anchorStart >= 0) break;
      }
    }
    if (anchorStart < 0) continue;
    excerpts.push(
      source.slice(
        Math.max(0, anchorStart - radius),
        Math.min(source.length, anchorStart + request.anchor.exactSource.length + radius)
      )
    );
  }
  return excerpts.join("\n\n/* SOURCE_EXCERPT_BOUNDARY */\n\n").slice(0, maxFileBytes);
}

function siteKey(plan) {
  return stableKey([
    plan.anchor.sourceFile,
    plan.anchor.symbol,
    plan.anchor.exactSource
  ]);
}

function identityKey(plan) {
  return stableKey([
    plan.anchor.sourceFile,
    plan.anchor.symbol,
    plan.anchor.exactSource,
    plan.probeTemplate,
    plan.assertion
  ]);
}

function stableKey(value) {
  return `site-${hashString(JSON.stringify(value))}`;
}

function hashString(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function makeProbeId(index, traceName) {
  const safeName = String(traceName || `trace-${index + 1}`)
    .replace(/[^a-z0-9_.:-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || `trace-${index + 1}`;
  return `${String(index + 1).padStart(3, "0")}:${safeName}`;
}

function isSourceProbePlan(plan) {
  return plan?.status === "single_probe";
}

function sourceProbeDisposition(plan) {
  return "single_probe";
}

function nonSourceEntryStatus(plan) {
  if (plan?.status === "composite_required") return "composite_required";
  if (plan?.status === "requirement_missing") return "requirement_missing";
  if (plan?.status === "visual_fallback") return "visual_fallback";
  if (plan?.status === "skip") return "skip";
  return "skipped";
}

function downgradePendingEntriesToCompositeRequired({
  activeEntries,
  pendingRequests,
  attempts,
  reason
}) {
  const pendingProbeIds = new Set(
    pendingRequests.map((request) => request.probeId)
  );
  for (const entry of activeEntries) {
    if (!pendingProbeIds.has(entry.probeId)) continue;
    const failedProbeId = entry.probeId;
    const failureReason = reason || "probe instrumentation did not return a valid edit";
    entry.status = "composite_required";
    entry.verificationMode = "composite_required";
    entry.requirementSatisfied = null;
    entry.reason =
      `single-probe instrumentation did not produce a valid edit after ${attempts} attempts: ` +
      failureReason;
    entry.instrumentationFallback = {
      from: "single_probe",
      attempts,
      failedProbeId,
      reason: failureReason
    };
    entry.probeId = null;
    entry.anchor = null;
    entry.probeTemplate = null;
    entry.assertion = null;
    entry.siteKey = null;
    entry.siteKeys = [];
    entry.probes = [];
  }
}

function probesForPlan(plan, probeId) {
  const probe = {
    probeId,
    probeTemplate: plan.probeTemplate,
    anchor: plan.anchor,
    assertion: plan.assertion
  };
  return [{
    ...probe,
    siteKey: siteKey(probe),
    identityKey: identityKey(probe)
  }];
}

function safeSourcePath(root, sourceFile) {
  if (typeof sourceFile !== "string" || sourceFile.length === 0) {
    throw new Error("sourceFile must be a non-empty relative path");
  }
  const path = resolve(root, sourceFile);
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`sourceFile escapes instrumented root: ${sourceFile}`);
  }
  return path;
}

function summarize(entries) {
  const summary = { total: entries.length };
  for (const entry of entries) {
    summary[entry.status] = (summary[entry.status] || 0) + 1;
  }
  return summary;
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

async function prepareOutputRoot({ root, instrumentedRoot, force, resume }) {
  if (resume && force) {
    throw new Error("probe instrumentation cannot use force and resume together");
  }
  if (resume) {
    if (!(await exists(instrumentedRoot))) {
      throw new Error(
        `cannot resume probe instrumentation because output root does not exist: ${instrumentedRoot}`
      );
    }
    await linkDependencies(root, instrumentedRoot);
    return;
  }
  if (await exists(instrumentedRoot)) {
    if (!force) {
      throw new Error(
        `instrumented output root already exists: ${instrumentedRoot}; use force to replace it`
      );
    }
    await rm(instrumentedRoot, { recursive: true, force: true });
  }
  await copySourceRoot(root, instrumentedRoot);
  await linkDependencies(root, instrumentedRoot);
}

async function copySourceRoot(root, destination) {
  await cp(root, destination, {
    recursive: true,
    filter: (source) => {
      if (source === root) return true;
      return !SKIPPED_COPY_DIRECTORIES.has(source.split(/[\\/]/).at(-1));
    }
  });
}

async function linkDependencies(root, destination) {
  const sourceModules = join(root, "node_modules");
  if (!(await exists(sourceModules))) return;
  const destinationModules = join(destination, "node_modules");
  if (await exists(destinationModules)) return;
  await symlink(sourceModules, destinationModules, "junction");
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}
