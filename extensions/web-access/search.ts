import {
  callMcp,
  McpError,
  type McpCallInput,
  type McpCallResult,
  type McpDependencies,
} from "./mcp.ts";
import { formatProviderResults, SearchResultsError } from "./search-results.ts";

export const EXA_URL = "https://mcp.exa.ai/mcp";
export const PARALLEL_URL = "https://search.parallel.ai/mcp";
export const WEBSEARCH_NO_RESULTS =
  "No search results found. Please try a different query.";
export const WEBSEARCH_MAX_NUM_RESULTS = 20;
export const WEBSEARCH_MAX_CONTEXT_CHARACTERS = 50_000;

export type WebSearchProvider = "exa" | "parallel";
export type WebSearchLivecrawl = "fallback" | "preferred";
export type WebSearchType = "auto" | "fast" | "deep";

export interface WebSearchInput {
  readonly query: string;
  readonly numResults?: number;
  readonly livecrawl?: WebSearchLivecrawl;
  readonly type?: WebSearchType;
  readonly contextMaxCharacters?: number;
}

export interface WebSearchConfig {
  readonly provider?: WebSearchProvider;
  readonly enableExa: boolean;
  readonly enableParallel: boolean;
  readonly exaApiKey?: string;
  readonly parallelApiKey?: string;
}

export interface WebSearchContext {
  readonly sessionKey: string;
  readonly sessionId: string;
  readonly userAgent: string;
}

export interface WebSearchResult {
  readonly provider: WebSearchProvider;
  readonly text: string;
  readonly status: number;
  readonly responseBytes: number;
  readonly redirects: number;
}

export type McpCaller = (
  input: McpCallInput,
  dependencies?: McpDependencies,
) => Promise<McpCallResult>;

export interface WebSearchDependencies {
  readonly callMcp?: McpCaller;
  readonly mcp?: McpDependencies;
  readonly config?: WebSearchConfig;
  readonly environment?: NodeJS.ProcessEnv;
}

export type WebSearchErrorCode =
  | "invalid-input"
  | "status"
  | "timeout"
  | "cancelled"
  | "too-large"
  | "blocked-destination"
  | "protocol"
  | "network";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;

  constructor(code: WebSearchErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebSearchError";
    this.code = code;
  }
}

function truthy(environment: NodeJS.ProcessEnv, name: string): boolean {
  const value = environment[name];
  return value === "1" || value === "true";
}

export function readWebSearchConfig(
  environment: NodeJS.ProcessEnv = process.env,
): WebSearchConfig {
  const configured = environment.OPENCODE_WEBSEARCH_PROVIDER;
  return {
    provider: configured === "exa" || configured === "parallel" ? configured : undefined,
    enableExa:
      truthy(environment, "OPENCODE_EXPERIMENTAL") ||
      truthy(environment, "OPENCODE_ENABLE_EXA") ||
      truthy(environment, "OPENCODE_EXPERIMENTAL_EXA"),
    enableParallel:
      truthy(environment, "OPENCODE_ENABLE_PARALLEL") ||
      truthy(environment, "OPENCODE_EXPERIMENTAL_PARALLEL"),
    exaApiKey: environment.EXA_API_KEY,
    parallelApiKey: environment.PARALLEL_API_KEY,
  };
}

export function selectWebSearchProvider(
  _sessionKey: string,
  flags: Pick<WebSearchConfig, "enableExa" | "enableParallel"> = {
    enableExa: false,
    enableParallel: false,
  },
  override?: WebSearchProvider,
): WebSearchProvider {
  if (override === "exa" || override === "parallel") return override;
  if (flags.enableParallel) return "parallel";
  if (flags.enableExa) return "exa";
  return "parallel";
}

function validatePositiveInteger(
  value: number | undefined,
  maximum: number,
  label: string,
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new WebSearchError(
      "invalid-input",
      `${label} must be a positive integer no greater than ${maximum}`,
    );
  }
}

