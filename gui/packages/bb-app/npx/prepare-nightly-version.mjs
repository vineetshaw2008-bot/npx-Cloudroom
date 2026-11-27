import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const releaseFile = resolve(dirname(scriptPath), "release.json");
const semverCorePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const positiveIntegerPattern = /^[1-9]\d*$/u;

function normalizePositiveInteger(value, label) {
  if (typeof value !== "string" || !positiveIntegerPattern.test(value)) {
    throw new Error(`${label} must be a positive integer, got ${JSON.stringify(value)}.`);
  }

  return BigInt(value).toString();
}

export function deriveNightlyVersion(currentVersion, runId, runAttempt) {
  const match = semverCorePattern.exec(currentVersion);
  if (match === null) {
    throw new Error(`Invalid release version: ${currentVersion}. Expected major.minor.patch.`);
  }

  const [, major, minor, patch] = match;
  const normalizedRunId = normalizePositiveInteger(runId, "run id");
  const normalizedRunAttempt = normalizePositiveInteger(runAttempt, "attempt");

  return `${major}.${minor}.${BigInt(patch) + 1n}-nightly.${normalizedRunId}.${normalizedRunAttempt}`;
}

function parseArguments(args) {
  const values = { runId: undefined, attempt: undefined };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const separator = arg.indexOf("=");
    const name = separator === -1 ? arg : arg.slice(0, separator);
    let value;

    if (name === "--run-id" || name === "--attempt") {
      if (separator === -1) {
        index += 1;
        value = args[index];
      } else {
        value = arg.slice(separator + 1);
      }
    } else {
      throw new Error(`Unknown argument: ${arg}. Use --run-id and --attempt.`);
    }

    const key = name === "--run-id" ? "runId" : "attempt";
    if (values[key] !== undefined) {
      throw new Error(`${name} was provided more than once.`);
    }
    if (value === undefined) {
      throw new Error(`${name} requires a value.`);
    }
    values[key] = value;
  }

  return values;
}

export async function prepareNightlyVersion(options) {
  let raw;
  try {
    raw = await readFile(options.releaseFile ?? releaseFile, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${releaseFile}: ${error.message}`);
  }

  let release;
  try {
    release = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${releaseFile}: ${error.message}`);
  }

  const currentVersion = release?.version;
  if (typeof currentVersion !== "string") {
    throw new Error(`${releaseFile} must contain a string "version".`);
  }

  const runId = options.runId ?? process.env.GITHUB_RUN_ID ?? "";
  const runAttempt = options.attempt ?? process.env.GITHUB_RUN_ATTEMPT ?? "";
  return deriveNightlyVersion(currentVersion, runId, runAttempt);
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const version = await prepareNightlyVersion(args);
  process.stdout.write(`${version}\n`);
}

if (resolve(process.argv[1] ?? "") === scriptPath) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`prepare-nightly-version: ${message}`);
    process.exitCode = 1;
  });
}
