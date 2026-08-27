import { readFile } from "node:fs/promises";

export const REPLAY_PROBE_EVIDENCE_VERSION = 1;

export function replayProbeEvidencePath(videoPath) {
  return `${videoPath}.probes.json`;
}

export function validateReplayProbeEvidence(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("replay Probe evidence must be an object");
  }
  if (value.version !== REPLAY_PROBE_EVIDENCE_VERSION) {
    throw new Error(`unsupported replay Probe evidence version ${value.version}`);
  }
  if (value.complete !== true) {
    throw new Error("replay Probe evidence is incomplete");
  }
  if (!value.snapshot || typeof value.snapshot !== "object") {
    throw new Error("replay Probe evidence requires a snapshot");
  }
  if (!value.snapshot.records || typeof value.snapshot.records !== "object") {
    throw new Error("replay Probe evidence snapshot requires records");
  }
  return value;
}

export async function readReplayProbeEvidence(videoPath) {
  const path = replayProbeEvidencePath(videoPath);
  let value;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`invalid replay Probe evidence ${path}: ${error.message}`);
  }
  try {
    return validateReplayProbeEvidence(value);
  } catch (error) {
    throw new Error(`invalid replay Probe evidence ${path}: ${error.message}`);
  }
}

export function matchedReplayProbeTiming(evidence, probeId) {
  const record = evidence?.snapshot?.records?.[probeId];
  const evaluation = record?.assertionEvaluation;
  if (!record || evaluation?.passed !== true) return null;
  const candidates = [
    [evaluation.matchedObservation?.atMs, "same_replay_matched_observation"],
    [evaluation.matchedTransition?.afterObservation?.atMs, "same_replay_transition_after"],
    [record.observations?.find((item) => item.sequence === evaluation.matchedSequence)?.atMs,
      "same_replay_matched_sequence"],
    [record.observations?.[0]?.atMs, "same_replay_first_observation"]
  ];
  for (const [value, basis] of candidates) {
    const atMs = Number(value);
    if (Number.isFinite(atMs) && atMs >= 0) return { atMs, basis };
  }
  return null;
}
