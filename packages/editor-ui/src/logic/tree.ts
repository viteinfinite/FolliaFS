// The file tree: folders and files built from a `list` of the namespace,
// which only returns paths the token may read.

export interface TreeFile {
  type: "file";
  name: string;
  path: string;
  version: number;
  size: number;
}

export interface TreeFolder {
  type: "folder";
  name: string;
  /** The folder's prefix, ending in "/" ("" for the root). */
  path: string;
  children: TreeNode[];
}

export type TreeNode = TreeFile | TreeFolder;

/** Builds the tree; in each folder, subfolders first, then files, by name. */
export function buildTree(entries: { path: string; version: number; size: number }[]): TreeFolder {
  const root: TreeFolder = { type: "folder", name: "", path: "", children: [] };
  for (const entry of entries) {
    const segments = entry.path.split("/");
    let folder = root;
    for (const segment of segments.slice(0, -1)) {
      folder = childFolder(folder, segment);
    }
    const name = segments[segments.length - 1];
    folder.children.push({ type: "file", name, path: entry.path, version: entry.version, size: entry.size });
  }
  sortFolder(root);
  return root;
}

function childFolder(parent: TreeFolder, name: string): TreeFolder {
  const existing = parent.children.find((child): child is TreeFolder => child.type === "folder" && child.name === name);
  if (existing !== undefined) {
    return existing;
  }
  const folder: TreeFolder = { type: "folder", name, path: `${parent.path}${name}/`, children: [] };
  parent.children.push(folder);
  return folder;
}

function sortFolder(folder: TreeFolder): void {
  folder.children.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === "folder" ? -1 : 1;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  for (const child of folder.children) {
    if (child.type === "folder") {
      sortFolder(child);
    }
  }
}
