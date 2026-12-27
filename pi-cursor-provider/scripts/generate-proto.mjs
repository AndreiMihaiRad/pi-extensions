#!/usr/bin/env node
// Generate protobuf-es TypeScript from the tracked schema in proto/schema.
//
// Uses the pinned @bufbuild/buf and @bufbuild/protoc-gen-es devDependencies, so a
// clean checkout needs only `npm ci`. Output defaults to proto/, which holds the
// runtime artifacts agent_pb.ts and aiserver_pb.ts; pass a directory to generate
// elsewhere for comparison.
//
// Usage: node scripts/generate-proto.mjs [outDir]

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(process.argv[2] ?? join(repoRoot, "proto"));
const bin = (name) => join(repoRoot, "node_modules", ".bin", name);

const template = {
  version: "v2",
  plugins: [{ local: bin("protoc-gen-es"), out: outDir, opt: ["target=ts", "import_extension=js", "ts_nocheck=true"] }],
};

mkdirSync(outDir, { recursive: true });
const result = spawnSync(
  bin("buf"),
  ["generate", join(repoRoot, "proto", "schema"), "--template", JSON.stringify(template)],
  { cwd: repoRoot, stdio: "inherit" },
);
if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
} else {
  // protoc-gen-es ends files with a blank line; keep a single trailing newline so
  // the tracked output passes `git diff --check`.
  for (const name of ["agent_pb.ts", "aiserver_pb.ts"]) {
    const path = join(outDir, name);
    writeFileSync(path, `${readFileSync(path, "utf8").trimEnd()}\n`);
  }
}
