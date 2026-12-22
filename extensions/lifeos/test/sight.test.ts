import { expect, test } from "bun:test";
import { isaStatus } from "../src/sight.ts";
test("ISC-29 band-state becomes the status text", () => {
  expect(
    isaStatus({
      isa: {
        icon: "🧗",
        label: "Ascending",
        slug: "pi-lifeos",
        progress: "3/30",
      },
    }),
  ).toBe("🧗 Ascending · pi-lifeos 3/30");
  expect(isaStatus({ isa: null })).toBeUndefined();
  expect(isaStatus(null)).toBeUndefined();
});
