import { describe, expect, test } from "bun:test";
import { check, checkBashInput } from "../../ProcessGuard.hook.ts";

const blocked = [
  "pgrep -f server.py",
  "pkill -f server.py",
  "pgrep -af server.py",
  "pkill -15 -f server.py",
  "pkill --full server.py",
  "pidwait -f server.py",
  "pgrep --fu server.py",
  "command /usr/bin/pkill -f server.py",
  "pgrep '-f' server.py",
  "bash -c 'pkill -f server.py'",
  "if pgrep -f python; then echo yes; fi",
  "PID=$(pgrep -f worker)",
  "p'grep' -f worker",
  "pgrep \\\n-f worker",
  "ps aux | grep server.py",
  "ps aux|rg server.py",
  "ps aux | grep server.py | grep -v grep",
  "ps aux |\n grep server.py",
  "ps aux | sort | /usr/bin/grep server.py",
  "ps aux |& grep server.py",
  "ps aux |grep server.py",
  "pgrep -d: -f worker",
  "pgrep -fd: worker",
  "pgrep --delimiter=-f -f worker",
  "pgrep -x worker; pgrep -f worker",
  "echo pgrep; timeout 2 /bin/pgrep -f worker",
  "./pgrep -f worker",
  "pkill -TERM -f worker",
  "pgrep -A -f worker",
  'pgrep -f"$pattern"',
  String.raw`\pgrep \-f worker`,
  String.raw`p$'\x67'rep $'\x2df' worker`,
  "( pgrep -f worker )",
  "{ pgrep -f worker; }",
  "time -p pkill -f worker",
  "LC_ALL=C env -- pgrep -f worker",
  "2>/dev/null pgrep -f worker",
  "pgrep 2>&1 -f worker",
  "printf '%s' \"$(pgrep -f worker)\"",
  "printf '%s' `pgrep -f worker`",
  "printf '%s' <(pgrep -f worker)",
  "printf '%s' \"${maybe:-$(pgrep -f worker)}\"",
  "printf '%s' $(case x in x) pgrep -f worker ;; esac)",
  "if [[ -n \"$(pgrep -f worker)\" ]]; then :; fi",
  "timeout 1 bash -lc 'pgrep \"-f\" worker'",
  "eval 'pgrep -f worker'",
  "cat <<EOF\n$(pgrep -f worker)\nEOF",
  "cat <<'EOF'\nno commands here\nEOF\npgrep -f worker",
  "bash <<'EOF'\npgrep -f worker\nEOF",
  "sh -s -- extra <<-EOF\n\tpidwait --full worker\n\tEOF",
  "bash <<< 'pgrep -f worker'",
  "ps aux | # next pipeline stage\ncommand /bin/grep worker",
  "ps aux | { grep worker; }",
  "ps aux | (rg worker)",
  "ps aux | (printf 'header'; rg worker)",
  "ps aux | bash -c 'grep worker'",
  "ps aux; ps -ef | grep worker",
];

const allowed = [
  "pgrep -x nginx",
  "pgrep -a nginx",
  "pkill -x nginx",
  'kill -0 "$PID"',
  'kill -TERM "$PID"',
  'ps -p "$PID"',
  'ps -p "$PID" -o pid=,stat=,args=',
  "grep -f patterns.txt file.txt",
  'rg "worker" src/',
  "ps aux",
  "nohup python server.py >server.log 2>&1 & echo $!",
  "# pgrep -f worker",
  "printf '%s' 'pgrep -f worker' 'ps aux | grep worker'",
  "printf '%s' '$(pgrep -f worker)'",
  String.raw`printf '%s' "\$(pgrep -f worker)"`,
  "git log --grep='pgrep -f worker'",
  "printf '%s' pgrep -f worker",
  "pgrep -x worker; grep -f patterns input",
  "pgrep -x worker && grep -f patterns input",
  "pgrep -x \"$name\"",
  "pgrep -- -f",
  "pgrep -- --full",
  "pgrep -d-f worker",
  "pgrep -d -f worker",
  "pgrep --delimiter -f worker",
  "pgrep --del -f worker",
  "ps aux; printf value | grep value",
  "ps aux || grep worker files",
  "ps aux & grep worker files",
  "ps aux\ngrep worker files",
  "ps aux | sort; grep worker files",
  "ps aux | printf '%s' 'grep worker'",
  "echo ps | grep worker",
  "echo pgrep # -f worker",
  "echo pgrep > -f",
  "command -v pgrep; command -v ps",
  "cat <<EOF\npgrep -f worker\nEOF",
  "cat <<'EOF'\n$(pgrep -f worker)\nEOF",
  "cat <<-EOF\n\tps aux | grep worker\n\tEOF",
  "cat <<<'pgrep -f worker'",
  "cat <<EOF\n\\$(pgrep -f worker)\nEOF",
  "bash -c 'printf \"%s\" \"pgrep -f worker\"'",
  "bash script.sh <<'EOF'\npgrep -f worker\nEOF",
  "bash 3<<'EOF'\npgrep -f worker\nEOF",
  "bash <<'EOF' </dev/null\npgrep -f worker\nEOF",
  "ps aux | (printf 'input' | grep input)",
  "if [[ a == b || pgrep == -f ]]; then :; fi",
  "echo $(( 1 | 2 ))",
  "printf '%s' \\\n'ps aux | grep worker'",
];

describe("ProcessGuard command policy", () => {
  for (const command of blocked) test(`refuses ${JSON.stringify(command)}`, () => expect(check(command)).toMatch(/^\[ProcessGuard\]/));
  for (const command of allowed) test(`allows ${JSON.stringify(command)}`, () => expect(check(command)).toBeUndefined());
  test("bounds recursion without throwing", () => {
    const command = "echo $(".repeat(64) + "true" + ")".repeat(64);
    expect(check(command)).toContain("nesting exceeds");
    expect(check("printf '%s' " + "word ".repeat(30_000))).toBeUndefined();
  });
  test("never uses the command or PID as refusal text", () => {
    for (const command of ["pgrep -f secret-marker", "ps aux | grep secret-marker"]) {
      const reason = check(command);
      expect(reason).toContain("$!");
      expect(reason).toContain("checks presence and signal permission, not identity");
      expect(reason).toContain("only inspects the current PID occupant");
      expect(reason).toContain("Saved PIDs can be reused");
      expect(reason).toContain("a supervisor or a Linux pidfd acquired while the process identity is known");
      expect(reason).toContain("for name discovery, not identity");
      expect(reason).not.toContain("secret-marker");
      expect(reason).not.toMatch(/kill -(?:TERM|KILL)/);
    }
  });
  test("refuses malformed Bash input only and never mutates the input", () => {
    expect(checkBashInput("bash", {})).toMatchObject({ block: true });
    expect(checkBashInput("monitor_bash", {})).toMatchObject({ block: true });
    expect(checkBashInput("read", { command: "pgrep -f worker" })).toBeUndefined();
    const input = Object.freeze({ command: "printf 'unchanged\\n'", timeout: 3 });
    expect(checkBashInput("bash", input)).toBeUndefined();
  });
  test("ISC-14 guards every Bash alias from the removed command hook", () => {
    for (const tool of ["bash", "bg_run", "monitor_bash", "powershell"]) {
      expect(checkBashInput(tool, { command: "pgrep -f worker" })).toMatchObject({
        block: true,
        reason: expect.stringContaining("[ProcessGuard]"),
      });
      expect(checkBashInput(tool, { command: 'ps -p "$PID"' })).toBeUndefined();
    }
  });
});
