import { expect, test } from "bun:test";
import { isInteractiveContext } from "../index.ts";

test("a herdr child pane is not the principal's interactive session", () => {
  const priorSession = process.env.PI_SUBAGENT_SESSION;
  const priorDepth = process.env.PI_SUBAGENT_DEPTH;
  try {
    process.env.PI_SUBAGENT_SESSION = "/tmp/synthetic-child-session";
    delete process.env.PI_SUBAGENT_DEPTH;
    expect(isInteractiveContext({ hasUI: true })).toBe(false);
  } finally {
    if (priorSession === undefined) delete process.env.PI_SUBAGENT_SESSION;
    else process.env.PI_SUBAGENT_SESSION = priorSession;
    if (priorDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = priorDepth;
  }
});

test("the principal's top-level UI remains interactive", () => {
  const priorSession = process.env.PI_SUBAGENT_SESSION;
  const priorDepth = process.env.PI_SUBAGENT_DEPTH;
  try {
    delete process.env.PI_SUBAGENT_SESSION;
    delete process.env.PI_SUBAGENT_DEPTH;
    expect(isInteractiveContext({ hasUI: true })).toBe(true);
    expect(isInteractiveContext({ hasUI: false })).toBe(false);
  } finally {
    if (priorSession === undefined) delete process.env.PI_SUBAGENT_SESSION;
    else process.env.PI_SUBAGENT_SESSION = priorSession;
    if (priorDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
    else process.env.PI_SUBAGENT_DEPTH = priorDepth;
  }
});
