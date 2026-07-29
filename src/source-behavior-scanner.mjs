import { extname } from "node:path";

const MAX_EXCERPT_CHARS = 420;
const CONTEXT_RADIUS = 3;

export const SOURCE_BEHAVIOR_CATEGORIES = [
  {
    id: "startup_modes",
    title: "Startup, scenes, and game modes",
    objective:
      "Find externally visible startup, initialization, scene transition, mode, pause, resume, reset, and restart behavior.",
    signals: [
      ["lifecycle", /\b(?:constructor|init(?:ialize)?|setup|boot|start|load|mount|create|dispose|reset|restart)\b/i],
      ["scene-or-mode", /\b(?:scene|screen|mode|menu|intro|tutorial|playing|paused|gameOver|game_over|victory|defeat)\b/i],
      ["lifecycle-event", /\b(?:DOMContentLoaded|load|beforeunload|visibilitychange)\b/i]
    ]
  },
  {
    id: "player_interactions",
    title: "Player input and interactions",
    objective:
      "Find every distinct player input path, interaction primitive, control, selection, drag, gesture, and command.",
    signals: [
      ["event-handler", /\b(?:addEventListener|removeEventListener|onclick|onkeydown|onkeyup|onpointer|onmouse|ontouch|onwheel)\b/i],
      ["input-event", /\b(?:click|dblclick|keydown|keyup|pointerdown|pointerup|pointermove|mousedown|mouseup|mousemove|touchstart|touchend|touchmove|wheel)\b/i],
      ["interaction", /\b(?:drag|drop|swipe|tap|select|deselect|interact|activate|control|input|hitTest|containsPoint)\b/i]
    ]
  },
  {
    id: "persistent_state",
    title: "Important persistent state mutations",
    objective:
      "Find mutations of gameplay state that remain relevant after the current statement or frame.",
    signals: [
      ["state-field", /\b(?:state|status|score|health|lives|level|round|wave|inventory|selected|unlocked|progress|combo|multiplier)\b/i],
      ["mutation", /(?:\+\+|--|\+=|-=|\*=|\/=|(?<![=!<>])=(?!=)|\.push\s*\(|\.pop\s*\(|\.splice\s*\(|\.add\s*\(|\.delete\s*\(|\.set\s*\()/],
      ["storage", /\b(?:localStorage|sessionStorage|indexedDB|saveGame|loadGame)\b/i]
    ]
  },
  {
    id: "rules_and_rejections",
    title: "Rule branches and accepted or rejected paths",
    objective:
      "Find gameplay rules whose branches accept, reject, allow, block, validate, or alter a player-visible outcome.",
    signals: [
      ["branch", /^\s*(?:if|else\s+if|switch|case)\b/],
      ["rule-language", /\b(?:can|cannot|allowed|blocked|valid|invalid|eligible|adjacent|occupied|available|require|prevent|reject|accept)\b/i],
      ["rule-return", /\breturn\s+(?:true|false|null|undefined)\b/]
    ]
  },
  {
    id: "thresholds_and_boundaries",
    title: "Thresholds, boundaries, and different outcomes",
    objective:
      "Find comparisons and boundary conditions where values on different sides produce meaningfully different visible behavior.",
    signals: [
      ["comparison", /(?:===|!==|==|!=|>=|<=|>|<)/],
      ["boundary-value", /\b(?:min|max|limit|threshold|target|capacity|length|count|score|health|lives|time|width|height|row|column|edge|bounds?)\b/i],
      ["clamp-or-range", /\b(?:Math\.(?:min|max)|clamp|inRange|outOfBounds|overflow|underflow)\b/i]
    ]
  },
  {
    id: "entities_and_world",
    title: "Entities, collisions, and world changes",
    objective:
      "Find creation, removal, movement, collision, spatial relation, and world or board changes for gameplay entities.",
    signals: [
      ["entity-lifecycle", /\b(?:spawn|create|instantiate|destroy|remove|despawn|addChild|removeChild)\b/i],
      ["entity", /\b(?:player|enemy|boss|projectile|bullet|entity|sprite|tile|cell|piece|coin|pickup|obstacle|platform)\b/i],
      ["spatial", /\b(?:collision|collide|intersect|overlap|distance|position|velocity|grid|board|world|physics)\b/i]
    ]
  },
  {
    id: "timers_and_automatic_behavior",
    title: "Timers, asynchronous, and automatic behavior",
    objective:
      "Find time-driven, asynchronous, animated, scheduled, repeated, and automatic state transitions.",
    signals: [
      ["timer", /\b(?:setTimeout|clearTimeout|setInterval|clearInterval|requestAnimationFrame|cancelAnimationFrame)\b/],
      ["async", /\b(?:async|await|Promise|then|onComplete|callback)\b/],
      ["time-driven", /\b(?:timer|elapsed|duration|delay|cooldown|interval|delta|tick|update|loop|animate|tween|auto)\b/i]
    ]
  },
  {
    id: "progression_and_terminal",
    title: "Progression, rewards, terminal states, and recovery",
    objective:
      "Find level or round progression, rewards, unlocks, wins, losses, death, game over, retry, restart, and recovery behavior.",
    signals: [
      ["progression", /\b(?:level|round|wave|stage|progress|advance|nextLevel|nextRound|unlock|achievement|tutorial)\b/i],
      ["reward", /\b(?:score|reward|bonus|combo|multiplier|coin|points?|experience|xp)\b/i],
      ["terminal-or-recovery", /\b(?:win|won|victory|lose|lost|defeat|dead|death|gameOver|game_over|retry|restart|reset|respawn|revive)\b/i]
    ]
  },
  {
    id: "presentation_and_feedback",
    title: "Visual feedback, UI, layout, and audio",
    objective:
      "Find visible or audible feedback, HUD updates, effects, animation, layout, resize, orientation, and presentation changes.",
    signals: [
      ["dom-ui", /\b(?:textContent|innerText|innerHTML|classList|dataset|aria-|hidden|disabled|style\.)\b/i],
      ["rendering", /\b(?:drawImage|fillText|strokeText|fillRect|strokeRect|render|paint|sprite|particle|opacity|visible)\b/i],
      ["feedback", /\b(?:flash|shake|pulse|highlight|message|label|hud|overlay|modal|toast|audio|sound|music|vibrate)\b/i],
      ["layout", /\b(?:resize|orientation|fullscreen|portrait|landscape|viewport|canvas\.(?:width|height))\b/i]
    ]
  }
];

const RUNTIME_EXTENSIONS = new Set([
  ".css",
  ".htm",
  ".html",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx"
]);

export function scanSourceBehaviorInventory(snapshot) {
  const categories = SOURCE_BEHAVIOR_CATEGORIES.map((category) => ({
    id: category.id,
    title: category.title,
    objective: category.objective,
    candidates: []
  }));
  const categoryById = new Map(categories.map((category) => [category.id, category]));
  const sourceFiles = [];

  for (const file of snapshot.files || []) {
    if (!RUNTIME_EXTENSIONS.has(extname(file.path).toLowerCase())) continue;
    const lines = file.content.split(/\r?\n/);
    sourceFiles.push({ path: file.path, lineCount: lines.length });
    let symbol = "<module>";

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      symbol = inferDeclaredSymbol(line, symbol);
      if (!isCandidateLine(line)) continue;

      for (const definition of SOURCE_BEHAVIOR_CATEGORIES) {
        const signals = definition.signals
          .filter(([, pattern]) => pattern.test(line))
          .map(([name]) => name);
        if (!matchesDefinition(definition.id, line, signals)) continue;
        categoryById.get(definition.id).candidates.push({
          id: "",
          sourceFile: file.path,
          line: index + 1,
          symbol,
          signals,
          exactSource: shorten(line.trim(), MAX_EXCERPT_CHARS),
          context: sourceContext(lines, index)
        });
      }
    }
  }

  for (const category of categories) {
    category.candidates = collapseCandidates(
      deduplicateCandidates(category.candidates)
    ).map((candidate, index) => ({
      ...candidate,
      id: `${category.id}-${String(index + 1).padStart(4, "0")}`
    }));
  }

  return {
    version: 1,
    scannerRole:
      "High-recall source evidence discovery only. Candidates are not validation targets and are not final trigger anchors.",
    sourceFiles,
    categories,
    summary: {
      sourceFileCount: sourceFiles.length,
      candidateCount: categories.reduce(
        (total, category) => total + category.candidates.length,
        0
      ),
      categoryCounts: Object.fromEntries(
        categories.map((category) => [category.id, category.candidates.length])
      )
    }
  };
}

function isCandidateLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 2_000) return false;
  if (/^(?:\/\/|\/\*|\*|<!--)/.test(trimmed)) return false;
  return true;
}

function matchesDefinition(categoryId, line, signals) {
  if (signals.length === 0) return false;
  if (categoryId === "persistent_state") {
    return signals.includes("storage") ||
      (signals.includes("state-field") && signals.includes("mutation"));
  }
  if (categoryId === "thresholds_and_boundaries") {
    if (signals.includes("clamp-or-range")) return true;
    if (!signals.includes("comparison")) return false;
    return (
      signals.includes("boundary-value") ||
      /^\s*(?:if|else\s+if|while|for|case|return)\b/.test(line) ||
      /(?:===|!==|==|!=|>=|<=|>|<)\s*-?\d+(?:\.\d+)?\b/.test(line)
    );
  }
  return true;
}

function inferDeclaredSymbol(line, previous) {
  const patterns = [
    /\bclass\s+([A-Za-z_$][\w$]*)/,
    /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
    /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/
  ];
  const ignored = new Set(["if", "for", "while", "switch", "catch"]);
  for (const pattern of patterns) {
    const match = line.match(pattern);
    if (match && !ignored.has(match[1])) return match[1];
  }
  return previous;
}

function sourceContext(lines, index) {
  const start = Math.max(0, index - CONTEXT_RADIUS);
  const end = Math.min(lines.length, index + CONTEXT_RADIUS + 1);
  return lines
    .slice(start, end)
    .map((line, offset) => {
      const lineNumber = start + offset + 1;
      return `${lineNumber}: ${shorten(line, MAX_EXCERPT_CHARS)}`;
    })
    .join("\n");
}

function deduplicateCandidates(candidates) {
  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = `${candidate.sourceFile}:${candidate.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function collapseCandidates(candidates) {
  const bundles = [];
  for (const candidate of candidates) {
    const previous = bundles.at(-1);
    const canMerge =
      previous &&
      previous.sourceFile === candidate.sourceFile &&
      previous.symbol === candidate.symbol &&
      candidate.line - previous.endLine <= CONTEXT_RADIUS * 2 + 1 &&
      previous.evidence.length < 8;
    if (!canMerge) {
      bundles.push({
        ...candidate,
        endLine: candidate.line,
        evidence: [
          {
            line: candidate.line,
            signals: candidate.signals,
            exactSource: candidate.exactSource
          }
        ]
      });
      continue;
    }

    previous.endLine = candidate.line;
    previous.signals = [...new Set([...previous.signals, ...candidate.signals])];
    previous.evidence.push({
      line: candidate.line,
      signals: candidate.signals,
      exactSource: candidate.exactSource
    });
    previous.context = mergeNumberedContexts(previous.context, candidate.context);
  }
  return bundles;
}

function mergeNumberedContexts(left, right) {
  const numbered = new Map();
  const unnumbered = [];
  for (const line of `${left}\n${right}`.split("\n")) {
    const match = line.match(/^(\d+):/);
    if (match) numbered.set(Number(match[1]), line);
    else if (line && !unnumbered.includes(line)) unnumbered.push(line);
  }
  return [
    ...[...numbered.entries()]
      .sort(([leftLine], [rightLine]) => leftLine - rightLine)
      .map(([, line]) => line),
    ...unnumbered
  ].join("\n");
}

function shorten(value, maxChars) {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars - 1)}…`;
}
