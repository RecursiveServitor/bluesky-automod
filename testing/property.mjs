import { assert } from 'fast-check';

function integerEnv(name) {
  const value = process.env[name];
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(name + ' must be an integer.');
  }
  return Number(value);
}

export function check(property, defaults) {
  const numRuns = integerEnv('FC_RUNS') ?? defaults;
  if (numRuns < 1) throw new Error('FC_RUNS must be positive.');
  const seed = integerEnv('FC_SEED');
  const path = process.env.FC_PATH;
  return assert(property, {
    numRuns,
    ...(seed === undefined ? {} : { seed }),
    ...(path === undefined ? {} : { path }),
  });
}
