#!/usr/bin/env node
/**
 * Applies a model profile from .pi/model-profiles.json to .pi/settings.json.
 *   npm run models                 list profiles; * marks the active one
 *   npm run models -- <profile>    apply it; new Pi sessions pick it up
 * Only model and thinking values are written. A role missing from the profile loses both and
 * uses the session's model.
 */
import { readFileSync, writeFileSync } from "node:fs";

const PROFILES = new URL("../.pi/model-profiles.json", import.meta.url);
const SETTINGS = new URL("../.pi/settings.json", import.meta.url);
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const read = (url) => JSON.parse(readFileSync(url, "utf8"));

function fail(message) {
  console.error(message);
  process.exit(1);
}

function validate(name, profile) {
  for (const [role, { model, thinking }] of Object.entries(profile)) {
    if (typeof model !== "string" || !/^[^\s/]+\/\S+$/.test(model)) fail(`${name}: ${role} needs a "provider/model" id`);
    if (!LEVELS.includes(thinking)) fail(`${name}: ${role} thinking must be one of ${LEVELS.join(", ")}`);
  }
  if (!profile.orchestrator) fail(`${name}: orchestrator is missing`);
}

/** Returns the settings with the profile's models applied; everything else is kept. */
function withProfile(settings, { orchestrator, ...roles }) {
  const next = structuredClone(settings);
  const slash = orchestrator.model.indexOf("/");
  next.defaultProvider = orchestrator.model.slice(0, slash);
  next.defaultModel = orchestrator.model.slice(slash + 1);
  next.defaultThinkingLevel = orchestrator.thinking;

  next.subagents ??= {};
  const overrides = (next.subagents.agentOverrides ??= {});
  for (const [role, override] of Object.entries(overrides)) {
    if (Object.hasOwn(roles, role)) continue;
    delete override.model;
    delete override.thinking;
    if (Object.keys(override).length === 0) delete overrides[role];
  }
  for (const [role, { model, thinking }] of Object.entries(roles)) {
    overrides[role] = { ...overrides[role], model, thinking };
  }
  return next;
}

const { profiles } = read(PROFILES);
const settings = read(SETTINGS);
for (const [name, profile] of Object.entries(profiles)) validate(name, profile);

const isActive = (profile) => JSON.stringify(withProfile(settings, profile)) === JSON.stringify(settings);
const wanted = process.argv[2];

if (!wanted) {
  for (const [name, profile] of Object.entries(profiles)) {
    console.log(`${isActive(profile) ? "*" : " "} ${name}`);
    for (const [role, { model, thinking }] of Object.entries(profile)) {
      console.log(`    ${role.padEnd(20)}${model} (${thinking})`);
    }
  }
} else if (!Object.hasOwn(profiles, wanted)) {
  fail(`Unknown profile "${wanted}". Available: ${Object.keys(profiles).join(", ")}`);
} else if (isActive(profiles[wanted])) {
  console.log(`${wanted} is already applied.`);
} else {
  writeFileSync(SETTINGS, `${JSON.stringify(withProfile(settings, profiles[wanted]), null, 2)}\n`);
  console.log(`Applied ${wanted} to .pi/settings.json. New Pi sessions pick it up.`);
}
