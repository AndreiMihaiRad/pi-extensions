#!/usr/bin/env node
/**
 * Releases one package locally: changelog, version, commit and annotated tag. Never pushes.
 *
 *   node scripts/release.mjs <package> <patch|minor|major|X.Y.Z>
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function stop(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

/** Runs a command and returns its trimmed output; `show` streams the output instead. */
function run(command, args, { cwd = ROOT, show = false } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: show ? "inherit" : "pipe" });
  if (result.status !== 0) stop(`${command} ${args.join(" ")} failed\n${result.stderr ?? ""}`);
  return (result.stdout ?? "").trim();
}

function nextVersion(current, bump) {
  if (/^\d+\.\d+\.\d+$/.test(bump)) return bump;
  const [major, minor, patch] = current.split(".").map(Number);
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  return stop(`"${bump}" is not patch, minor, major or X.Y.Z`);
}

const [name, bump, ...rest] = process.argv.slice(2);
if (!name || !bump || rest.length > 0) stop("usage: npm run release -- <package> <patch|minor|major|X.Y.Z>");
if (!/^[\w-]+$/.test(name) || !existsSync(join(ROOT, name, "package.json"))) stop(`unknown package "${name}"`);

const dir = join(ROOT, name);
const version = nextVersion(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, bump);
const tag = `${name}-v${version}`;

if (run("git", ["status", "--porcelain"])) stop("commit or stash your changes first");
if (run("git", ["tag", "--list", tag])) stop(`tag ${tag} already exists`);

const changelogPath = join(dir, "CHANGELOG.md");
const changelog = readFileSync(changelogPath, "utf8");
const unreleased = changelog.match(/^## \[Unreleased\]\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
if (!unreleased?.[1].trim()) stop(`${name}/CHANGELOG.md has nothing under ## [Unreleased]`);

run("npm", ["run", "check", "--", name], { show: true });

const now = new Date();
const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
writeFileSync(changelogPath, changelog.replace("## [Unreleased]\n", `## [Unreleased]\n\n## [${version}] - ${date}\n`));
run("npm", ["version", version, "--no-git-tag-version", "--allow-same-version", "--ignore-scripts"], { cwd: dir });

run("git", ["add", "--", name]);
run("git", ["commit", "-m", `release: ${name} v${version}`]);
run("git", ["tag", "-a", tag, "-m", `${name} v${version}`]);

console.log(`\nCreated ${tag}. To publish it:\n  git push origin HEAD ${tag}`);
