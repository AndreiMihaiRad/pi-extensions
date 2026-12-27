#!/usr/bin/env node
// Extract the Cursor agent protobuf schema from a local cursor-agent installation.
//
// cursor-agent bundles protobuf-es v1 "compact" message descriptors in its webpack
// index.js. This script parses the bundle with the TypeScript compiler, evaluates
// only the generated descriptor modules and the bundled protobuf runtime inside an
// isolated vm context (no require, fs, network or process access), and writes
// deterministic .proto files for the closure of the configured roots.
//
// The CLI entry point is never executed and no credentials are read.
//
// Usage:
//   node scripts/extract-agent-proto.mjs [--agent-dir DIR] [--out DIR] [--check] [--update-pin]
//
// --agent-dir  cursor-agent version directory. Defaults to $CURSOR_AGENT_DIR, then the
//              directory of the resolved ~/.local/bin/agent symlink.
// --out        output directory (default proto/schema).
// --check      compare against existing output instead of writing; exit 1 on drift.
// --update-pin accept a different cursor-agent build and record it in source.json.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { agentDir: process.env.CURSOR_AGENT_DIR, out: join(repoRoot, "proto", "schema"), check: false, updatePin: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--agent-dir") args.agentDir = argv[++i];
    else if (arg === "--out") args.out = resolve(argv[++i]);
    else if (arg === "--check") args.check = true;
    else if (arg === "--update-pin") args.updatePin = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!args.agentDir) {
    const link = join(homedir(), ".local", "bin", "agent");
    if (!existsSync(link)) throw new Error("cursor-agent not found; pass --agent-dir or set CURSOR_AGENT_DIR");
    args.agentDir = dirname(realpathSync(link));
  }
  return args;
}

// ---------------------------------------------------------------------------
// Bundle loading

function indexModules(src) {
  const sf = ts.createSourceFile("index.js", src, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const modules = new Map();
  const services = [];
  const wanted = (key) => key.includes("/proto/dist/") || key.includes("@bufbuild+protobuf");
  let currentModule;
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node) && currentModule) {
      const typeName = node.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === "typeName");
      if (typeName && ts.isStringLiteral(typeName.initializer) && node.properties.some((p) => p.name?.getText(sf) === "methods")) {
        services.push({ module: currentModule, typeName: typeName.initializer.text, text: node.getText(sf) });
      }
    }
    if ((ts.isMethodDeclaration(node) || ts.isPropertyAssignment(node)) && node.name && ts.isStringLiteral(node.name)) {
      if (wanted(node.name.text)) {
        const text = ts.isMethodDeclaration(node)
          ? `(function(${node.parameters.map((p) => p.getText(sf)).join(",")})${node.body.getText(sf)})`
          : `(${node.initializer.getText(sf)})`;
        modules.set(node.name.text, text);
      }
      const previous = currentModule;
      currentModule = { node, sf };
      ts.forEachChild(node, visit);
      currentModule = previous;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { modules, services };
}

function createLoader(modules) {
  const context = vm.createContext({ TextEncoder, TextDecoder });
  const cache = new Map();
  const require = (key) => {
    const cached = cache.get(key);
    if (cached) return cached.exports;
    const text = modules.get(key);
    if (!text) throw new Error(`module outside the descriptor set: ${key}`);
    const module = { exports: {} };
    cache.set(key, module);
    vm.runInContext(text, context, { filename: key })(module, module.exports, require);
    return module.exports;
  };
  require.d = (exports, getters) => {
    for (const key of Object.keys(getters)) {
      if (!Object.prototype.hasOwnProperty.call(exports, key)) Object.defineProperty(exports, key, { enumerable: true, get: getters[key] });
    }
  };
  require.r = (exports) => Object.defineProperty(exports, "__esModule", { value: true });
  require.n = (m) => { const getter = m && m.__esModule ? () => m.default : () => m; require.d(getter, { a: getter }); return getter; };
  require.o = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  return { require, context };
}

