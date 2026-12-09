import { normKey, pathParent } from "./core";

export const FOLDER_REMOVALS_FILE = ".powerconnect-folder-removals.json";
export const FOLDER_REMOVALS_STAGING = ".powerconnect-folder-staging";
const MAX_ENTRIES = 10000;

export interface FolderRemoval {
	path: string;
	id: string;
}

/** Keep folder instructions scoped to visible vault-relative paths. */
export function folderRemovalPath(value: unknown): string | undefined {
	if (typeof value !== "string" || value.includes("\\") || value.includes("\0")) return;
	if (value.split("/").some((part) => !part || part.startsWith("."))) return;
	return value.normalize("NFC");
}

export function decodeFolderRemovals(bytes: ArrayBuffer): FolderRemoval[] {
	const record = JSON.parse(new TextDecoder().decode(bytes)) as { version?: number; entries?: unknown };
	if (record?.version !== 1 || !Array.isArray(record.entries) || record.entries.length > MAX_ENTRIES) throw new Error("Invalid Dropbox folder removal list.");
	return record.entries.map((entry: Partial<FolderRemoval> | null) => {
		const path = folderRemovalPath(entry?.path);
		if (!path || typeof entry?.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(entry.id)) throw new Error("Invalid Dropbox folder removal entry.");
		return { path, id: entry.id };
	});
}

function outermostPaths(paths: string[]): string[] {
	const entries = new Map<string, string>();
	for (const value of paths) {
		const path = folderRemovalPath(value);
		if (path) entries.set(normKey(path), path);
	}
	return [...entries].filter(([key]) => {
		let parent = pathParent(key);
		while (parent && !entries.has(parent)) parent = pathParent(parent);
		return !parent;
	}).map(([, path]) => path);
}

/** A record applies to a tree. Keep earlier operations addressable while
 * their staged folders can still need recovery. */
export function newFolderRemovals(paths: string[], id: string): FolderRemoval[] {
	return outermostPaths(paths).map((path, index) => ({ path, id: `${id}_${index}` }));
}

export function mergeFolderRemovals(previous: FolderRemoval[], additions: FolderRemoval[]): FolderRemoval[] {
	const entries = new Map([...previous, ...additions].map((entry) => [entry.id, entry]));
	return [...entries.values()].slice(-MAX_ENTRIES);
}

export function planCloudFolderRemovals(remoteFolders: Iterable<string>, remoteFiles: Iterable<string>, localPaths: Iterable<string>, ignore: (path: string) => boolean): string[] {
	const blocked = new Set<string>();
	const blockTreeRoot = (path: string) => {
		for (let key = normKey(path); key; key = pathParent(key)) blocked.add(key);
	};
	for (const path of localPaths) blockTreeRoot(path);
	for (const path of remoteFiles) blockTreeRoot(path);
	const candidates: string[] = [];
	for (const path of remoteFolders) {
		if (!folderRemovalPath(path) || ignore(path)) blockTreeRoot(path);
		else candidates.push(path);
	}
	return outermostPaths(candidates.filter((path) => !blocked.has(normKey(path))));
}

/** Read the entire subtree before removing its directories bottom-up. A
 * non-recursive removal still protects a file arriving after the read. */
export async function emptyFolderTree(path: string, list: (path: string) => Promise<{ files: string[]; folders: string[] }>, canRemove: (path: string) => boolean): Promise<string[] | null> {
	if (!folderRemovalPath(path) || !canRemove(path)) return null;
	const { files, folders } = await list(path);
	if (files.length) return null;
	const children: string[] = [];
	for (const folder of folders) {
		if (pathParent(folder) !== path) return null;
		const tree = await emptyFolderTree(folder, list, canRemove);
		if (!tree) return null;
		children.push(...tree);
	}
	return [...children, path];
}
