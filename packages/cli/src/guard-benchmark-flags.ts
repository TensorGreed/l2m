import type { CommandFlags } from "./args";

/** `l2m guard benchmark` flags, apart from the command itself so the single-file CLI can list them without it. */
export const GUARD_BENCHMARK_FLAGS: CommandFlags = {
  values: ["profile", "suite", "split", "category", "baseline", "tolerance", "out", "junit", "endpoint"],
  booleans: ["builtin", "entities", "json", "report-only"]
};
