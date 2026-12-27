/**
 * pi-compact-tools — one line per built-in tool call; output only on demand.
 *
 * Re-registers read/bash/edit/write/grep/find/ls with Pi's own definitions
 * (same description, prompt snippet, guidelines, parameters and execute), and
 * changes only renderResult: collapsed rows show the call line alone; errors
 * and the expanded view (Ctrl+O) fall back to Pi's built-in renderer.
 *
 * Based on Pi's examples/extensions/minimal-mode.ts and built-in-tool-renderer.ts.
 * Remove the package and /reload to restore the default view.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const factories = {
	read: createReadToolDefinition,
	bash: createBashToolDefinition,
	edit: createEditToolDefinition,
	write: createWriteToolDefinition,
	grep: createGrepToolDefinition,
	find: createFindToolDefinition,
	ls: createLsToolDefinition,
} as const;

type Name = keyof typeof factories;
const cache = new Map<string, any>();

function definition(name: Name, cwd: string): any {
	const key = `${name}\0${cwd}`;
	let def = cache.get(key);
	if (!def) {
		def = (factories[name] as (cwd: string) => any)(cwd);
		cache.set(key, def);
	}
	return def;
}

export default function (pi: ExtensionAPI) {
	for (const name of Object.keys(factories) as Name[]) {
		const base = definition(name, process.cwd());
		pi.registerTool({
			...base,
			async execute(toolCallId: string, params: any, signal: any, onUpdate: any, ctx: any) {
				return definition(name, ctx?.cwd ?? process.cwd()).execute(toolCallId, params, signal, onUpdate, ctx);
			},
			renderResult(result: any, options: any, theme: any, context: any) {
				if (options?.expanded || context?.isError) {
					return base.renderResult
						? base.renderResult(result, options, theme, context)
						: new Text("", 0, 0);
				}
				return new Text("", 0, 0);
			},
		});
	}
}
