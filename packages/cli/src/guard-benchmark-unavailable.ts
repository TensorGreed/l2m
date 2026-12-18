/**
 * Stands in for guard-benchmark.ts in the single-file CLI (scripts/bundle.mjs): the benchmark needs the rule engine
 * and the workflow engine, which the download leaves out to stay small.
 */
import { write, type CliIo } from "./api";
import type { ParsedArgs } from "./args";

export const GUARD_BENCHMARK_UNAVAILABLE =
  "l2m guard benchmark is not part of the downloaded CLI. Run it from the API image (docker run ... l2m guard benchmark) or from a checkout of the repository (pnpm l2m guard benchmark).";

export async function runGuardBenchmarkCommand(_args: ParsedArgs, io: CliIo): Promise<number> {
  write(io.stderr, GUARD_BENCHMARK_UNAVAILABLE);
  return 2;
}
