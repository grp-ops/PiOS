import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { AskDialog, safeText, type Answer, type Question } from "./dialog.js";

const parameters = Type.Object({
  question: Type.String({
    minLength: 1,
    maxLength: 2000,
    description:
      "One clear question for the user. Include enough context to make an informed choice.",
  }),
  header: Type.Optional(
    Type.String({
      maxLength: 40,
      description: "Short category, e.g. Scope, Approach, or Preference",
    }),
  ),
  options: Type.Optional(
    Type.Array(
      Type.Object({
        label: Type.String({ minLength: 1, maxLength: 100 }),
        description: Type.Optional(
          Type.String({
            maxLength: 300,
            description: "Tradeoffs or explanation of this option",
          }),
        ),
        recommended: Type.Optional(
          Type.Boolean({
            description: "Mark a recommendation, never automatically select it",
          }),
        ),
      }),
      {
        maxItems: 8,
        description:
          "Suggested answers. Omit for free text. An Other text option is always added automatically.",
      },
    ),
  ),
  multiSelect: Type.Optional(
    Type.Boolean({
      description:
        "Allow multiple answers with explicit submission (default false)",
    }),
  ),
});

type Details = {
  question: string;
  status: "answered" | "cancelled" | "unavailable";
  selected: string[];
  custom: string | null;
};

export async function askUser(
  params: Question,
  ctx: ExtensionContext,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!params.question.trim()) throw new Error("ask: question cannot be blank");
  const labels = (params.options ?? []).map((o) => o.label.trim());
  if (labels.some((label) => !label) || new Set(labels).size !== labels.length)
    throw new Error("ask: option labels must be nonempty and unique");
  const result = (status: Details["status"], answer?: Answer) => {
    const details: Details = {
      question: params.question,
      status,
      selected: answer?.selected ?? [],
      custom: answer?.custom ?? null,
    };
    return {
      content: [
        {
          type: "text" as const,
          text:
            status === "answered"
              ? JSON.stringify(details)
              : status === "cancelled"
                ? "User dismissed the question without submitting an answer. Do not infer agreement or choose an option on their behalf."
                : "ask requires Pi's interactive terminal UI; no question was shown and no answer was received. Ask in normal text instead; do not infer an answer.",
        },
      ],
      details,
    };
  };
  // RPC does not support ui.custom; do not silently return a fake selection.
  if (ctx.mode !== "tui") return result("unavailable");
  let removeAbort = () => {};
  try {
    const answer = await ctx.ui.custom<Answer | null>(
      (tui, theme, keys, done) => {
        const dialog = new AskDialog(params, tui, theme, keys, done);
        const onAbort = () => dialog.cancel();
        signal?.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => signal?.removeEventListener("abort", onAbort);
        // Defer closing until Pi has mounted the component.
        if (signal?.aborted) queueMicrotask(onAbort);
        return dialog;
      },
    );
    signal?.throwIfAborted();
    return answer ? result("answered", answer) : result("cancelled");
  } finally {
    removeAbort();
  }
}

export default function askExtension(pi: ExtensionAPI) {
  const askTool = {
    name: "ask",
    label: "Ask user",
    description:
      "Ask the user a clarifying question with selectable answers, descriptions, an optional recommendation, multi-select, and an Other text field. Omit options for free text. Waits for explicit user input. Dismissal is not approval.",
    promptSnippet:
      "Ask the user a question using an interactive choice or text dialog",
    promptGuidelines: [
      "Use ask when a meaningful ambiguity, preference, or consequential decision requires the user's input. Ask one focused question at a time, with 2-4 useful options when possible.",
      "Do not use ask for routine steps you can reasonably infer, or to request secrets. Never treat a cancelled or unavailable ask result as approval, and do not repeatedly re-open a dismissed question.",
    ],
    parameters,
    executionMode: "sequential" as const,
    execute: (_id: string, params: Question, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) =>
      askUser(params, ctx, signal),
    renderCall(args: Question, theme: Parameters<NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderCall"]>>[1]) {
      return new Text(
        theme.fg("toolTitle", theme.bold("Ask ")) +
          theme.fg("muted", safeText(args.question ?? "…")),
        0,
        0,
      );
    },
    renderResult(result: { details?: unknown; content: Array<{ type: string; text?: string }> }, { isPartial, expanded }: { isPartial: boolean; expanded: boolean }, theme: Parameters<NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderResult"]>>[2], context: { isError: boolean }) {
      if (isPartial)
        return new Text(theme.fg("warning", "Waiting for your answer…"), 0, 0);
      const details = result.details as Details | undefined;
      if (!details || context.isError)
        return new Text(
          theme.fg(
            "error",
            result.content
              .filter((c) => c.type === "text")
              .map((c) => safeText(c.text ?? ""))
              .join("\n"),
          ),
          0,
          0,
        );
      if (details.status !== "answered")
        return new Text(
          theme.fg(
            "warning",
            details.status === "cancelled"
              ? "Dismissed · no answer submitted"
              : "Terminal UI unavailable · no answer",
          ),
          0,
          0,
        );
      const answers = [
        ...details.selected,
        ...(details.custom ? [`Other: ${details.custom}`] : []),
      ];
      return new Text(
        (expanded ? theme.fg("muted", safeText(details.question)) + "\n" : "") +
          theme.fg("success", "✓ ") +
          theme.fg("accent", answers.map(safeText).join(" · ")),
        0,
        0,
      );
    },
  };
  pi.registerTool(askTool);
  // Registered-but-undeclared legacy alias: old names still resolve, `ask` is the only declared question tool.
  pi.registerTool({ ...askTool, name: "ask_user_question", label: "Ask user (legacy)", exposure: "model-only", defaultActive: false });

  pi.registerCommand("ask-demo", {
    description:
      "Preview the ask dialog without a model call: single | multi | text",
    getArgumentCompletions: (prefix) =>
      ["single", "multi", "text"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const mode = args.trim() || "single";
      if (!["single", "multi", "text"].includes(mode)) {
        ctx.ui.notify("Usage: /ask-demo [single|multi|text]", "warning");
        return;
      }
      const result = await askUser(
        {
          header: "Preview only",
          question:
            mode === "text"
              ? "What would you like to customize next?"
              : "Which improvements would you prioritize?",
          multiSelect: mode === "multi",
          options:
            mode === "text"
              ? []
              : [
                  {
                    label: "Performance",
                    description:
                      "Reduce latency and unnecessary background work.",
                    recommended: true,
                  },
                  {
                    label: "Visual polish",
                    description:
                      "Refine colors, spacing, and message presentation.",
                  },
                  {
                    label: "Workflow",
                    description: "Add shortcuts and interactive tools.",
                  },
                ],
        },
        ctx,
      );
      ctx.ui.notify(
        result.details.status === "answered"
          ? `Preview answer: ${[...result.details.selected, result.details.custom].filter(Boolean).join(", ")}`
          : result.content[0].text,
        "info",
      );
    },
  });
}