export function validateWebSearchInput(input: WebSearchInput): void {
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.query !== "string" ||
    input.query.trim().length === 0
  ) {
    throw new WebSearchError("invalid-input", "A non-empty search query is required");
  }
  validatePositiveInteger(input.numResults, WEBSEARCH_MAX_NUM_RESULTS, "numResults");
  validatePositiveInteger(
    input.contextMaxCharacters,
    WEBSEARCH_MAX_CONTEXT_CHARACTERS,
    "contextMaxCharacters",
  );
  if (
    input.livecrawl !== undefined &&
    input.livecrawl !== "fallback" &&
    input.livecrawl !== "preferred"
  ) {
    throw new WebSearchError(
      "invalid-input",
      "livecrawl must be fallback or preferred",
    );
  }
  if (
    input.type !== undefined &&
    input.type !== "auto" &&
    input.type !== "fast" &&
    input.type !== "deep"
  ) {
    throw new WebSearchError("invalid-input", "type must be auto, fast, or deep");
  }
}

/** @deprecated Use EXA_URL; credentials belong in the Authorization header. */
export function buildExaUrl(_apiKey: string | undefined): string {
  return EXA_URL;
}

function mapMcpError(error: McpError): WebSearchError {
  return new WebSearchError(error.code, error.message, { cause: error });
}

export function webSearchFailureMessage(error: unknown): string {
  if (!(error instanceof WebSearchError)) return "Unable to search the web";
  switch (error.code) {
    case "invalid-input":
      return `Unable to search the web: ${error.message}`;
    case "timeout":
      return "Unable to search the web: request timed out";
    case "cancelled":
      return "Unable to search the web: request cancelled";
    case "too-large":
      return "Unable to search the web: provider response exceeded 262144 bytes";
    case "status":
      return /HTTP status 429\b/.test(error.message)
        ? `Unable to search the web: provider rate limited the request; try again later${error.message.includes(": ") ? ` (${error.message.split(": ").slice(1).join(": ")})` : ""}`
        : `Unable to search the web: ${error.message}`;
    case "blocked-destination":
      return "Unable to search the web: provider endpoint was blocked";
    case "protocol":
      return `Unable to search the web: ${error.message}`;
    default:
      return "Unable to search the web";
  }
}

export async function searchWeb(
  input: WebSearchInput,
  context: WebSearchContext,
  signal?: AbortSignal,
  dependencies: WebSearchDependencies = {},
): Promise<WebSearchResult> {
  validateWebSearchInput(input);
  const config =
    dependencies.config ?? readWebSearchConfig(dependencies.environment ?? process.env);
  const provider = selectWebSearchProvider(
    context.sessionKey,
    config,
    config.provider,
  );
  const caller = dependencies.callMcp ?? callMcp;

  let result: McpCallResult;
  try {
    if (provider === "exa") {
      result = await caller(
        {
          url: EXA_URL,
          headers: config.exaApiKey
            ? { authorization: `Bearer ${config.exaApiKey}` }
            : undefined,
          tool: "web_search_exa",
          arguments: {
            query: input.query,
            type: input.type ?? "auto",
            numResults: input.numResults ?? 8,
            livecrawl: input.livecrawl ?? "fallback",
            ...(input.contextMaxCharacters === undefined
              ? {}
              : { contextMaxCharacters: input.contextMaxCharacters }),
          },
          signal,
        },
        dependencies.mcp,
      );
    } else {
      result = await caller(
        {
          url: PARALLEL_URL,
          tool: "web_search",
          arguments: {
            objective: input.query,
            search_queries: [input.query],
            session_id: context.sessionId,
          },
          headers: {
            "user-agent": context.userAgent,
            ...(config.parallelApiKey
              ? { authorization: `Bearer ${config.parallelApiKey}` }
              : {}),
          },
          signal,
        },
        dependencies.mcp,
      );
    }
  } catch (error) {
    if (error instanceof WebSearchError) throw error;
    if (error instanceof McpError) throw mapMcpError(error);
    throw new WebSearchError("network", "Search provider request failed", {
      cause: error,
    });
  }

  let text: string;
  try {
    text = formatProviderResults(provider, result, input.numResults ?? 8);
  } catch (error) {
    if (error instanceof SearchResultsError) {
      throw new WebSearchError("protocol", error.message, { cause: error });
    }
    throw error;
  }
  return {
    provider,
    text,
    status: result.status,
    responseBytes: result.responseBytes,
    redirects: result.redirects,
  };
}
