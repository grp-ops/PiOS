#!/usr/bin/env bun
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PREFIX = "[ProcessGuard]";
const pidAdvice =
  'Capture $! at launch. kill -0 "$PID" checks presence and signal permission, not identity; ps -p "$PID" only inspects the current PID occupant. Saved PIDs can be reused. For signalling, use a supervisor or a Linux pidfd acquired while the process identity is known. pgrep -x NAME is for name discovery, not identity.';
const fullMatch = `${PREFIX} Full-command-line matching can match the tool shell. ${pidAdvice}`;
const pipeMatch = `${PREFIX} Process-list grep pipelines can match the tool shell or filter. ${pidAdvice}`;
const depthLimit = `${PREFIX} Shell nesting exceeds the inspection limit. Use a simpler command.`;
const procNames = new Set(["pgrep", "pkill", "pidwait"]);
const filters = new Set(["grep", "egrep", "fgrep", "rg"]);
const shells = new Set(["bash", "sh", "dash", "zsh", "ksh"]);
const prefixes = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "coproc",
]);
const sigName =
  /^-(?:SIG)?(?:HUP|INT|QUIT|ILL|TRAP|ABRT|BUS|FPE|KILL|USR[12]|SEGV|PIPE|ALRM|TERM|CHLD|CONT|STOP|TSTP|TTIN|TTOU|URG|XCPU|XFSZ|VTALRM|PROF|WINCH|IO|PWR|SYS)$/;
const shortWithValue = "dgGOpPstuUFrq";
const longWithValue = [
  "delimiter",
  "pgroup",
  "group",
  "older",
  "pid",
  "parent",
  "session",
  "signal",
  "terminal",
  "euid",
  "uid",
  "pidfile",
  "runstates",
  "queue",
  "cgroup",
  "ns",
  "nslist",
  "env",
];
const longFlags =
  "list-name list-full quiet inverse lightweight count ignore-case newest oldest exact logpidfile ignore-ancestors shell-quote help version require-handler echo mrelease".split(
    " ",
  );
const redirect = /^(?:<<<|<<-?|&>>?|>>|<>|<&|>&|>\||[<>])/;
const assignment = /^[A-Za-z_][\w]*(?:\+)?=/;
const basename = (value: string) => value.slice(value.lastIndexOf("/") + 1);

type Word = {
  value: string;
  literal: boolean;
  bare: boolean;
  staticPrefix: string;
};
type HereDoc = {
  delimiter: string;
  expand: boolean;
  tabs: boolean;
  script?: boolean;
};
type Match = { reason?: string };

function hasFullMatch(name: string, args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const { literal, staticPrefix: value } = args[i]!;
    if (literal && value === "--") break;
    if (value.startsWith("--")) {
      const [option, attached] = value.slice(2).split("=", 2);
      if (
        literal &&
        attached === undefined &&
        /^(?:f|fu|ful|full)$/.test(option!)
      )
        return true;
      if (literal && attached === undefined && option) {
        const candidates = [...longWithValue, ...longFlags].filter((name) =>
          name.startsWith(option),
        );
        if (
          longWithValue.includes(option) ||
          (candidates.length === 1 && longWithValue.includes(candidates[0]!))
        )
          i++;
      }
    } else if (/^-[A-Za-z]/.test(value)) {
      // pkill accepts a signal name as the first argument.
      if (name === "pkill" && i === 0 && literal && sigName.test(value))
        continue;
      for (let j = 1; j < value.length; j++) {
        const flag = value[j]!;
        if (flag === "f") return true;
        if (shortWithValue.includes(flag)) {
          if (literal && j === value.length - 1) i++;
          break;
        }
      }
    }
  }
  return false;
}

function commandStart(words: Word[]): number {
  let i = 0;
  while (i < words.length) {
    const { literal, value, bare } = words[i]!;
    if ((bare && prefixes.has(value)) || assignment.test(value)) {
      i++;
      continue;
    }
    const name = literal ? basename(value) : "";
    if (!/^(?:command|exec|env|nohup|time|sudo|timeout)$/.test(name)) break;
    i++;
    while (
      words[i]?.literal &&
      words[i]!.value.startsWith("-") &&
      words[i]!.value !== "-"
    ) {
      const option = words[i++]!.value;
      if (option === "--") break;
      if (name === "command" && /^-.*[vV]/.test(option)) return words.length;
      if (
        (name === "exec" && option === "-a") ||
        (name === "env" && /^(?:-u|-C|--unset|--chdir)$/.test(option)) ||
        (name === "time" && /^(?:-f|-o|--format|--output)$/.test(option)) ||
        (name === "sudo" &&
          /^(?:-[ughpCRT]|--(?:user|group|host|prompt|chroot|chdir))$/.test(
            option,
          )) ||
        (name === "timeout" && /^(?:-[ks]|--signal|--kill-after)$/.test(option))
      )
        i++;
    }
    if (name === "timeout") i++;
  }
  return i;
}

