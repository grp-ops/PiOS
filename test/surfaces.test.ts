import { describe, expect, test } from "bun:test";
import bgExt from "../extensions/Bg.ts";
import chromeExt from "../extensions/Chrome.ts";
import contextLinksExt from "../extensions/ContextLinks.ts";
import noEmdashExt from "../extensions/NoEmdash.ts";
import piFooterExt from "../extensions/PiFooter.ts";
import processGuardExt from "../extensions/ProcessGuard.hook.ts";
import askExt from "../extensions/ask/index.ts";
import cellExt from "../extensions/cell/index.ts";
import webAccessExt from "../extensions/web-access/index.ts";
import polishToolsExt from "../packages/pi-polish/extensions/tools.ts";

describe("generic terminal surfaces and utility extensions load cleanly (ISC-26)", () => {
  test("all standalone extensions export default factory functions", () => {
    const factories = [
      bgExt,
      chromeExt,
      contextLinksExt,
      noEmdashExt,
      piFooterExt,
      processGuardExt,
      askExt,
      cellExt,
      webAccessExt,
      polishToolsExt,
    ];
    for (const fn of factories) {
      expect(typeof fn).toBe("function");
    }
  });
});
