#!/usr/bin/env node
/**
 * Runs setup or checks across the packages in this repository.
 *
 *   node scripts/packages.mjs setup [package...]   npm ci in each package
 *   node scripts/packages.mjs check [package...]   layout checks, then each `npm run check`
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function layoutProblems(name) {
  const dir = join(ROOT, name);
  const manifest = readJson(join(dir, "package.json"));
  const problems = [];

  if (manifest.name !== name) problems.push(`package name "${manifest.name}" differs from its directory`);
  if (manifest.private !== true) problems.push('package.json needs "private": true');
  if (!manifest.scripts?.check) problems.push('package.json needs a "check" script');
  for (const file of ["README.md", "CHANGELOG.md", "package-lock.json"]) {
    if (!existsSync(join(dir, file))) problems.push(`${file} is missing`);
  }

  const entries = manifest.pi?.extensions ?? [];
  if (entries.length === 0) problems.push("package.json declares no pi.extensions");
  for (const entry of entries) {
    if (!/[*!]/.test(entry) && !existsSync(join(dir, entry))) problems.push(`extension entry ${entry} does not exist`);
  }
  for (const host of HOST_PACKAGES) {
    if (manifest.dependencies?.[host]) problems.push(`${host} is supplied by Pi; move it to peerDependencies`);
  }

  const sources = (readJson(join(ROOT, ".pi/settings.json")).packages ?? []).map((p) => (typeof p === "string" ? p : p.source));
  if (!sources.includes(`../${name}`)) problems.push(`"../${name}" is not in .pi/settings.json packages`);
  if (!readFileSync(join(ROOT, "README.md"), "utf8").includes(`](${name}/README.md)`)) {
    problems.push("not listed in the root README.md table");
  }
  return problems;
}

function npm(name, args) {
  console.log(`\n== ${name}: npm ${args.join(" ")}`);
  return spawnSync("npm", args, { cwd: join(ROOT, name), stdio: "inherit" }).status === 0;
}

const [command, ...requested] = process.argv.slice(2);
if (command !== "setup" && command !== "check") {
  console.error("Usage: node scripts/packages.mjs <setup|check> [package...]");
  process.exit(2);
}

const available = readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(ROOT, entry.name, "package.json")))
  .map((entry) => entry.name);
const unknown = requested.filter((name) => !available.includes(name));
if (unknown.length > 0) {
  console.error(`Unknown package: ${unknown.join(", ")}. Available: ${available.join(", ")}`);
  process.exit(2);
}

const failed = [];
for (const name of requested.length > 0 ? requested : available) {
  if (command === "setup") {
    if (!npm(name, ["ci"])) failed.push(name);
    continue;
  }
  const problems = layoutProblems(name);
  for (const problem of problems) console.error(`${name}: ${problem}`);
  const installed = existsSync(join(ROOT, name, "node_modules"));
  if (!installed) console.error(`${name}: dependencies missing; run npm run setup -- ${name}`);
  const passed = installed && npm(name, ["run", "check"]);
  if (problems.length > 0 || !passed) failed.push(name);
}

if (failed.length > 0) {
  console.error(`\n${command} failed: ${failed.join(", ")}`);
  process.exit(1);
}
console.log(`\n${command} passed`);
