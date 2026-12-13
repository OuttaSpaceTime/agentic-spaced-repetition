/**
 * Reading a request's params: each throws an `Error` that the dispatcher turns into an error response.
 * Imports nothing of the deck: the code-only server (code-server.ts) reads its params with these too.
 */

export function str(params: Record<string, unknown>, key: string): string {
  const v = params[key];
  if (typeof v !== "string" || v === "") throw new Error(`missing parameter: ${key}`);
  return v;
}

export function optStrings(params: Record<string, unknown>, key: string): string[] | undefined {
  const v = params[key];
  if (v == null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`parameter ${key} must be an array of strings`);
  return v;
}

export function optString(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key];
  if (v == null) return undefined;
  if (typeof v !== "string") throw new Error(`parameter ${key} must be a string`);
  return v;
}

export function optBool(params: Record<string, unknown>, key: string): boolean | undefined {
  const v = params[key];
  if (v == null) return undefined;
  if (typeof v !== "boolean") throw new Error(`parameter ${key} must be a boolean`);
  return v;
}

export function optNum(params: Record<string, unknown>, key: string): number | undefined {
  const v = params[key];
  if (v == null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`parameter ${key} must be a number`);
  return v;
}
