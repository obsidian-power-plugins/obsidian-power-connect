import { normKey } from "./core";

interface FolderTree {
	root: string;
	folders: string[];
}

interface FolderCleanupOptions {
	vaultPath: string;
	dropboxPath: string;
	remoteName: string;
	localPaths: ReadonlySet<string>;
	ignore: (relative: string) => boolean;
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** This module is called only by the desktop host. Dropbox's desktop app
 * publishes the removals. A non-recursive rmdir cannot remove a file, even
 * if one appears after the directory scan. */
export async function planDesktopFolderCleanup(options: FolderCleanupOptions) {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");
	const { homedir, platform } = await import("node:os");
	const { vaultPath, dropboxPath, remoteName, localPaths, ignore } = options;
	if (!path.isAbsolute(dropboxPath)) throw new Error("Enter the full path to the vault folder in the Dropbox desktop app.");
	const [vault, dropbox] = await Promise.all([fs.realpath(vaultPath), fs.realpath(dropboxPath)]);
	const inside = (parent: string, child: string) => {
		const relative = path.relative(parent, child);
		return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
	};
	if (vault === dropbox || inside(vault, dropbox) || inside(dropbox, vault) || normKey(path.basename(dropbox)) !== normKey(remoteName)) {
		throw new Error("Choose the Dropbox desktop copy of this vault, in a separate folder with the same name as the Dropbox sync folder.");
	}
	const infoPaths = [path.join(homedir(), ".dropbox", "info.json")];
	if (platform() === "win32") {
		for (const base of [process.env.APPDATA, process.env.LOCALAPPDATA]) {
			if (base) infoPaths.push(path.join(base, "Dropbox", "info.json"));
		}
	}
	let inDropbox = false;
	for (const infoPath of infoPaths) {
		try {
			const accounts = JSON.parse(await fs.readFile(infoPath, "utf8")) as Record<string, { path?: string } | null>;
			for (const account of Object.values(accounts)) {
				if (typeof account?.path === "string" && path.isAbsolute(account.path) && inside(await fs.realpath(account.path), dropbox)) inDropbox = true;
			}
		} catch (error) {
			if (!missing(error)) throw error;
		}
	}
	if (!inDropbox) throw new Error("Power Connect could not find this folder inside an installed Dropbox desktop account.");

	const existsInVault = async (relative: string) => {
		try {
			await fs.lstat(path.join(vault, ...relative.split("/")));
			return true;
		} catch (error) {
			if (missing(error)) return false;
			throw error;
		}
	};
	const trees: FolderTree[] = [];
	const scan = async (relative: string, inheritedMissing: boolean): Promise<string[] | null> => {
		try {
			const directory = path.join(dropbox, ...relative.split("/"));
			const absent = relative !== "" && (inheritedMissing || (!localPaths.has(normKey(relative)) && !(await existsInVault(relative))));
			const entries = await fs.readdir(directory, { withFileTypes: true });
			const children: FolderTree[] = [];
			let emptyTree = absent;
			for (const entry of entries) {
				const child = relative ? `${relative}/${entry.name}` : entry.name;
				if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.includes("\\") || ignore(child)) {
					emptyTree = false;
					continue;
				}
				const folders = await scan(child, absent);
				if (folders) children.push({ root: child, folders });
				else emptyTree = false;
			}
			if (emptyTree) return children.flatMap((tree) => tree.folders).concat(relative);
			for (const tree of children) trees.push(tree);
			return null;
		} catch (error) {
			if (missing(error) && relative) return null;
			throw error;
		}
	};
	await scan("", false);

	return {
		paths: trees.flatMap((tree) => tree.folders),
		async remove(cloudIsEmpty: (relative: string) => Promise<boolean>, canRemove: (relative: string) => boolean): Promise<string[]> {
			const removed: string[] = [];
			for (const tree of trees) {
				if (!canRemove(tree.root) || await existsInVault(tree.root) || !(await cloudIsEmpty(tree.root))) continue;
				for (const relative of tree.folders) {
					if (!canRemove(relative) || await existsInVault(relative)) continue;
					const directory = path.join(dropbox, ...relative.split("/"));
					try {
						if (await fs.realpath(directory) !== directory) continue;
						await fs.rmdir(directory);
						removed.push(relative);
					} catch (error) {
						const code = (error as NodeJS.ErrnoException).code;
						if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
					}
				}
			}
			return removed;
		},
	};
}
