// NOTE: Variables copied from the parent environment into every child process.
export const ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "TERM"] as const;

// NOTE: PATH used when the parent has none.
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildSafeEnv(
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) env[name] = value;
  }
  if (!env.PATH) env.PATH = FALLBACK_PATH;
  for (const [name, value] of Object.entries(extra)) {
    if (!ENV_NAME.test(name))
      throw new Error(
        `buildSafeEnv: invalid variable name ${JSON.stringify(name)}`,
      );
    if (typeof value !== "string")
      throw new Error(`buildSafeEnv: value for ${name} must be a string`);
    if (value.includes("\0"))
      throw new Error(`buildSafeEnv: value for ${name} contains a NUL byte`);
    env[name] = value;
  }
  return env;
}