function shellScript(args: Word[]): Word | "stdin" | undefined {
  let stdin = false;
  for (let i = 0; i < args.length; i++) {
    const { value, literal } = args[i]!;
    if (!literal || !value.startsWith("-")) return stdin ? "stdin" : undefined;
    if (value === "--" || value === "-")
      return stdin || i === args.length - 1 ? "stdin" : undefined;
    if (/^-[^-]*c/.test(value)) return args[i + 1];
    if (/^-[^-]*s/.test(value)) stdin = true;
    if (/^(?:-[oO]|--rcfile|--init-file)$/.test(value)) i++;
  }
  return "stdin";
}

// Inspect literal shell syntax only. Never expand variables or execute the input.
class Scanner {
  private at = 0;

  constructor(
    private text: string,
    private match: Match,
    private depth = 0,
  ) {}

  private get c(): string {
    return this.text[this.at] ?? "";
  }
  private starts(s: string): boolean {
    return this.text.startsWith(s, this.at);
  }
  private get done(): boolean {
    return this.at >= this.text.length || !!this.match.reason;
  }

  private expansion(depth: number): boolean {
    if (this.starts("$((")) {
      this.at += 3;
      this.data(depth + 1, "(", ")", 2);
    } else if (this.starts("$(")) {
      this.at += 2;
      this.scan(depth + 1, ")");
    } else if (this.starts("${")) {
      this.at += 2;
      this.data(depth + 1, "{", "}");
    } else if (this.c === "`") {
      let script = "";
      this.at++;
      while (!this.done && this.c !== "`") {
        if (this.starts("\\`") || this.starts("\\$") || this.starts("\\\\"))
          this.at++;
        script += this.text[this.at++];
      }
      if (this.c === "`") this.at++;
      new Scanner(script, this.match, depth + 1).run();
    } else return false;
    return true;
  }

  private data(depth: number, open: string, close: string, level = 1): void {
    if (depth > 32) {
      this.match.reason = depthLimit;
      return;
    }
    while (!this.done && level) {
      if (this.c === "\\") this.at += 2;
      else if (!this.expansion(depth)) {
        if (this.c === open) level++;
        if (this.c === close) level--;
        this.at++;
      }
    }
  }

