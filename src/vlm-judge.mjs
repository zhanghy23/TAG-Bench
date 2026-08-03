import { readFile, stat } from "node:fs/promises";
import { extname, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject, validateJudgeResult } from "./contracts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "vlm-judge.system.md");

export async function judgeVideo({
  profile,
  videoPath,
  rubric,
  scenario = null,
  trace = null
}) {
  const metadata = await stat(videoPath);
  const maxBytes = Number(profile.maxVideoBytes || 50 * 1024 * 1024);
  if (metadata.size > maxBytes) {
    throw new Error(`video is ${metadata.size} bytes, above judge.maxVideoBytes=${maxBytes}`);
  }
  const systemPrompt = await readFile(SYSTEM_PROMPT_PATH, "utf8");
  const video = await readFile(videoPath);
  const mime = videoMime(videoPath);
  const contextText = [
    "Evaluate the attached replay video.",
    ...(scenario
      ? [
          "",
          "VALIDATION SCENARIO:",
          JSON.stringify({
            targetId: scenario.targetId,
            originalTarget: scenario.originalTarget,
            triggerState: scenario.triggerState,
            expectedOutcome: scenario.expectedOutcome
          }, null, 2),
          "",
          "Judge the expectedOutcome from video evidence after the replay enters triggerState. Do not treat the source probe as proof that the expectedOutcome is correct."
        ]
      : []),
    ...(trace
      ? [
          "",
          "REPLAY TRACE PURPOSE:",
          JSON.stringify({
            name: trace.name,
            purpose: trace.purpose,
            coverage: trace.coverage
          }, null, 2)
        ]
      : []),
    "",
    "SCORING RUBRIC:",
    JSON.stringify(rubric, null, 2)
  ].join("\n");

  const response = await createChatCompletion(
    profile,
    [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          { type: "text", text: contextText },
          {
            type: "video_url",
            video_url: { url: `data:${mime};base64,${video.toString("base64")}` }
          }
        ]
      }
    ],
    "VLM Judge"
  );
  const result = validateJudgeResult(
    extractJsonObject(response.text, "VLM Judge response"),
    rubric
  );
  return { result, rawText: response.text, rawResponse: response.payload };
}

function videoMime(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".mp4") return "video/mp4";
  if (extension === ".mov") return "video/quicktime";
  return "video/webm";
}
