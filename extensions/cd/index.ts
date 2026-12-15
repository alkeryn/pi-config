import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
	type CustomEntry,
	type ExtensionAPI,
	type ExtensionCommandContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

function resolve_dir(cwd: string, path: string) {
	if (path === "~") return homedir();
	if (path.startsWith("~/")) return resolve(homedir(), `.${path.slice(1)}`);
	return resolve(cwd, path);
}

function prepare_session(ctx: ExtensionCommandContext, target: string, source: string, preserve: boolean) {
	const current = ctx.sessionManager;

	// Pi binds tools, project trust, and the UI to the session cwd, not process.cwd().
	const storage = current instanceof SessionManager && !current.usesDefaultSessionDir()
		? current.getSessionDir() : undefined;
	const header = current.getHeader();
	if (!header) throw new Error("Missing session header.");
	// Pi may not have written the source file yet if there hasn't been a first prompt.
	const saved = existsSync(source);
	const next = SessionManager.create(target, storage, preserve
		? { parentSession: saved ? source : undefined }
		: { id: header.id });
	const file = next.getSessionFile();
	const destination = preserve ? next.getHeader() : { ...header, cwd: target };
	if (!file || !destination) throw new Error("Could not create a session for the target directory.");

	// Preserve commands fork the active branch under a new ID; moves keep the entire tree.
	const entries = preserve ? current.getBranch() : current.getEntries();
	const history = entries.map(entry => JSON.stringify(entry) + "\n").join("");
	const previous: CustomEntry = {
		type: "custom",
		customType: "cd.previous",
		data: ctx.cwd,
		id: randomUUID(),
		parentId: current.getLeafId(),
		timestamp: new Date().toISOString(),
	};
	const original = !preserve && saved ? JSON.stringify(header) + "\n" + history : undefined;
	const snapshot = JSON.stringify(destination) + "\n" + history + JSON.stringify(previous) + "\n";
	writeFileSync(file, snapshot, { flag: "wx", mode: 0o600, flush: true });
	return { source, original, file, snapshot };
}

export default function cd(pi: ExtensionAPI) {
	let cwd: string;
	pi.on("session_start", (_event, ctx) => { cwd = ctx.cwd; });

	const register = (name: string, description: string, { create = false, preserve = false } = {}) => pi.registerCommand(name, {
		description: `${description} (default: home, -: previous directory)`,
		async getArgumentCompletions(prefix) {
			if (prefix === "~") return [{ value: "~/", label: "~/" }];
			const base = prefix.slice(0, prefix.lastIndexOf("/") + 1);
			const partial = prefix.slice(base.length);
			const entries = await readdir(resolve_dir(cwd, base), { withFileTypes: true }).catch(() => []);
			return entries
				.filter(entry => entry.isDirectory() && entry.name.startsWith(partial))
				.filter(entry => partial.startsWith(".") || !entry.name.startsWith("."))
				.map(entry => ({ label: `${entry.name}/`, value: `${base}${entry.name}/` }));
		},
		async handler(args, ctx) {
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("Wait for Pi to finish before changing directories.", "warning");
				return;
			}
			let path = args.trim().replace(/^(["'])(.*)\1$/, "$2") || "~";
			if (path === "-") {
				const previous = ctx.sessionManager.getBranch().findLast(
					e => e.type === "custom" && e.customType === "cd.previous",
				);
				if (previous?.type !== "custom" || typeof previous.data !== "string") {
					ctx.ui.notify("No previous directory.", "warning");
					return;
				}
				path = previous.data;
			}

			const target = resolve_dir(ctx.cwd, path);
			let move: ReturnType<typeof prepare_session>;
			try {
				const source = ctx.sessionManager.getSessionFile();
				if (!source) throw new Error("Pi needs a saved session to switch directories. Restart without --no-session.");
				if (create) mkdirSync(target, { recursive: true });
				if (!statSync(target).isDirectory()) throw new Error(`Not a directory: ${target}`);
				accessSync(target, constants.X_OK);
				if (target === ctx.cwd) {
					ctx.ui.notify(`Already in ${target}`, "info");
					return;
				}
				move = prepare_session(ctx, target, source, preserve);
			} catch (error) {
				ctx.ui.notify(`${name}: ${error instanceof Error ? error.message : error}`, "error");
				return;
			}

			const { source, original, file, snapshot } = move;
			const result = await ctx.switchSession(file, {
				withSession: async next => {
					next.ui.notify(`Working directory: ${next.cwd}`, "info");
					if (original === undefined) return;
					try {
						// Startup may append entries; shutdown or another Pi may also update the source.
						if (next.sessionManager.getSessionFile() !== file || next.cwd !== target ||
							!readFileSync(file, "utf8").startsWith(snapshot) || readFileSync(source, "utf8") !== original) {
							next.ui.notify(`Session changed during /${name}. Kept the original: ${source}`, "warning");
							return;
						}
						unlinkSync(source);
					} catch (error) {
						next.ui.notify(`Could not remove the old session: ${error}`, "warning");
					}
				},
			});
			if (result.cancelled) {
				if (readFileSync(file, "utf8") === snapshot) unlinkSync(file);
				ctx.ui.notify("Directory change cancelled.", "info");
			}
		},
	});

	register("cd", "Move this session to another directory");
	register("cdp", "Continue in another directory and preserve the original session", { preserve: true });
	register("md", "Move this session to a directory, creating it if needed", { create: true });
	register("mdp", "Create the directory if needed and continue there, preserving the original session", { create: true, preserve: true });
}