  private word(depth: number, delimiter = false): Word {
    let value = "",
      staticEnd: number | undefined,
      bare = true,
      quote = "";
    const dynamic = () => {
      staticEnd ??= value.length;
    };
    while (!this.done) {
      const c = this.c;
      if (c === quote) {
        quote = "";
        this.at++;
        continue;
      }
      if (!quote && (c === "'" || c === '"' || this.starts("$'"))) {
        bare = false;
        quote = this.starts("$'") ? "$'" : c;
        this.at += quote.length;
        continue;
      }
      if (quote === "$'" && c === "'") {
        quote = "";
        this.at++;
        continue;
      }
      if (c === "\\" && quote !== "'") {
        const next = this.text[this.at + 1] ?? "";
        if (quote === '"' && !/[\\$`"\n]/.test(next)) {
          value += c;
          this.at++;
          continue;
        }
        this.at += next ? 2 : 1;
        if (next === "\n" && quote !== "$'") continue;
        bare = false;
        if (quote === "$'") {
          const kind =
            next === "x" ? 2 : next === "u" ? 4 : next === "U" ? 8 : 0;
          const digits = kind
            ? this.text.slice(this.at, this.at + kind).match(/^[\da-f]+/i)?.[0]
            : (next + this.text.slice(this.at, this.at + 2)).match(
                /^[0-7]+/,
              )?.[0];
          if (digits) {
            this.at += digits.length - (kind ? 0 : 1);
            const code = parseInt(digits, kind ? 16 : 8);
            value += code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
          } else
            value +=
              (
                {
                  a: "\x07",
                  b: "\b",
                  e: "\x1b",
                  E: "\x1b",
                  f: "\f",
                  n: "\n",
                  r: "\r",
                  t: "\t",
                  v: "\v",
                  "\\": "\\",
                  "'": "'",
                  '"': '"',
                  "?": "?",
                } as Record<string, string>
              )[next] ?? `\\${next}`;
        } else value += next;
        continue;
      }
      if (!delimiter && (quote === '"' || !quote)) {
        if (!quote && (this.starts("<(") || this.starts(">("))) {
          this.at += 2;
          this.scan(depth + 1, ")");
          dynamic();
          continue;
        }
        if (this.expansion(depth)) {
          dynamic();
          continue;
        }
        if (c === "$" && /[\w?@#*!$-]/.test(this.text[this.at + 1] ?? ""))
          dynamic();
      }
      if (!quote && /[ \t\n;|&()<>]/.test(c)) break;
      value += c;
      this.at++;
    }
    return {
      value,
      literal: staticEnd === undefined,
      bare,
      staticPrefix: value.slice(0, staticEnd),
    };
  }

  private hereDocs(docs: HereDoc[], depth: number): void {
    for (const { delimiter, expand, tabs, script } of docs) {
      const start = this.at;
      let end = start;
      while (!this.done) {
        const nl = this.text.indexOf("\n", this.at);
        const line = this.text.slice(this.at, nl === -1 ? undefined : nl);
        end = this.at;
        this.at = nl === -1 ? this.text.length : nl + 1;
        if ((tabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        if (nl === -1) end = this.at;
      }
      const content = this.text.slice(start, end);
      if (expand) {
        const body = new Scanner(content, this.match, depth + 1);
        while (!body.done) {
          if (body.c === "\\") body.at += 2;
          else if (!body.expansion(depth + 1)) body.at++;
        }
      }
      if (script && !this.match.reason) {
        const code = expand
          ? content.replace(/\\([\\$`\n])/g, (_, char) =>
              char === "\n" ? "" : char,
            )
          : content;
        new Scanner(code, this.match, depth + 1).run();
      }
    }
    docs.length = 0;
  }

  private scan(depth: number, stop = "", inheritedPs = false): void {
    if (depth > 32) {
      this.match.reason = depthLimit;
      return;
    }
    let words: Word[] = [],
      pendingPipe = false,
      inPipeline = false,
      fromPs = false;
    const psInput = () => fromPs || (!inPipeline && inheritedPs);
    const docs: HereDoc[] = [];
    let docInput: HereDoc | undefined,
      stringInput: Word | undefined,
      fd: string | undefined;
    const cases: Array<"subject" | "in" | "pattern" | "body"> = [];
    const flush = (): void => {
      const i = commandStart(words);
      const cmd = words[i];
      const name = cmd?.literal ? basename(cmd.value) : "";
      if (procNames.has(name) && hasFullMatch(name, words.slice(i + 1)))
        this.match.reason = fullMatch;
      if (psInput() && filters.has(name)) this.match.reason = pipeMatch;
      const script = shells.has(name)
        ? shellScript(words.slice(i + 1))
        : name === "eval" && words.slice(i + 1).every((w) => w.literal)
          ? {
              value: words
                .slice(i + 1)
                .map((w) => w.value)
                .join(" "),
              literal: true,
            }
          : undefined;
      if (script === "stdin") {
        if (docInput) docInput.script = true;
        if (stringInput?.literal && !this.match.reason)
          new Scanner(stringInput.value, this.match, depth + 1).run();
      } else if (script?.literal && !this.match.reason) {
        new Scanner(script.value, this.match, depth + 1).run(psInput());
      }
      fromPs ||= name === "ps";
      words = [];
      docInput = stringInput = undefined;
      fd = undefined;
    };
    while (!this.done) {
      const c = this.c;
      if (this.starts("\\\n")) {
        this.at += 2;
        continue;
      }
      if (c === " " || c === "\t") {
        this.at++;
        continue;
      }
      if (c === "#") {
        const end = this.text.indexOf("\n", this.at);
        this.at = end === -1 ? this.text.length : end;
        continue;
      }
      if (cases.at(-1) === "pattern") {
        if (c === ")") {
          cases[cases.length - 1] = "body";
          this.at++;
        } else if ("(|\n".includes(c)) this.at++;
        else {
          const start = this.at;
          const token = this.word(depth);
          if (token.bare && token.value === "esac") cases.pop();
          if (this.at === start) this.at++;
        }
        continue;
      }
      if (
        c === stop &&
        (stop !== "}" || /[ \t\n;|&()<>]|^$/.test(this.text[this.at + 1] ?? ""))
      ) {
        flush();
        this.at++;
        return;
      }
      if (this.starts("((")) {
        this.at += 2;
        this.data(depth + 1, "(", ")", 2);
        continue;
      }
      if (
        cases.at(-1) === "body" &&
        /^(?:;;&|;;|;&)/.test(this.text.slice(this.at, this.at + 3))
      ) {
        flush();
        fromPs = pendingPipe = inPipeline = false;
        cases[cases.length - 1] = "pattern";
        this.at += this.starts(";;&") ? 3 : 2;
        continue;
      }
      if (
        c === "(" ||
        (c === "{" && /[ \t\n]/.test(this.text[this.at + 1] ?? ""))
      ) {
        const incoming = psInput();
        flush();
        pendingPipe = false;
        this.at++;
        this.scan(depth + 1, c === "(" ? ")" : "}", incoming);
        continue;
      }
      if (c === "\n" || (/[;|&)]/.test(c) && !this.starts("&>"))) {
        const pipe = c === "|" && !this.starts("||");
        if (c !== "\n" || !pendingPipe) {
          flush();
          if (!pipe) fromPs = false;
          inPipeline = pipe;
        }
        if (c !== "\n") pendingPipe = pipe;
        this.at += /^(?:\|[|&]|&&)/.test(this.text.slice(this.at, this.at + 2))
          ? 2
          : 1;
        if (c === "\n") this.hereDocs(docs, depth);
        continue;
      }
      const rd =
        !this.starts("<(") &&
        !this.starts(">(") &&
        this.text.slice(this.at, this.at + 3).match(redirect)?.[0];
      if (rd) {
        this.at += rd.length;
        while (this.c === " " || this.c === "\t") this.at++;
        const here = rd === "<<" || rd === "<<-";
        const target = this.word(depth, here);
        const doc = here
          ? { delimiter: target.value, expand: target.bare, tabs: rd === "<<-" }
          : undefined;
        if (doc) docs.push(doc);
        if ((fd === undefined || fd === "0") && rd.startsWith("<")) {
          docInput = doc;
          stringInput = rd === "<<<" ? target : undefined;
        }
        fd = undefined;
        continue;
      }
      const word = this.word(depth);
      const phase = cases.at(-1);
      if (phase === "subject") cases[cases.length - 1] = "in";
      else if (phase === "in" && word.bare && word.value === "in")
        cases[cases.length - 1] = "pattern";
      else if (
        word.bare &&
        word.value === "case" &&
        commandStart(words) === words.length
      ) {
        cases.push("subject");
        words = [];
      } else if (
        phase === "body" &&
        words.length === 0 &&
        word.bare &&
        word.value === "esac"
      )
        cases.pop();
      else if (
        word.bare &&
        word.value === "[[" &&
        commandStart(words) === words.length
      ) {
        words = [];
        while (!this.done) {
          const start = this.at;
          const token = this.word(depth);
          if (token.bare && token.value === "]]") break;
          if (this.at === start) this.at++;
        }
      } else if (
        word.bare &&
        /^(?:\d+|\{[A-Za-z_]\w*\})$/.test(word.value) &&
        /^[<>]$/.test(this.c)
      )
        fd = word.value;
      else words.push(word);
      pendingPipe = false;
    }
    flush();
  }

  run(fromPs = false): void {
    this.scan(this.depth, "", fromPs);
  }
}

export function check(command: string): string | undefined {
  const match: Match = {};
  new Scanner(command, match).run();
  return match.reason;
}

const BASH_TOOLS = new Set([
  "bash",
  "safe_bash",
  "bg_run",
  "monitor_bash",
  "powershell",
]);

export function checkBashInput(
  toolName: string,
  input: Record<string, unknown>,
) {
  if (!BASH_TOOLS.has(toolName)) return;
  const reason =
    typeof input.command === "string"
      ? check(input.command)
      : `${PREFIX} Missing Bash command.`;
  if (reason) return { block: true as const, reason };
}

export default function processGuard(pi: ExtensionAPI) {
  pi.on("tool_call", ({ toolName, input }) => checkBashInput(toolName, input));
}
