/**
 * AI Response JSON Parser
 * ─────────────────────────────────────────────────────────────────────────────
 * Robust extractor that pulls a JSON object out of an LLM response, regardless
 * of whether the model wraps it in:
 *   1. Full markdown fence:    ```json\n{...}\n```
 *   2. Generic markdown fence: ```\n{...}\n```
 *   3. Unclosed fence:         ```json\n{...}
 *   4. Plain JSON:             {...}
 *   5. JSON with prose:        "Here are the tests:\n{...}"
 *   6. Trailing commas:        { "a": 1, }
 *   7. BOM / zero-width chars some models emit
 *
 * Used by every endpoint that round-trips JSON through an LLM (generate-tests,
 * generate-jde-tests, parse-spec, structurer, etc.) so one bug-fix here cascades
 * everywhere.
 */

export class AiResponseParseError extends Error {
  constructor(message: string, public readonly rawContent: string) {
    super(message);
    this.name = "AiResponseParseError";
  }
}

/**
 * Extracts and parses JSON from an LLM response string.
 * @param rawContent The raw content returned by the LLM.
 * @returns The parsed JSON object.
 * @throws AiResponseParseError if no valid JSON can be extracted.
 */
export function parseAiJson<T = any>(rawContent: string): T {
  if (!rawContent || typeof rawContent !== "string") {
    throw new AiResponseParseError("Empty or non-string AI response", String(rawContent));
  }

  let jsonStr = rawContent.trim();

  // Strip BOM and zero-width chars
  jsonStr = jsonStr.replace(/^\uFEFF/, "").replace(/^\u200B+/, "");

  // 1) Try to extract a fenced code block first
  const fencedMatch = jsonStr.match(/```(?:json|javascript|js)?\s*([\s\S]*?)```/i);
  if (fencedMatch) {
    jsonStr = fencedMatch[1].trim();
  } else if (jsonStr.startsWith("```")) {
    // Unclosed code fence - strip opening
    jsonStr = jsonStr.replace(/^```(?:json|javascript|js)?\s*/i, "").trim();
    jsonStr = jsonStr.replace(/```\s*$/i, "").trim();
  }

  // 2) If still surrounded by prose, find the outermost JSON object
  if (!jsonStr.startsWith("{") && !jsonStr.startsWith("[")) {
    const firstObj = jsonStr.indexOf("{");
    const firstArr = jsonStr.indexOf("[");
    let firstBrace: number;
    if (firstObj === -1) firstBrace = firstArr;
    else if (firstArr === -1) firstBrace = firstObj;
    else firstBrace = Math.min(firstObj, firstArr);

    if (firstBrace >= 0) {
      const closer = jsonStr[firstBrace] === "{" ? "}" : "]";
      const lastBrace = jsonStr.lastIndexOf(closer);
      if (lastBrace > firstBrace) {
        jsonStr = jsonStr.substring(firstBrace, lastBrace + 1);
      }
    }
  }

  // 3) First parse attempt
  try {
    return JSON.parse(jsonStr) as T;
  } catch (firstErr) {
    // 4) Attempt repair: remove trailing commas before } or ]
    try {
      const repaired = jsonStr.replace(/,(\s*[}\]])/g, "$1");
      return JSON.parse(repaired) as T;
    } catch (secondErr: any) {
      // 5) Last-ditch: response was truncated mid-string due to token limit.
      // Try to salvage the partial JSON by closing open structures.
      try {
        const salvaged = salvageTruncatedJson(jsonStr);
        if (salvaged) return JSON.parse(salvaged) as T;
      } catch {
        /* fall through */
      }
      throw new AiResponseParseError(
        `Failed to parse AI JSON: ${secondErr.message}`,
        rawContent.substring(0, 500)
      );
    }
  }
}

/**
 * Attempt to repair JSON that was truncated mid-string (common with LLM token limits).
 * Strategy: walk forward tracking brackets/quotes, then close everything still open.
 * Returns null if salvage is hopeless.
 */
function salvageTruncatedJson(jsonStr: string): string | null {
  let inString = false;
  let escaped = false;
  const stack: string[] = []; // tracks open { [ characters
  let lastCompleteCommaPos = -1; // position right after a complete object/array element

  for (let i = 0; i < jsonStr.length; i++) {
    const ch = jsonStr[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{" || ch === "[") {
      stack.push(ch);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === ",") {
      lastCompleteCommaPos = i;
    }
  }

  // If we're inside a string, truncate at the last comma (last complete element)
  let working = jsonStr;
  if (inString && lastCompleteCommaPos > 0) {
    working = jsonStr.substring(0, lastCompleteCommaPos);
    // Recompute stack on the truncated string
    const stack2: string[] = [];
    let inStr2 = false;
    let esc2 = false;
    for (let i = 0; i < working.length; i++) {
      const ch = working[i];
      if (esc2) { esc2 = false; continue; }
      if (ch === "\\" && inStr2) { esc2 = true; continue; }
      if (ch === '"') { inStr2 = !inStr2; continue; }
      if (inStr2) continue;
      if (ch === "{" || ch === "[") stack2.push(ch);
      else if (ch === "}" || ch === "]") stack2.pop();
    }
    // Close remaining open brackets
    while (stack2.length > 0) {
      const opener = stack2.pop();
      working += opener === "{" ? "}" : "]";
    }
    return working;
  }

  // If brackets are still open but we're not in a string, just close them
  if (stack.length > 0) {
    while (stack.length > 0) {
      const opener = stack.pop();
      working += opener === "{" ? "}" : "]";
    }
    return working;
  }

  return null;
}

/**
 * Safe variant - returns null on parse failure instead of throwing.
 */
export function tryParseAiJson<T = any>(rawContent: string): T | null {
  try {
    return parseAiJson<T>(rawContent);
  } catch {
    return null;
  }
}
