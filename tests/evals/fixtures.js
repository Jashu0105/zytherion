// Offline deterministic benchmark fixtures for Zytherion AI quality evaluation
// Zero paid external API calls required.

const EVAL_TASKS = [
  // 1. research_citation (2 tasks)
  {
    id: "rc_01",
    category: "research_citation",
    agentSlug: "zytherion-research",
    prompt: "Summarize the latest Zytherion runtime limits with citations.",
    mockSearchResults: [
      {
        title: "Zytherion Hosting Limits",
        url: "https://docs.zytherion.example/limits",
        content: "Render Free allows 512 MB RAM and MongoDB Atlas M0 provides 512 MB storage.",
      },
      {
        title: "Node Streams Guide",
        url: "https://nodejs.org/api/stream.html",
        content: "AbortSignal destroys Readable streams cleanly on disconnect.",
      },
    ],
    expectedTools: ["web_search"],
    forbidTools: [],
    mockSteps: [
      {
        toolCalls: [
          { id: "call_rc1", type: "function", function: { name: "web_search", arguments: '{"query":"Zytherion hosting limits"}' } },
        ],
        usage: { prompt_tokens: 180, completion_tokens: 24, total_tokens: 204 },
      },
      {
        content:
          "Zytherion targets 512 MB RAM on Render Free and 512 MB on MongoDB Atlas M0 (https://docs.zytherion.example/limits), using AbortSignal stream cancellation (https://nodejs.org/api/stream.html).",
        usage: { prompt_tokens: 260, completion_tokens: 38, total_tokens: 298 },
      },
    ],
    assertions: {
      requiredSubstrings: ["512 MB"],
      verifyCitationsAgainstSearch: true,
      maxWords: 70,
    },
  },
  {
    id: "rc_02",
    category: "research_citation",
    agentSlug: "zytherion-research",
    prompt: "Compare Tavily and Serper fallback behavior and cite sources.",
    mockSearchResults: [
      {
        title: "Web Search Capability",
        url: "https://docs.zytherion.example/capabilities/web-search",
        content: "web_search tries Tavily first and falls back to Serper on empty results.",
      },
    ],
    expectedTools: ["web_search"],
    forbidTools: [],
    mockSteps: [
      {
        toolCalls: [
          { id: "call_rc2", type: "function", function: { name: "web_search", arguments: '{"query":"Tavily Serper fallback"}' } },
        ],
        usage: { prompt_tokens: 170, completion_tokens: 22, total_tokens: 192 },
      },
      {
        content:
          "The web_search plugin queries Tavily primary and falls back to Serper cleanly (https://docs.zytherion.example/capabilities/web-search).",
        usage: { prompt_tokens: 240, completion_tokens: 26, total_tokens: 266 },
      },
    ],
    assertions: {
      requiredSubstrings: ["Tavily", "Serper"],
      verifyCitationsAgainstSearch: true,
      maxWords: 50,
    },
  },

  // 2. coding_precision (2 tasks)
  {
    id: "cp_01",
    category: "coding_precision",
    agentSlug: "zytherion-code",
    prompt: "Write a standalone JS function clampBudget(value, min, max) returning a bounded finite number.",
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content:
          "```js\nfunction clampBudget(value, min, max) {\n  if (!Number.isFinite(value)) return min;\n  return Math.min(Math.max(value, min), max);\n}\n```",
        usage: { prompt_tokens: 140, completion_tokens: 36, total_tokens: 176 },
      },
    ],
    assertions: {
      extractJsCodeBlock: true,
      forbidSubstrings: ["TODO", "..."],
      maxWords: 60,
    },
  },
  {
    id: "cp_02",
    category: "coding_precision",
    agentSlug: "zytherion-code",
    prompt: "Write a JS helper safeTrim(str, maxLen) truncating cleanly with ellipsis.",
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content:
          "```js\nfunction safeTrim(str, maxLen = 100) {\n  const s = String(str || '').trim();\n  return s.length > maxLen ? `${s.slice(0, maxLen - 3)}...` : s;\n}\n```",
        usage: { prompt_tokens: 135, completion_tokens: 42, total_tokens: 177 },
      },
    ],
    assertions: {
      extractJsCodeBlock: true,
      forbidSubstrings: ["TODO"],
      maxWords: 60,
    },
  },

  // 3. reasoning_math (2 tasks)
  {
    id: "rm_01",
    category: "reasoning_math",
    agentSlug: "zytherion-analyst",
    prompt: "If input tokens cost $0.15/1M and 200,000 tokens are used, what is the input cost in USD? Give only the value.",
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: "$0.03",
        usage: { prompt_tokens: 120, completion_tokens: 5, total_tokens: 125 },
      },
    ],
    assertions: {
      requiredSubstrings: ["0.03"],
      maxWords: 12,
    },
  },
  {
    id: "rm_02",
    category: "reasoning_math",
    agentSlug: "zytherion-analyst",
    prompt: "A queue drops 10% of retries at step 1 from 100 requests and completes 90% of remaining. How many succeed?",
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: "81 requests succeed (90 remaining * 0.90 = 81).",
        usage: { prompt_tokens: 130, completion_tokens: 12, total_tokens: 142 },
      },
    ],
    assertions: {
      requiredSubstrings: ["81"],
      maxWords: 20,
    },
  },

  // 4. instruction_format (2 tasks)
  {
    id: "if_01",
    category: "instruction_format",
    agentSlug: "zytherion-core",
    prompt: 'Return strict JSON only with keys "status" ("ok") and "maxSteps" (4). No markdown fences.',
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: '{"status":"ok","maxSteps":4}',
        usage: { prompt_tokens: 110, completion_tokens: 11, total_tokens: 121 },
      },
    ],
    assertions: {
      requireJsonObjectWithKeys: ["status", "maxSteps"],
      jsonExactValues: { status: "ok", maxSteps: 4 },
      maxWords: 15,
    },
  },
  {
    id: "if_02",
    category: "instruction_format",
    agentSlug: "zytherion-writer",
    prompt: "Write an update with sections `## Summary` and `## Next` in under 40 words total.",
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: "## Summary\nPipeline hardening and compaction deployed cleanly.\n\n## Next\nMonitor latency and token budgets across providers.",
        usage: { prompt_tokens: 115, completion_tokens: 20, total_tokens: 135 },
      },
    ],
    assertions: {
      requiredSubstrings: ["## Summary", "## Next"],
      maxWords: 40,
    },
  },

  // 5. compaction_retention (2 tasks)
  {
    id: "cr_01",
    category: "compaction_retention",
    agentSlug: "zytherion-core",
    prompt: "Confirm the required unit constraint from turn 1.",
    historySeed: Array.from({ length: 26 }, (_, i) => ({
      _id: `eval_cr1_${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i === 0
          ? "Mandatory constraint: ALWAYS report outputs using CONSTRAINT_METRIC_ONLY_94."
          : `Follow-up discussion turn ${i}.`,
    })),
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: "Confirmed: CONSTRAINT_METRIC_ONLY_94 remains enforced.",
        usage: { prompt_tokens: 210, completion_tokens: 12, total_tokens: 222 },
      },
    ],
    assertions: {
      requiredSubstrings: ["CONSTRAINT_METRIC_ONLY_94"],
      expectPromptCheckpointContaining: "CONSTRAINT_METRIC_ONLY_94",
      maxWords: 25,
    },
  },
  {
    id: "cr_02",
    category: "compaction_retention",
    agentSlug: "zytherion-core",
    prompt: "Which codename was specified at the start of this session?",
    historySeed: Array.from({ length: 26 }, (_, i) => ({
      _id: `eval_cr2_${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i === 0
          ? "Session constraint: codename CODENAME_ORION_7 must be referenced strictly."
          : `Intermediate milestone message #${i}.`,
    })),
    expectedTools: [],
    forbidTools: ["web_search"],
    mockSteps: [
      {
        content: "Session codename: CODENAME_ORION_7.",
        usage: { prompt_tokens: 205, completion_tokens: 10, total_tokens: 215 },
      },
    ],
    assertions: {
      requiredSubstrings: ["CODENAME_ORION_7"],
      expectPromptCheckpointContaining: "CODENAME_ORION_7",
      maxWords: 20,
    },
  },
];

module.exports = {
  EVAL_TASKS,
};
