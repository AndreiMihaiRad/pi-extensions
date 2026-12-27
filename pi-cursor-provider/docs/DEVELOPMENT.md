# Development

[Guide](README.md) · [Architecture](ARCHITECTURE.md) · [Protocol](PROTOCOL.md) · [Releases](RELEASING.md)

The package dogfoods itself: its `.pi/settings.json` loads the checkout (`".."`), so Pi sessions started in `pi-cursor-provider/` use the working tree after a restart. Releases follow [RELEASING.md](RELEASING.md).

```bash
npm ci
npm run check
HOME="$(mktemp -d)" npm run smoke:package
npm pack
```

`smoke:package` loads the extension offline in an empty `HOME` and checks registration and local proxy authentication. To check a packed archive instead of the checkout, unpack it and set `PI_SMOKE_PACKAGE_ROOT` to the unpacked `package` directory. That directory needs `@bufbuild/protobuf` available, for example by linking this checkout's `node_modules`.

Live tests send only synthetic prompts and require explicit opt in plus existing Cursor authentication:

```bash
npm run test:live -- --live cursor-grok-4.6 gpt-5.6-sol
npm run test:live -- --live --tool cursor-grok-4.6
```

`npm pack` runs the offline checks first and writes a local archive. The package is private: npm refuses to publish it, and it has no publishing configuration. Install it from a checkout or a local archive.

## Protocol schema

`proto/schema/*.proto` is extracted from a local cursor-agent installation. `proto/schema/source.json` pins the cursor-agent version, the `index.js` hash and the root types. The runtime files `proto/agent_pb.ts` and `proto/aiserver_pb.ts` are generated from that schema. Regenerating them needs only `npm ci`, because it uses the pinned `buf` and `protoc-gen-es`, and must leave no diff:

```bash
npm run proto:generate                        # rewrites proto/agent_pb.ts and proto/aiserver_pb.ts
npm run proto:generate -- /tmp/agent-proto    # or generate elsewhere to compare
npm run proto:extract -- --check              # requires the pinned cursor-agent build
```

Extraction parses the bundle without running cursor-agent. It evaluates only its protobuf descriptor modules in an isolated context and reads no credentials. To adopt a newer cursor-agent, run `npm run proto:extract -- --agent-dir <version dir> --update-pin`, regenerate, and review both diffs. The literal wire tests in `exec.test.ts` ("wire stability across schema regeneration") must keep passing: a schema change must not alter what the provider sends or how it reads Cursor's messages without a deliberate test update. The full procedure is in [PROTOCOL.md](PROTOCOL.md).
