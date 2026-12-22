import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaleFiles, toolFile } from "../src/stale-files.ts";

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "lifeos-stale-"));
  const file = join(dir, "text.txt");
  writeFileSync(file, "base");
  return file;
};

test("ISC-46 equal-size external changes block edit and write until a full reread", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("r1", file, {});
  seen.finish("r1", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  writeFileSync(file, "nope");
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
  expect(seen.guard("write", file)).toContain("changed since pi read it");
  seen.startRead("r2", file, {});
  seen.finish("r2", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  expect(seen.guard("edit", file)).toBeNull();
});

test("ISC-46 a partial read and a file changed during read are not certified", () => {
  const file = fixture();
  writeFileSync(file, "base\nnext");
  const seen = new StaleFiles();
  seen.startRead("partial", file, { limit: 1 });
  seen.finish("partial", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  writeFileSync(file, "nope");
  expect(seen.guard("edit", file)).toBeNull();
  seen.startRead("r1", file, {});
  writeFileSync(file, "fine");
  seen.finish("r1", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  expect(seen.guard("edit", file)).toBeNull();
});

test("ISC-47 first edit, new write and own write then edit stay frictionless", () => {
  const file = fixture();
  const seen = new StaleFiles();
  expect(seen.guard("edit", file)).toBeNull();
  const newFile = join(join(file, ".."), "new.txt");
  expect(seen.guard("write", newFile)).toBeNull();
  seen.finish("w1", "write", false, file, [{ type: "text" }]);
  writeFileSync(file, "mine");
  // A completed Write is the version pi now owns, not a foreign edit.
  seen.finish("w2", "write", false, file, [{ type: "text" }]);
  expect(seen.guard("edit", file)).toBeNull();
});

test("ISC-49 cap-crossing rewrites stay blocked", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("r", file, {});
  seen.finish("r", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  writeFileSync(file, "x".repeat(60_000));
  expect(seen.guard("write", file)).toContain("changed since pi read it");
  writeFileSync(file, Buffer.from([0, 1, 2]));
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
});

test("ISC-64 shell read-back requires bounded, unmodified UTF-8 bytes", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("r", file, {});
  seen.finish("r", "read", false, file, [{ type: "text", text: "base" }]);
  writeFileSync(file, "formatted\n");
  const readback = seen.changedForVisibleResult();
  expect(readback?.text).toBe("formatted\n");
  writeFileSync(file, "different\n");
  seen.acceptVisibleResult(file, readback!.digest, readback!.text);
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
  writeFileSync(file, "x".repeat(20_000));
  expect(seen.changedForVisibleResult()).toBeNull();
  writeFileSync(file, Buffer.from([0xff, 0xfe]));
  expect(seen.changedForVisibleResult()).toBeNull();
});

test("ISC-46 pi Unicode-space paths resolve to the guarded file", () => {
  const file = fixture();
  const alternate = file.replace("text.txt", "te\u00a0xt.txt");
  expect(toolFile(alternate, "/tmp")).toBe(
    file.replace("text.txt", "te xt.txt"),
  );
});

test("ISC-47 a failed write cannot certify somebody else's change", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("r", file, {});
  seen.finish("r", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  writeFileSync(file, "nope");
  seen.finish("w", "write", true, file, [{ type: "text" }]);
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
});

test("offset-one full reread refreshes a stale file through its symlink alias", () => {
  const file = fixture();
  const alias = join(file, "..", "alias.txt");
  symlinkSync(file, alias);
  const seen = new StaleFiles();
  seen.startRead("first", alias, {});
  seen.finish("first", "read", false, alias, [{ type: "text", text: readFileSync(alias, "utf8") }]);
  writeFileSync(file, "changed\nagain");
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
  seen.startRead("retry", file, { offset: 1, limit: null });
  seen.finish("retry", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  expect(seen.guard("edit", alias)).toBeNull();
  expect(seen.guard("write", file)).toBeNull();
  writeFileSync(file, "new\nlines");
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
  seen.startRead("bounded", alias, { offset: 1, limit: 2 });
  seen.finish("bounded", "read", false, alias, [{ type: "text", text: readFileSync(alias, "utf8") }]);
  expect(seen.guard("edit", file)).toBeNull();
});

test("limited, later-offset and changed-during-read calls cannot clear stale observations", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("first", file, {});
  seen.finish("first", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  writeFileSync(file, "changed\nagain");
  for (const [id, input] of [
    ["limited", { offset: 1, limit: 1 }],
    ["later", { offset: 2, limit: null }],
  ] as const) {
    seen.startRead(id, file, input);
    seen.finish(id, "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
    expect(seen.guard("edit", file)).toContain("changed since pi read it");
  }
  seen.startRead("during", file, { offset: 1, limit: null });
  writeFileSync(file, "moved!");
  seen.finish("during", "read", false, file, [{ type: "text", text: readFileSync(file, "utf8") }]);
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
});

test("a read request covering the file cannot certify truncated output", () => {
  const file = fixture();
  const seen = new StaleFiles();
  seen.startRead("original", file, {});
  seen.finish("original", "read", false, file, [{ type: "text", text: "base" }]);
  writeFileSync(file, "changed\nagain");
  seen.startRead("incomplete", file, { offset: 1, limit: null });
  seen.finish("incomplete", "read", false, file, [{ type: "text", text: "changed\n[1 more lines in file]" }]);
  expect(seen.guard("edit", file)).toContain("changed since pi read it");
  seen.startRead("complete", file, { offset: 1, limit: 2 });
  seen.finish("complete", "read", false, file, [{ type: "text", text: "changed\nagain" }]);
  expect(seen.guard("edit", file)).toBeNull();
});
