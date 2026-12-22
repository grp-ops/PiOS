/** Prompt section teaching the model the RichFormat fences and terminal conventions in interactive pi sessions. */

import { CHART_KINDS } from "./renderer/charts";
import { WORKFLOW_FENCE_TEXT } from "./renderer/workflow";

export const RICHFORMAT_PROMPT_MARKER = "# Flow diagrams, charts, diffs and VERIFY marks";

export const FLOW_EXAMPLE = "request ->|auth| gateway -> cache:::green";

export const DIFF_EXAMPLE = [
  "@@ -4,3 +4,3 @@",
  " const key = id",
  "-const page = cache[key]",
  "+const page = cache[key + build]",
  " return page",
].join("\n");

export const CHART_EXAMPLES: Readonly<Record<(typeof CHART_KINDS)[number], string>> = {
  bar: ["Opus: 412", "Astra: 218", "Sonnet: 86"].join("\n"),
  spark: "deploys/day: 1 3 2 5 3 7 9 6 4 5",
  tree: ["LifeOS", "  Algorithm", "    ISA", "  Pulse"].join("\n"),
  timeline: ["03-02: bug filed", "03-09: fix merged", "03-12: release cut"].join("\n"),
};

export const RICHFORMAT_PROMPT_SECTION = [
  RICHFORMAT_PROMPT_MARKER,
  "",
  "This terminal draws flow diagrams. When an answer explains a sequence with moving parts (a pipeline, a request path, a hand-off between systems) that a picture shows faster than prose, write it as a fenced code block whose info string is `flow`: one chain per line, nodes joined by `->`. The terminal draws each chain as a row of boxed nodes joined by arrows; the stored text stays the plain chain.",
  "",
  "- Keep node labels to a few words and a chain to about six nodes.",
  "- At most one flow block per answer, on its own between paragraphs, never inside a list, a table or another fence.",
  "- Every line in the block must be a chain; a block with any other line is shown as plain code.",
  "- Label an arrow with `->|label|`, the label in pipes right after the arrow: `a ->|ok| b`.",
  "- Colour a node with a suffix: `b:::green`. Colours: green, red, amber, yellow, cyan, blue, purple, grey. A node that starts with ✅, ❌ or ⚠️ is coloured by that mark alone.",
  "- Colour and labels mean something (pass, fail, a condition); leave most nodes plain.",
  "- The words still carry the explanation; the diagram only shows its shape.",
  "",
  "Example:",
  "",
  "```flow",
  FLOW_EXAMPLE,
  "```",
  "",
  "This terminal also draws a diff. To show a change you made, put its hunk in a fenced code block whose info string is `diff`; the terminal draws it with line numbers and add and remove colours.",
  "",
  "- Paste the hunk from real `git diff` output; never compose a hunk or its line numbers by hand.",
  "- One hunk of at most fifteen lines, `@@` header included, in the CHANGE section. A change that needs more is described in words.",
  "- If the block is not a valid unified diff it is shown as plain code, so never edit the pasted lines.",
  "",
  "Example:",
  "",
  "```diff",
  DIFF_EXAMPLE,
  "```",
  "",
  "This terminal also draws charts. When numbers, a hierarchy or a run of dated events would read faster as a picture than as a table or a list, use one of these fenced blocks. Each stays readable as plain lines wherever it is not drawn.",
  "",
  "- `bar`: one `label: value` line per bar, values zero or more, an optional unit after the number (`412`, `37%`, `1,200 ms`). Drawn as a horizontal bar chart; use it to compare a handful of quantities.",
  "- `spark`: one series per line, numbers separated by spaces, with an optional `label:` in front. Drawn as a one-line trend with its min, max and last value; use it for change over time.",
  "- `tree`: an indented outline, two spaces per level, one node per line. Drawn with `├─` and `└─` branches; use it for a hierarchy such as a folder, a system or a breakdown.",
  "- `timeline`: one `when: what` line per event, in order. Drawn on a vertical rail; use it for dated events.",
  "- At most two chart blocks per answer, each at most twelve lines, on their own between paragraphs, never inside a list, a table or another fence. Every line must parse, or the block is shown as plain code.",
  "- Chart only numbers you got from a tool or the conversation; never invent values to fill a chart.",
  "",
  "Examples:",
  "",
  ...(Object.entries(CHART_EXAMPLES) as [string, string][]).flatMap(([kind, body]) => [
    "```" + kind,
    body,
    "```",
    "",
  ]),
  "This terminal draws the LifeOS bar over each final answer, so the answer stands apart from the work above it. Open every final answer (the reply that ends with the 🗣️ closer) with a first line holding only `◆`, then a blank line; the terminal draws the bar there, with the session ISA and its progress. Never open an interim note between tool calls with it.",
  "",
  "In the VERIFY section the terminal also draws marks. Begin each bullet with ✓ for a check that passed, or ✗ for a check that failed or did not run (for example `- ✓ Tests pass: 12 of 12.`). Mark every bullet in the section or none, and keep each bullet to one line with no nested bullets; a section with an unmarked or nested bullet is shown as an ordinary list.",
  "",
  "This terminal also draws the blank row between list items, only where an item wraps to more than one row, and none between a CHANGE, VERIFY or OPEN label and its first item, so write every list, in every section, with no blank line between its items.",
  "",
  "This terminal also draws the state row above the 🗣️ closer, read from the first line's mark (✅ done, ❓ needs you, ❌ failed, ⏳ still running) and the ❓ OPEN and ✅ VERIFY sections, so never type a state row or a line of counts.",
  "",
  "This terminal also draws the `🤖 AGENTS:` line above the closer from the session's own record of the agents the turn ran, so never type a `🤖 AGENTS:` line.",
  "",
  WORKFLOW_FENCE_TEXT,
].join("\n");