function loadService(loader, services, typeName) {
  const found = services.filter((s) => s.typeName === typeName);
  if (found.length !== 1) throw new Error(`expected one ${typeName} definition, found ${found.length}`);
  const { module, text } = found[0];
  const moduleText = module.node.getText(module.sf);
  const bindings = {};
  for (const m of moduleText.matchAll(/[,{;(\s](\w+)=\w+\("([^"]+_pb\.js)"\)/g)) bindings[m[1]] = m[2];
  const used = [...new Set([...text.matchAll(/[IO]:(\w+)\.\w+/g)].map((m) => m[1]))].sort();
  for (const id of used) if (!bindings[id]) throw new Error(`unresolved binding ${id} in ${typeName}`);
  const factory = vm.runInContext(`(function(${used.join(",")}){return (${text});})`, loader.context);
  return factory(...used.map((id) => loader.require(bindings[id])));
}

// ---------------------------------------------------------------------------
// Closure

function collect(loader, modules, services, roots) {
  const exported = new Map();
  const packages = new Set();
  for (const key of [...modules.keys()].filter((k) => k.includes("/generated/")).sort()) {
    for (const value of Object.values(loader.require(key))) {
      if (typeof value === "function" && typeof value.typeName === "string") {
        exported.set(value.typeName, value);
        if (typeof value.$p === "function") packages.add(value.$p().replace(/\.$/, ""));
      }
    }
  }
  packages.add("google.protobuf");
  const service = loadService(loader, services, roots.service);
  const methods = roots.methods.map((name) => {
    const method = Object.values(service.methods).find((m) => m.name === name);
    if (!method) throw new Error(`method ${roots.service}.${name} not found`);
    return method;
  });

  const messages = new Map();
  const enums = new Map();
  const queue = methods.flatMap((m) => [m.I, m.O]);
  const visit = () => {
    while (queue.length) {
      const type = queue.pop();
      if (messages.has(type.typeName)) continue;
      messages.set(type.typeName, type);
      for (const field of type.fields.list()) {
        const target = field.kind === "map" ? field.V : field;
        if (target.kind === "message") queue.push(target.T);
        else if (target.kind === "enum") enums.set(target.T.typeName, target.T);
      }
    }
  };
  visit();
  for (const name of roots.types) if (exported.has(name)) queue.push(exported.get(name));
  visit();
  const missing = roots.types.filter((name) => !messages.has(name) && !enums.has(name));
  if (missing.length) throw new Error(`root types not found: ${missing.join(", ")}`);

  const packageOf = (typeName) => {
    const match = [...packages].filter((p) => typeName.startsWith(`${p}.`)).sort((a, b) => b.length - a.length)[0];
    if (!match) throw new Error(`unknown package for ${typeName}`);
    return match;
  };
  // Nested types need their parent message, which brings its own fields.
  for (let changed = true; changed;) {
    changed = false;
    for (const typeName of [...messages.keys(), ...enums.keys()]) {
      const pkg = packageOf(typeName);
      const parts = typeName.slice(pkg.length + 1).split(".");
      if (parts.length < 2) continue;
      const parent = `${pkg}.${parts.slice(0, -1).join(".")}`;
      if (messages.has(parent)) continue;
      if (!exported.has(parent)) throw new Error(`parent ${parent} of ${typeName} not available`);
      queue.push(exported.get(parent));
      visit();
      changed = true;
    }
  }
  return { service, methods, messages, enums, packageOf };
}

// ---------------------------------------------------------------------------
// .proto rendering

const SCALARS = {
  1: "double", 2: "float", 3: "int64", 4: "uint64", 5: "int32", 6: "fixed64", 7: "fixed32",
  8: "bool", 9: "string", 12: "bytes", 13: "uint32", 15: "sfixed32", 16: "sfixed64", 17: "sint32", 18: "sint64",
};
const WELL_KNOWN = {
  "google.protobuf.Struct": "google/protobuf/struct.proto",
  "google.protobuf.Value": "google/protobuf/struct.proto",
  "google.protobuf.ListValue": "google/protobuf/struct.proto",
  "google.protobuf.NullValue": "google/protobuf/struct.proto",
  "google.protobuf.Timestamp": "google/protobuf/timestamp.proto",
  "google.protobuf.Empty": "google/protobuf/empty.proto",
};

// protoc's default json_name: drop underscores and capitalize the following letter.
function defaultJsonName(name) {
  let out = "";
  let upper = false;
  for (const ch of name) {
    if (ch === "_") { upper = true; continue; }
    out += upper ? ch.toUpperCase() : ch;
    upper = false;
  }
  return out;
}

function scalarName(T) {
  const name = SCALARS[T];
  if (!name) throw new Error(`unsupported scalar type ${T}`);
  return name;
}

function typeRef(kind, T) {
  if (kind === "scalar") return scalarName(T);
  return `.${T.typeName}`;
}

function renderField(field, indent) {
  let type;
  let label = "";
  if (field.kind === "map") {
    type = `map<${scalarName(field.K)}, ${typeRef(field.V.kind, field.V.T)}>`;
  } else {
    type = typeRef(field.kind, field.T);
    if (field.repeated) label = "repeated ";
    else if (field.opt) label = "optional ";
  }
  const options = field.jsonName && field.jsonName !== defaultJsonName(field.name) ? ` [json_name = "${field.jsonName}"]` : "";
  return `${indent}${label}${type} ${field.name} = ${field.no}${options};`;
}

function renderEnum(enumType, localName, indent) {
  const lines = [`${indent}enum ${localName} {`];
  const numbers = enumType.values.map((v) => v.no);
  if (new Set(numbers).size !== numbers.length) lines.push(`${indent}  option allow_alias = true;`);
  for (const value of enumType.values) lines.push(`${indent}  ${value.name} = ${value.no};`);
  lines.push(`${indent}}`);
  return lines;
}

function renderMessage(type, localName, children, indent) {
  const lines = [`${indent}message ${localName} {`];
  const inner = `${indent}  `;
  const fields = type.fields.list();
  const emittedOneofs = new Set();
  for (const field of fields) {
    if (field.oneof) {
      if (emittedOneofs.has(field.oneof.name)) continue;
      emittedOneofs.add(field.oneof.name);
      lines.push(`${inner}oneof ${field.oneof.name} {`);
      for (const member of fields.filter((f) => f.oneof?.name === field.oneof.name)) lines.push(renderField(member, `${inner}  `));
      lines.push(`${inner}}`);
    } else {
      lines.push(renderField(field, inner));
    }
  }
  for (const child of children) lines.push(...child(inner));
  lines.push(`${indent}}`);
  return lines;
}

const METHOD_STREAMING = { 0: [false, false], 1: [false, true], 2: [true, false], 3: [true, true] };

function fileNameFor(pkg) {
  return `${pkg.split(".")[0]}.proto`;
}

function render(closure, header) {
  const { messages, enums, packageOf, service, methods } = closure;
  const byPackage = new Map();
  const add = (typeName, entry) => {
    const pkg = packageOf(typeName);
    if (pkg === "google.protobuf") {
      if (!WELL_KNOWN[typeName]) throw new Error(`unsupported well-known type ${typeName}`);
      return;
    }
    if (!byPackage.has(pkg)) byPackage.set(pkg, { nodes: new Map(), imports: new Set() });
    byPackage.get(pkg).nodes.set(typeName, entry);
  };
  for (const [typeName, type] of messages) add(typeName, { kind: "message", type });
  for (const [typeName, type] of enums) add(typeName, { kind: "enum", type });

  const refsOf = (type) => type.fields.list().map((f) => (f.kind === "map" ? f.V : f)).filter((t) => t.kind !== "scalar").map((t) => t.T.typeName);
  for (const [pkg, file] of byPackage) {
    const refs = [...file.nodes.values()].filter((n) => n.kind === "message").flatMap((n) => refsOf(n.type));
    if (pkg === packageOf(service.typeName)) refs.push(...methods.flatMap((m) => [m.I.typeName, m.O.typeName]));
    for (const ref of refs) {
      const refPkg = packageOf(ref);
      if (refPkg === pkg) continue;
      file.imports.add(refPkg === "google.protobuf" ? WELL_KNOWN[ref] : fileNameFor(refPkg));
    }
  }

  const files = new Map();
  for (const [pkg, file] of [...byPackage].sort(([a], [b]) => a.localeCompare(b))) {
    const names = [...file.nodes.keys()].sort();
    const childrenOf = (parent) => names.filter((n) => n.startsWith(`${parent}.`) && !n.slice(parent.length + 1).includes("."));
    const build = (typeName) => (indent) => {
      const node = file.nodes.get(typeName);
      const localName = typeName.slice(typeName.lastIndexOf(".") + 1);
      if (node.kind === "enum") return renderEnum(node.type, localName, indent);
      return renderMessage(node.type, localName, childrenOf(typeName).map(build), indent);
    };
    const lines = [...header, "", 'syntax = "proto3";', "", `package ${pkg};`, ""];
    const imports = [...file.imports].sort();
    if (imports.length) lines.push(...imports.map((i) => `import "${i}";`), "");
    if (pkg === packageOf(service.typeName)) {
      lines.push(`service ${service.typeName.slice(pkg.length + 1)} {`);
      for (const method of methods) {
        const [clientStream, serverStream] = METHOD_STREAMING[method.kind] ?? (() => { throw new Error(`unknown method kind ${method.kind}`); })();
        lines.push(`  rpc ${method.name}(${clientStream ? "stream " : ""}.${method.I.typeName}) returns (${serverStream ? "stream " : ""}.${method.O.typeName});`);
      }
      lines.push("}", "");
    }
    for (const typeName of childrenOf(pkg)) lines.push(...build(typeName)(""), "");
    files.set(fileNameFor(pkg), `${lines.join("\n").trimEnd()}\n`);
  }
  // Imports must not form a cycle; protoc rejects them.
  for (const [name, text] of files) {
    for (const m of text.matchAll(/^import "([a-z]+\.proto)";$/gm)) {
      if (files.get(m[1])?.includes(`import "${name}";`)) throw new Error(`import cycle between ${name} and ${m[1]}`);
    }
  }
  return files;
}

// ---------------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pinPath = join(repoRoot, "proto", "schema", "source.json");
  const pin = JSON.parse(readFileSync(pinPath, "utf8"));
  const indexPath = join(args.agentDir, "index.js");
  const src = readFileSync(indexPath, "utf8");
  const sha256 = createHash("sha256").update(src).digest("hex");
  const version = basename(args.agentDir);
  if (version !== pin.cursorAgentVersion || sha256 !== pin.indexJsSha256) {
    if (!args.updatePin) {
      throw new Error(`cursor-agent ${version} (index.js sha256 ${sha256}) does not match the pinned ${pin.cursorAgentVersion} (${pin.indexJsSha256}). Re-run with --update-pin to adopt it.`);
    }
    pin.cursorAgentVersion = version;
    pin.indexJsSha256 = sha256;
  }

  const { modules, services } = indexModules(src);
  const loader = createLoader(modules);
  const closure = collect(loader, modules, services, pin.roots);
  const header = [
    "// Code generated by scripts/extract-agent-proto.mjs. DO NOT EDIT.",
    `// Source: cursor-agent ${version}, index.js sha256 ${sha256}.`,
    `// Roots: ${pin.roots.service} (${pin.roots.methods.join(", ")}) and proto/schema/source.json types.`,
    "// Recovered from bundled protobuf-es descriptors: names, numbers, scalar types, labels,",
    "// oneofs, maps, enums and custom json names. Comments, reserved ranges and field",
    "// options such as packed or deprecated are not present in the bundle.",
  ];
  const files = render(closure, header);

  if (args.check) {
    const drift = [...files].filter(([name, text]) => !existsSync(join(args.out, name)) || readFileSync(join(args.out, name), "utf8") !== text);
    if (drift.length) {
      console.error(`Schema drift in ${drift.map(([name]) => name).join(", ")}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Schema up to date (${[...files.keys()].join(", ")}).`);
    return;
  }
  mkdirSync(args.out, { recursive: true });
  for (const [name, text] of files) writeFileSync(join(args.out, name), text);
  if (args.updatePin) writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`Wrote ${[...files.keys()].join(", ")}: ${closure.messages.size} messages, ${closure.enums.size} enums.`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
