import type { PluginState } from "./plugin.ts";
import { carriesTag, rawSecretInputRefusal } from "./secret-tags.ts";

interface GuardRecord {
  owners: Map<symbol, () => PluginState | null>;
  undo: () => void;
}

const installed = new WeakMap<object, GuardRecord>();

function modelInputRefusal(state: PluginState | null, context: unknown): string | null {
  const raw = rawSecretInputRefusal(state, { context });
  if (raw) return "LifeOS: model egress refused: raw secret or unavailable secret guard.";
  try {
    if (carriesTag(JSON.stringify(context)))
      return "LifeOS: model egress refused: secret tag in model context.";
  } catch {
    return "LifeOS: model egress refused: unreadable model context.";
  }
  return null;
}

/** Guards the shared Pi model registry that codemode uses without changing codemode's tool implementation. */
export function installModelEgressGuard(registry: object, getState: () => PluginState | null): () => void {
  const lease = Symbol("Pi session model guard");
  const prior = installed.get(registry);
  if (prior) {
    prior.owners.set(lease, getState);
    return () => {
      prior.owners.delete(lease);
      if (prior.owners.size === 0) prior.undo();
    };
  }
  const methods = registry as { classify?: unknown; generateImages?: unknown };
  if (typeof methods.classify !== "function" || typeof methods.generateImages !== "function")
    throw new Error("LifeOS: model egress guard cannot inspect the model registry.");
  const classify = methods.classify;
  const generateImages = methods.generateImages;
  const ownClassify = Object.getOwnPropertyDescriptor(registry, "classify");
  const ownImages = Object.getOwnPropertyDescriptor(registry, "generateImages");
  const record: GuardRecord = { owners: new Map([[lease, getState]]), undo: () => {} };
  const refusalFor = (context: unknown): string | null => {
    if (record.owners.size === 0) return "LifeOS: model egress guard unavailable.";
    try {
      for (const state of record.owners.values()) {
        const refusal = modelInputRefusal(state(), context);
        if (refusal) return refusal;
      }
    } catch {
      return "LifeOS: model egress guard unavailable.";
    }
    return null;
  };
  const wrappedClassify = (...args: unknown[]): Promise<unknown> => {
    const refusal = refusalFor(args[1]);
    if (refusal) return Promise.reject(new Error(refusal));
    return Reflect.apply(classify, registry, args) as Promise<unknown>;
  };
  const wrappedImages = (...args: unknown[]): Promise<unknown> => {
    const refusal = refusalFor(args[1]);
    if (refusal) return Promise.reject(new Error(refusal));
    return Reflect.apply(generateImages, registry, args) as Promise<unknown>;
  };
  record.undo = () => {
    if (installed.get(registry) !== record) return;
    installed.delete(registry);
    if (methods.classify === wrappedClassify) {
      if (ownClassify) Object.defineProperty(registry, "classify", ownClassify);
      else Reflect.deleteProperty(registry, "classify");
    }
    if (methods.generateImages === wrappedImages) {
      if (ownImages) Object.defineProperty(registry, "generateImages", ownImages);
      else Reflect.deleteProperty(registry, "generateImages");
    }
  };
  try {
    Object.defineProperty(registry, "classify", { value: wrappedClassify, configurable: true, writable: true });
    Object.defineProperty(registry, "generateImages", { value: wrappedImages, configurable: true, writable: true });
    installed.set(registry, record);
  } catch {
    if (methods.classify === wrappedClassify) {
      if (ownClassify) Object.defineProperty(registry, "classify", ownClassify);
      else Reflect.deleteProperty(registry, "classify");
    }
    throw new Error("LifeOS: model egress guard could not attach to the registry.");
  }
  return () => {
    record.owners.delete(lease);
    if (record.owners.size === 0) record.undo();
  };
}
