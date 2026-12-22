import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isaReadObserved, isaStartRefusal } from "../src/isa-gate.ts";
import { createPluginState } from "../src/plugin.ts";

test("a newly created ISA governs a path previously checked without one", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-new-isa-"));
  mkdirSync(join(root, "src"));
  const file = join(root, "src", "a.ts");
  try {
    const state = createPluginState(join(homedir(), ".claude"), root, "isa-created");
    expect(await isaStartRefusal(state, "Edit", file)).toBeNull();
    writeFileSync(join(root, "ISA.md"), "# New governing ISA\n");
    expect(await isaStartRefusal(state, "Edit", file)).toContain("start with the ISA");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed governing-ISA bridge verdict cannot grant an edit", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-invalid-governor-"));
  const file = join(root, "src", "a.ts");
  mkdirSync(join(root, "src"));
  const bridge = join(root, "malformed-bridge.ts");
  writeFileSync(join(root, "ISA.md"), "# Governing ISA\n");
  writeFileSync(bridge, "console.log(JSON.stringify({real:process.argv.at(-1),isIsa:false,isa:42,code:true}));\n");
  try {
    const state = createPluginState(join(homedir(), ".claude"), root, "malformed");
    state.bridge = bridge;
    expect(await isaStartRefusal(state, "Edit", file)).toContain("unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a closer new ISA cannot inherit a read of the old parent ISA", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-nested-isa-"));
  const nested = join(root, "nested");
  mkdirSync(nested);
  const file = join(nested, "a.ts");
  const parentIsa = join(root, "ISA.md");
  try {
    const state = createPluginState(join(homedir(), ".claude"), root, "isa-closer");
    writeFileSync(parentIsa, "# Parent ISA\n");
    expect(isaReadObserved(state, parentIsa, [{ type: "text", text: "# Parent ISA\n" }], true)).toBe(true);
    expect(await isaStartRefusal(state, "Edit", file)).toBeNull();
    writeFileSync(join(nested, "ISA.md"), "# Closer ISA\n");
    expect(await isaStartRefusal(state, "Edit", file)).toContain("start with the ISA");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
