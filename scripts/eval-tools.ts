// SPDX-License-Identifier: AGPL-3.0-or-later
// The tool selection eval (design §9.1, §16): sends Dealscope's MCP tools and instructions to
// Claude with realistic requests and checks the first tool it picks. On demand only; it calls the
// Claude API (credentials from ANTHROPIC_API_KEY or an `ant auth login` profile).
//
//   bun run eval:tools [--runs N] [--only "substring"]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { buildTools, INSTRUCTIONS } from "../src/mcp/adapter.ts";
import { OPS } from "../src/ops/registry.ts";

interface Case {
  request: string;
  expect: string[];
  avoid?: string[];
}

const MODEL = "claude-opus-5-5";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const runs = Number(flag("--runs") ?? 1);
const only = flag("--only");

const cases = (
  Bun.YAML.parse(
    readFileSync(join(import.meta.dir, "../tests/evals/tool-selection.yaml"), "utf8"),
  ) as Case[]
).filter((c) => !only || c.request.toLowerCase().includes(only.toLowerCase()));

// The owner's view: every tool, admin included, as Claude Code would list them.
const tools: Anthropic.Beta.BetaTool[] = buildTools(OPS).map((t) => ({
  name: t.tool.name,
  description: t.tool.description ?? "",
  input_schema: t.tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
}));

// A conversation where Claude has already read the context, as the instructions ask.
const CONTEXT = {
  user: { username: "owner", displayName: "Owner", role: "owner" },
  preferences: {
    body: "Garmin watches, used is fine. Nothing over $650.",
    updatedAt: "2026-12-18T10:00:00Z",
  },
  wants: [],
  marked: [],
  searches: [
    {
      id: 3,
      kind: "saved",
      name: "garmin fenix",
      query: "garmin fenix",
      latestRun: { id: 40, seq: 6, status: "ok", finishedAt: "2026-12-19T08:00:00Z" },
      counts: { total: 48, new: 5, missing: 2, gone: 1 },
    },
  ],
  sources: [
    { name: "facebook", status: "ok", ownerEnabled: true },
    { name: "craigslist", status: "ok", ownerEnabled: true },
    { name: "ebay", status: "ok", ownerEnabled: true },
  ],
  suggestions: [],
  changesCursor: 812,
};

function history(request: string): Anthropic.Beta.BetaMessageParam[] {
  return [
    { role: "user", content: "Hi! Quick shopping question coming up." },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_ctx", name: "get_context", input: {} }],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_ctx", content: JSON.stringify(CONTEXT) },
      ],
    },
    { role: "assistant", content: "Got your context. What would you like to know?" },
    { role: "user", content: request },
  ];
}

/** The first call, as "tool" or "tool:action"; "none" when Claude answered without a tool. */
function firstCall(content: Anthropic.Beta.BetaContentBlock[]): string {
  const use = content.find((b) => b.type === "tool_use");
  if (use?.type !== "tool_use") return "none";
  const action = (use.input as { action?: unknown }).action;
  return typeof action === "string" ? `${use.name}:${action}` : use.name;
}

const client = new Anthropic();
let passed = 0;
let total = 0;
for (const c of cases) {
  for (let r = 0; r < runs; r++) {
    total++;
    let got: string;
    try {
      const res = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4096,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        // Tools and instructions are the same for every case: cache them.
        cache_control: { type: "ephemeral" },
        output_config: { effort: "medium" },
        system: INSTRUCTIONS,
        tools,
        messages: history(c.request),
      });
      got = res.stop_reason === "refusal" ? "refusal" : firstCall(res.content);
    } catch (err) {
      if (err instanceof Anthropic.APIError) {
        console.error(`API error ${err.status}: ${err.message}`);
        process.exit(2);
      }
      throw err;
    }
    const ok = c.expect.includes(got) && !(c.avoid ?? []).includes(got);
    if (ok) passed++;
    console.log(`${ok ? "pass" : "FAIL"}  ${got.padEnd(26)} ${c.request}`);
    if (!ok) console.log(`      expected one of: ${c.expect.join(", ")}`);
  }
}
console.log(`\n${passed}/${total} chose the expected tool (${MODEL}).`);
process.exit(passed === total ? 0 : 1);
