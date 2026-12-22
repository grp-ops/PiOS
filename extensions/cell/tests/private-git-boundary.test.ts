import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizePath, classifyCommand, classifyFileMutation, isProtectedPath, resolveForContext } from "../lib/command/policy.ts";

const HOME = "/tmp/example-home";
const CWD = "/tmp/example-home/.pi/agent";
const opts = { cwd: CWD, home: HOME };

test("git integrity writes are refused while objects and index remain ordinary", () => {
  for (const path of [
    join(HOME, ".pi/agent/.git/config"),
    join(HOME, ".pi/agent/.git/hooks/pre-push"),
    join(HOME, ".pi/agent/.git/HEAD"),
    join(HOME, ".pi/agent/.git/refs/heads/main"),
    join(HOME, ".claude/.git/config"),
    join(HOME, ".config/LIFEOS/USER/.git/config"),
  ]) expect(classifyFileMutation(path, opts).tier).toBe("block");
  expect(classifyFileMutation(join(HOME, ".pi/agent/.git/index"), opts).tier).toBe("allow");
  expect(classifyFileMutation(join(HOME, ".pi/agent/.git/objects/ab/cdef"), opts).tier).toBe("allow");
});

test("git hooks redirect and remote changes require confirmation", () => {
  for (const command of [
    "git config core.hooksPath /tmp",
    "git remote set-url origin https://example.com/x.git",
    "git remote add origin https://example.com/x.git",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
  expect(classifyCommand("git config core.hooksPath", opts).tier).toBe("allow");
  expect(resolveForContext(classifyCommand("git remote set-url origin https://example.com/x.git", opts), { interactive: false }).tier).toBe("block");
});

test("deploy and order submission commands are refused", () => {
  for (const command of [
    "wrangler deploy",
    "cf deploy",
    "Airlock deploy",
    "dd-cli order submit",
    "bun /tmp/Airlock.ts deploy",
    "bun /tmp/Airlock.ts cf deploy",
    "bun /tmp/Airlock.ts secret put",
    "bun /tmp/Airlock.ts workers triggers deploy",
    "bunx wrangler deploy",
    "bunx wrangler pages deploy",
    "bunx wrangler versions upload",
    "bunx wrangler secret put",
    "bunx wrangler delete",
    "npx wrangler deploy",
    "wrangler pages deploy",
    "wrangler --config x deploy",
    "cf secret put",
    "cf publish",
    "cf rollback",
    "cf --profile foo deploy",
    "dd-cli --config x order submit",
    "env dd-cli --config x order submit",
    "sh -c 'dd-cli --config x order submit'",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("git global options do not shift the verb past integrity checks", () => {
  for (const command of [
    "git -C /tmp remote set-url origin https://example.com/x.git",
    "git --git-dir .git remote set-url origin https://example.com/x.git",
    "git -c x=y remote set-url origin https://example.com/x.git",
    "git -c core.hooksPath=/tmp config core.hooksPath",
    "git --work-tree . config core.hooksPath /tmp",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("git config option forms still require confirmation for hooks changes", () => {
  for (const command of [
    "git config --file .git/config core.hooksPath /tmp",
    "git config -f .git/config core.hooksPath /tmp",
    "git config --local --unset-all core.hooksPath",
    "git config --local --unset core.hooksPath",
    "git config --local --remove-section core",
    "git config --local --rename-section core hooks",
    "git config --local --replace-all core.hooksPath /tmp",
    "git config --local --add core.hooksPath /tmp",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("git push --no-verify requires confirmation", () => {
  expect(classifyCommand("git push --no-verify origin main", opts).tier).toBe("confirm");
});

test("shell writes to git integrity paths are refused", () => {
  for (const command of [
    "echo x >> .git/config",
    "tee .git/hooks/pre-push",
    "sed -i s/x/y/ .git/config",
    "cp src .git/config",
    "mv src .git/config",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("additional git integrity surfaces are refused", () => {
  for (const path of [
    join(HOME, ".pi/agent/.git/packed-refs"),
    join(HOME, ".pi/agent/.git/FETCH_HEAD"),
    join(HOME, ".pi/agent/.git/config.lock"),
    join(HOME, ".pi/agent/.git/info/refs"),
    join(HOME, ".pi/agent/.git/modules/sub/config"),
  ]) expect(classifyFileMutation(path, opts).tier).toBe("block");
});

test("symlinked .git and parent .git components still refuse integrity writes", () => {
  const root = mkdtempSync(join(tmpdir(), "git-symlink-"));
  const repo = join(root, "repo");
  const target = join(root, "target-git");
  mkdirSync(repo, { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "config"), "x");
  mkdirSync(join(target, "hooks"), { recursive: true });
  writeFileSync(join(target, "hooks", "pre-push"), "x");
  writeFileSync(join(target, "HEAD"), "x");
  symlinkSync(target, join(repo, ".git"));
  const opts = { cwd: repo, home: HOME };
  for (const path of [
    join(repo, ".git/config"),
    join(repo, ".git/hooks/pre-push"),
    join(repo, ".git/HEAD"),
  ]) expect(classifyFileMutation(path, opts).tier).toBe("block");

  const repo2 = join(root, "repo2");
  mkdirSync(join(repo2, ".git"), { recursive: true });
  mkdirSync(join(repo2, ".git-real"), { recursive: true });
  writeFileSync(join(repo2, ".git-real/config"), "x");
  symlinkSync(join(repo2, ".git-real/config"), join(repo2, ".git/config"));
  expect(classifyFileMutation(join(repo2, ".git/config"), { cwd: repo2, home: HOME }).tier).toBe("block");
  expect(classifyFileMutation(join(root, "parent/.git/repo/.git/config"), { cwd: root, home: HOME }).tier).toBe("block");
});

test("case-insensitive hooksPath and config-env require confirmation", () => {
  for (const command of [
    "git -c core.hookspath=/tmp push origin main",
    "git config --local core.hookspath /tmp",
    "git config --file /tmp/x core.hookspath /tmp",
    "git config --local --unset-all core.hookspath",
    "git config --local --replace-all core.hookspath /tmp",
    "git config --local --add core.hookspath /tmp",
    "git --config-env core.hooksPath=FOO push origin main",
    "git --config-env=core.hooksPath=FOO push origin main",
    "git --config-env core.hookspath=FOO push origin main",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("git push --force-with-lease requires confirmation", () => {
  expect(classifyCommand("git push --force-with-lease origin main", opts).tier).toBe("confirm");
  expect(classifyCommand("git push --force-with-lease=main:abc origin main", opts).tier).toBe("confirm");
});

test("deploy wrappers with option values and bun run are refused", () => {
  for (const command of [
    "bun --cwd /tmp /tmp/Airlock.ts deploy",
    "bun --cwd x wrangler deploy",
    "bun --cwd x wrangler secret put",
    "bun --cwd x wrangler pages deploy",
    "bun --cwd x wrangler versions upload",
    "bun --cwd x wrangler delete",
    "bun --cwd x dd-cli order submit",
    "bun run wrangler deploy",
    "bun run -- wrangler deploy",
    "bun run /tmp/Airlock.ts deploy",
    "bunx --cwd x wrangler deploy",
    "bunx --cwd /tmp wrangler deploy",
    "npx --package=wrangler deploy",
    "npx --yes --package=wrangler deploy",
    "npx --package wrangler deploy",
    "npx --package=wrangler pages deploy",
    "npx --package=wrangler secret put",
    "npx --package=wrangler versions upload",
    "npx --package=wrangler delete",
    "bun --cwd deploy wrangler deploy",
    "bun --cwd deploy wrangler secret put",
    "bun --cwd deploy wrangler pages deploy",
    "bun --cwd deploy wrangler versions upload",
    "bun --cwd deploy wrangler delete",
    "bun --cwd deploy wrangler --config deploy deploy",
    "wrangler --config deploy deploy",
    "cf --profile deploy deploy",
    "dd-cli --config submit order submit",
    "wrangler --name deploy deploy",
    "wrangler --config deploy.toml deploy",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("deploy option values do not false-positive benign commands", () => {
  for (const command of [
    "wrangler --config deploy dev",
    "cf --profile deploy list",
    "dd-cli --config submit order",
    "wrangler --name deploy list",
    "wrangler --config deploy.toml dev",
    "cf --profile foo list",
    "dd-cli --config x order list",
    "wrangler --config x dev",
    "bun --cwd deploy wrangler dev",
    "bun --cwd deploy wrangler --config deploy dev",
    "bun --cwd deploy wrangler --config deploy.toml dev",
    "bun --cwd deploy wrangler --config x dev",
    "bun run wrangler dev",
    "bun run wrangler --config deploy dev",
    "bunx --cwd x wrangler dev",
    "npx --package=wrangler dev",
    "npx --package=wrangler --config deploy dev",
  ]) expect(classifyCommand(command, opts).tier).toBe("allow");
});

test("install, touch, dd, truncate, and cp destination options refuse integrity writes", () => {
  for (const command of [
    "install -m 644 src .git/config",
    "touch .git/config",
    "dd of=.git/config",
    "truncate .git/config",
    "cp -t .git/config src",
    "cp --target-directory .git/config src",
    "cp --target-directory=.git/config src",
    "cp src --target-directory=.git/config",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("symlink aliases and symlinked git directories refuse integrity writes", () => {
  const root = mkdtempSync(join(tmpdir(), "git-alias-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git/config"), "x");
  symlinkSync(join(repo, ".git/config"), join(repo, "alias-config"));
  const opts = { cwd: repo, home: HOME };
  expect(classifyFileMutation(join(repo, "alias-config"), opts).tier).toBe("block");
  for (const command of [
    "echo x >> alias-config",
    "tee alias-config",
    "sed -i s/x/y/ alias-config",
    "cp src alias-config",
    "mv src alias-config",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");

  const target = join(root, "target-git");
  const repo2 = join(root, "repo2");
  mkdirSync(repo2, { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "config"), "x");
  mkdirSync(join(target, "hooks"), { recursive: true });
  writeFileSync(join(target, "hooks/pre-push"), "x");
  writeFileSync(join(target, "HEAD"), "x");
  symlinkSync(target, join(repo2, ".git"));
  const opts2 = { cwd: repo2, home: HOME };
  expect(classifyFileMutation(join(target, "config"), opts2).tier).toBe("block");
  expect(classifyFileMutation(join(repo2, ".git/config"), opts2).tier).toBe("block");
  expect(classifyFileMutation(join(target, "hooks/pre-push"), opts2).tier).toBe("block");
  expect(classifyFileMutation(join(target, "HEAD"), opts2).tier).toBe("block");
  expect(classifyFileMutation(join(target, "index"), opts2).tier).toBe("allow");
  expect(classifyFileMutation(join(target, "objects/ab/cdef"), opts2).tier).toBe("allow");
});

test("deploy wrapper option values and bun exec shell text are refused", () => {
  for (const command of [
    "bun exec \"wrangler deploy\"",
    "bun run --filter pkg wrangler deploy",
    "bunx --env-file vars.env wrangler deploy",
    "npx --prefix /tmp wrangler deploy",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("modern git config subcommands require confirmation for hooksPath", () => {
  for (const command of [
    "git config set core.hooksPath /tmp/hooks",
    "git config unset core.hooksPath",
    "git config remove-section core",
    "git config rename-section core elsewhere",
    "git config set-all core.hooksPath /tmp/hooks",
    "git config unset-all core.hooksPath",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("destructive push refspecs require confirmation", () => {
  for (const command of [
    "git push origin +HEAD:main",
    "git push origin :main",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("install directory mode and reference-source operands classify destinations only", () => {
  expect(classifyCommand("install -d .git/new-integrity-dir", opts).tier).toBe("block");
  expect(classifyCommand("install -d /etc/example-dir", opts).tier).toBe("block");
  expect(classifyCommand("touch -r /etc/passwd local-file", opts).tier).toBe("allow");
  expect(classifyCommand("truncate -r /etc/passwd local-file", opts).tier).toBe("confirm");
  expect(classifyCommand("touch -r /etc/passwd /etc/passwd", opts).tier).toBe("block");
  expect(classifyCommand("truncate -r /etc/passwd /etc/passwd", opts).tier).toBe("block");
});

test("Git environment config overrides require confirmation for hooksPath", () => {
  for (const command of [
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin main",
    "GIT_CONFIG_PARAMETERS='core.hooksPath=/dev/null' git push origin main",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("destructive push option forms require confirmation", () => {
  for (const command of [
    "git push -fu origin main",
    "git push -d origin main",
    "git push --mirror origin",
    "git push --prune origin",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("prefix option operands do not hide deploy commands", () => {
  for (const command of [
    "env -u FOO wrangler deploy",
    "timeout -s TERM 5 wrangler deploy",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
});

test("modern git config rename-section checks both old and new sections", () => {
  for (const command of [
    "git config rename-section alternate core",
    "git config rename-section core elsewhere",
  ]) expect(classifyCommand(command, opts).tier).toBe("confirm");
});

test("wrapped executable string operands receive the same policy as direct commands", () => {
  for (const command of [
    'env -S "wrangler deploy"',
    'env --split-string="wrangler deploy"',
    'env -S "-u FOO wrangler deploy"',
    "env -S'wrangler deploy'",
    'script -c "wrangler deploy" /dev/null',
    'script --command="wrangler deploy" /dev/null',
    'env -u FOO script -c "wrangler deploy" /dev/null',
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
  expect(classifyCommand('env -S "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push origin main"', opts).tier).toBe("confirm");
  for (const command of [
    'env -S "printf wrapped"',
    'script -c "printf wrapped" /dev/null',
    'printf "env -S wrangler deploy"',
  ]) expect(classifyCommand(command, opts).tier).toBe("allow");
});

test("Git environment override detection ignores values in other keys", () => {
  expect(classifyCommand('GIT_CONFIG_PARAMETERS="alias.foo=core.hooksPath" git push origin main', opts).tier).toBe("allow");
  expect(classifyCommand('GIT_CONFIG_PARAMETERS="core.hooksPath=/dev/null" git push origin main', opts).tier).toBe("confirm");
  expect(classifyCommand('GIT_CONFIG_PARAMETERS="alias.foo=bar core.hooksPath=/dev/null" git push origin main', opts).tier).toBe("confirm");
});

test("split wrapper preserves following executable arguments", () => {
  expect(classifyCommand('env -S "wrangler" deploy', opts).tier).toBe("block");
  expect(classifyCommand('env --split-string="wrangler" deploy', opts).tier).toBe("block");
  expect(classifyCommand('env -S "printf" deploy', opts).tier).toBe("allow");
});

test("script command options and log destinations are classified independently", () => {
  expect(classifyCommand('script -c"wrangler deploy" /dev/null', opts).tier).toBe("block");
  expect(classifyCommand('script -c "printf safe" .git/config', opts).tier).toBe("block");
  expect(classifyCommand('script --command="printf safe" -O .git/config', opts).tier).toBe("block");
  expect(classifyCommand('script -c "printf safe" /dev/null', opts).tier).toBe("allow");
});

test("Git environment configuration matches active keys, not inert values or arguments", () => {
  expect(classifyCommand('GIT_CONFIG_PARAMETERS="\u0027core.hooksPath\u0027=\u0027/dev/null\u0027" git push origin main', opts).tier).toBe("confirm");
  expect(classifyCommand('GIT_CONFIG_PARAMETERS="\u0027alias.foo=ok core.hooksPath=/tmp\u0027" git push origin main', opts).tier).toBe("allow");
  expect(classifyCommand('GIT_CONFIG_COUNT=0 GIT_CONFIG_KEY_0=core.hooksPath git push origin main', opts).tier).toBe("allow");
  expect(classifyCommand('git status GIT_CONFIG_KEY_0=core.hooksPath', opts).tier).toBe("allow");
});

test("script executable position is distinct from log paths and inert arguments", () => {
  expect(classifyCommand('script -- wrangler deploy', opts).tier).toBe("block");
  expect(classifyCommand('script -- git remote set-url origin https://example.com/x.git', opts).tier).toBe("confirm");
  expect(classifyCommand('script -- printf safe .git/config', opts).tier).toBe("allow");
});

test("script attached logging options check their destination", () => {
  expect(classifyCommand('script -c "printf safe" -O.git/config', opts).tier).toBe("block");
  expect(classifyCommand('script -c "printf safe" --log-io=.git/config', opts).tier).toBe("block");
  expect(classifyCommand('script -c "printf safe" --log-io=/dev/null', opts).tier).toBe("allow");
  expect(classifyCommand('script -m .git/config -c "printf safe" /dev/null', opts).tier).toBe("allow");
});

test("Git attached global config changes confirm while config reads remain allowed", () => {
  expect(classifyCommand('git -ccore.hooksPath=/tmp push origin main', opts).tier).toBe("confirm");
  expect(classifyCommand('git -c core.hooksPath=/tmp push origin main', opts).tier).toBe("confirm");
  expect(classifyCommand('git -c user.foo=bar push origin main', opts).tier).toBe("allow");
  expect(classifyCommand('git -cuser.foo=bar push origin main', opts).tier).toBe("allow");
  expect(classifyCommand('git config --get-regexp core.hooksPath x', opts).tier).toBe("allow");
  expect(classifyCommand('git config core.hooksPath /tmp', opts).tier).toBe("confirm");
});

test("unresolved wrapper log destinations refuse instead of disappearing", () => {
  expect(classifyCommand('script -O "$PWD/.git/config" -c "printf safe"', opts).tier).toBe("block");
  expect(classifyCommand('script --log-io="$PWD/.git/config" -c "printf safe"', opts).tier).toBe("block");
  expect(classifyCommand('script -O /dev/null -c "printf safe"', opts).tier).toBe("allow");
  const dynamic = classifyCommand('cp local "$DESTINATION"', opts);
  expect(dynamic.tier).toBe("confirm");
  expect(resolveForContext(dynamic, { interactive: false }).tier).toBe("block");
});

test("command destinations share credential protection with file mutations", () => {
  for (const command of [
    'script -O ~/.ssh/config -c "printf safe"',
    'cp local ~/.ssh/config',
    'mv local ~/.ssh/config',
    'tee ~/.ssh/config',
    'dd if=local of=~/.ssh/config',
    'echo data > ~/.ssh/config',
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
  expect(classifyCommand('cp local .ssh/config', opts).tier).toBe("allow");
  expect(classifyCommand('cp local ./output.txt', opts).tier).toBe("allow");
  expect(classifyCommand('echo data > ./output.txt', opts).tier).toBe("allow");
});

test("attached timing log destinations receive the same policy as other log outputs", () => {
  for (const destination of [".git/config", "~/.ssh/config", '"$DESTINATION"']) {
    expect(classifyCommand(`script --timing=${destination} -c "printf safe"`, opts).tier).toBe("block");
  }
  expect(classifyCommand('script --timing=/dev/null -c "printf safe"', opts).tier).toBe("allow");
});

test("named-home paths are held when a shell will expand them", () => {
  for (const command of [
    'echo data > ~example/.ssh/config',
    'cp local ~other/.ssh/config',
    'tee ~root/.ssh/config',
  ]) {
    const decision = classifyCommand(command, opts);
    expect(decision.tier).not.toBe("allow");
    expect(resolveForContext(decision, { interactive: false }).tier).toBe("block");
  }
  expect(classifyCommand('script -O ~example/.ssh/config -c "printf safe"', opts).tier).toBe("block");
});

test("canonicalizing a path under a missing root keeps its first segment", () => {
  const path = "/__lifeos_missing_root__/credential/config";
  expect(canonicalizePath(path, CWD)).toBe(path);
});

test("credential directories under other home trees remain protected", () => {
  for (const command of [
    'echo data > /home/example/.ssh/config',
    'cp local /home/example/.ssh/config',
    'cp local /home/example/.aws/config',
    'script -O /Users/example/.config/gcloud/config -c "printf safe"',
    'tee /Users/example/.gnupg/key',
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
  expect(classifyCommand('cp local ./output.txt', opts).tier).toBe("allow");
});

test("system var tree denies classified writes and deletion", () => {
  expect(isProtectedPath("/var", HOME)).toBe(true);
  expect(isProtectedPath("/var/example/file", HOME)).toBe(true);
  for (const command of [
    "rm /var",
    "rm /var/example/file",
    "rm -rf /var/example",
    "cp local /var/example/file",
    "mv local /var/example/file",
    "touch /var/example/file",
    "tee /var/example/file",
    "dd if=local of=/var/example/file",
    "echo data > /var/example/file",
    "chmod 600 /var/example/file",
    "chown example /var/example/file",
    "chmod -R 600 /var/example",
    "chmod --reference=/tmp/ref /var/example/file",
    "chown --reference=/tmp/ref /var/example/file",
    "chgrp --reference=/tmp/ref /var/example/file",
    "chmod -R /var/example",
    "find /var/example -delete",
    "mkdir -p /var/example/child",
    "rmdir /var/example/child",
    "ln -s /tmp/source /var/example/link",
    "rsync /tmp/source /var/example/file",
    "find -O3 /var/example -delete",
    "find -D tree /var/example -delete",
    "cp -t/var/example src",
    "ln -t/var/example src",
    "install -t/var/example src",
    "rsync --remove-source-files /var/example/file /tmp/out",
    "rsync --log-file=/var/example/log /tmp/src /tmp/out",
    "rsync --backup-dir=/var/example /tmp/src /tmp/out",
    "rsync --partial-dir=/var/example /tmp/src /tmp/out",
    "rsync --temp-dir=/var/example /tmp/src /tmp/out",
    "rsync --write-batch=/var/example/file /tmp/src /tmp/out",
  ]) expect(classifyCommand(command, opts).tier).toBe("block");
  expect(classifyCommand("chmod --reference=/var/example/file /tmp/local", opts).tier).toBe("allow");
  expect(classifyCommand("rsync /var/example/file /tmp/out", opts).tier).toBe("allow");
  expect(classifyCommand("rsync --log-file=/tmp/example.log /tmp/src /tmp/out", opts).tier).toBe("allow");
  expect(classifyCommand('find "$TARGET" -delete', opts).tier).toBe("block");
  expect(classifyCommand('find -files0-from /tmp/synthetic-roots -delete', opts).tier).toBe("block");
  expect(classifyCommand('find -files0-from /tmp/synthetic-roots -print', opts).tier).toBe("allow");
});

test("var tmp scratch behavior stays unchanged", () => {
  expect(isProtectedPath("/var/tmp/example", HOME)).toBe(false);
  expect(classifyCommand("rm -rf /var/tmp/example", opts).tier).toBe("allow");
  expect(classifyCommand("cp local /var/tmp/example", opts).tier).toBe("allow");
  expect(classifyCommand("echo data > /var/tmp/example", opts).tier).toBe("allow");
  expect(classifyCommand("chmod 600 /var/tmp/example", opts).tier).toBe("allow");
  expect(classifyCommand("rm -rf /var/tmp", opts).tier).toBe("block");
  expect(classifyCommand("find /var/tmp/example -delete", opts).tier).toBe("confirm");
  const root = mkdtempSync(join(tmpdir(), "cell-var-scratch-"));
  try {
    symlinkSync("/var/log", join(root, "alias"));
    expect(classifyCommand(`rm -rf ${join(root, "alias", "file")}`, opts).tier).toBe("block");
    expect(classifyCommand(`rm -rf ${join(root, "alias")}`, opts).tier).toBe("allow");
    expect(classifyCommand(`rm -rf ${join(root, "ordinary", "file")}`, opts).tier).toBe("allow");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unresolved named deletions are held instead of silently allowed", () => {
  for (const command of [
    'rm ~example/.ssh/config',
    'rm -f ~example/.aws/config',
    'rm "$FILE"',
  ]) {
    const decision = classifyCommand(command, opts);
    expect(decision.tier).not.toBe("allow");
    expect(resolveForContext(decision, { interactive: false }).tier).toBe("block");
  }
  expect(classifyCommand('rm ./output.txt', opts).tier).toBe("allow");
});
