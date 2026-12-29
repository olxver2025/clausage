/** Columnar form of usage events for the file index: numbers in one typed array, strings interned. */
import type { UsageEvent } from './types.js';

export interface EventColumns {
  n: number;
  nums: Float64Array;
  codes: Uint32Array;
  ids: string[];
  strings: string[];
}

const NUMS = 11;
const CODES = 7;
const NONE = 0xffffffff;

export function encodeEvents(events: readonly UsageEvent[]): EventColumns {
  const n = events.length;
  const nums = new Float64Array(n * NUMS);
  const codes = new Uint32Array(n * CODES);
  const ids = new Array<string>(n);
  const strings: string[] = [];
  const seen = new Map<string, number>();
  const code = (s: string | undefined): number => {
    if (s === undefined) return NONE;
    let c = seen.get(s);
    if (c === undefined) {
      seen.set(s, (c = strings.length));
      strings.push(s);
    }
    return c;
  };
  events.forEach((e, i) => {
    ids[i] = e.id;
    const a = i * NUMS;
    nums[a] = e.timestamp;
    nums[a + 1] = e.inputTokens;
    nums[a + 2] = e.outputTokens;
    nums[a + 3] = e.cacheReadTokens;
    nums[a + 4] = e.cacheWriteTokens;
    nums[a + 5] = e.cacheWrite1hTokens;
    nums[a + 6] = e.reasoningTokens;
    nums[a + 7] = e.recordedCostUSD ?? NaN;
    nums[a + 8] = e.webSearchRequests ?? NaN;
    nums[a + 9] = e.durationMs ?? NaN;
    nums[a + 10] = e.isSubagent ? 1 : 0;
    const b = i * CODES;
    codes[b] = code(e.tool);
    codes[b + 1] = code(e.sessionId);
    codes[b + 2] = code(e.rootSessionId);
    codes[b + 3] = code(e.project);
    codes[b + 4] = code(e.model);
    codes[b + 5] = code(e.provider);
    codes[b + 6] = code(e.speed);
  });
  return { n, nums, codes, ids, strings };
}

export function decodeEvents(c: EventColumns): UsageEvent[] {
  const { n, nums, codes, ids, strings } = c;
  const out = new Array<UsageEvent>(n);
  for (let i = 0; i < n; i++) {
    const a = i * NUMS;
    const b = i * CODES;
    const e: UsageEvent = {
      tool: strings[codes[b]!] as UsageEvent['tool'],
      id: ids[i]!,
      timestamp: nums[a]!,
      sessionId: strings[codes[b + 1]!]!,
      rootSessionId: strings[codes[b + 2]!]!,
      isSubagent: nums[a + 10] === 1,
      project: strings[codes[b + 3]!]!,
      model: strings[codes[b + 4]!]!,
      inputTokens: nums[a + 1]!,
      outputTokens: nums[a + 2]!,
      cacheReadTokens: nums[a + 3]!,
      cacheWriteTokens: nums[a + 4]!,
      cacheWrite1hTokens: nums[a + 5]!,
      reasoningTokens: nums[a + 6]!,
      costUSD: 0,
    };
    if (codes[b + 5] !== NONE) e.provider = strings[codes[b + 5]!]!;
    if (codes[b + 6] !== NONE) e.speed = strings[codes[b + 6]!]!;
    if (!Number.isNaN(nums[a + 7]!)) e.recordedCostUSD = nums[a + 7]!;
    if (!Number.isNaN(nums[a + 8]!)) e.webSearchRequests = nums[a + 8]!;
    if (!Number.isNaN(nums[a + 9]!)) e.durationMs = nums[a + 9]!;
    out[i] = e;
  }
  return out;
}
