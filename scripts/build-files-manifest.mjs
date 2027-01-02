import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildSearchIndex } from "./build-search-index.mjs";
import { buildSearchAssets } from "./build-search-assets.mjs";

const DEFAULT_R2_BASE = "https://data.westminsterhoa.com";

export function buildFilesManifest({
  sourceDir = "shared-files", siteDir = "dist", r2ManifestPath = "r2-files.json",
  driveMetadataPath = "drive-metadata.json",
  publicOrigin = process.env.DATA_ROOM_ORIGIN || DEFAULT_R2_BASE,
  searchCachePath,
  allowLocalAssets = process.env.DATA_ROOM_ALLOW_LOCAL_ASSETS === "1"
} = {}) {
  const origin = new URL(publicOrigin).origin;
  const hasSource = fs.existsSync(sourceDir);
  if ((hasSource && !fs.lstatSync(sourceDir).isDirectory()) || (!hasSource && !fs.existsSync(r2ManifestPath))) {
    throw new Error(`Missing document directory: ${sourceDir}. Run the initial Drive sync first.`);
  }
  const manifest = Object.create(null);
  const r2ByPath = new Map();
  const copies = [];
  if (fs.existsSync(r2ManifestPath)) {
    const r2Manifest = JSON.parse(fs.readFileSync(r2ManifestPath, "utf8"));
    if (!r2Manifest || !Array.isArray(r2Manifest.files)) throw new Error("Invalid R2 document manifest.");
    for (const file of r2Manifest.files) {
      if (!file || typeof file.path !== "string" || file.path.includes("\\") ||
          file.path.split("/").some(segment => !segment || segment.startsWith(".")) ||
          !Number.isSafeInteger(file.size) || file.size <= 0 ||
          !/^[a-f0-9]{64}$/.test(file.sha256) ||
          (file.objectKey != null && file.objectKey !== `files/${file.sha256}/${file.path}`)) {
        throw new Error("Invalid R2 document metadata.");
      }
      if (r2ByPath.has(file.path)) throw new Error(`Duplicate R2 document: ${file.path}`);
      r2ByPath.set(file.path, file);
    }
  }
  let driveMetadata = Object.create(null);
  if (fs.existsSync(driveMetadataPath)) {
    driveMetadata = JSON.parse(fs.readFileSync(driveMetadataPath, "utf8"));
    if (!driveMetadata || typeof driveMetadata !== "object" || Array.isArray(driveMetadata) ||
        Object.values(driveMetadata).some(value => value !== null && (typeof value !== "string" ||
          !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value))) {
      throw new Error("Invalid Drive modification metadata.");
    }
  } else {
    console.warn("Drive modification metadata is unavailable; dates remain unknown until the next sync.");
  }

  function scanFolder(currentRelPath = "") {
    const items = [];
    for (const entry of fs.readdirSync(path.join(sourceDir, currentRelPath), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "Thumbs.db") continue;
      const relPath = currentRelPath ? `${currentRelPath}/${entry.name}` : entry.name;
      const fullSrc = path.join(sourceDir, relPath);
      if (entry.isSymbolicLink()) throw new Error(`Symbolic links are not supported: ${relPath}`);
      if (entry.isDirectory()) {
        items.push({ name: entry.name, type: "folder", path: relPath });
        scanFolder(relPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const { size } = fs.statSync(fullSrc);
        const r2File = r2ByPath.get(relPath);
        if (r2File) {
          if (r2File.size !== size) {
            throw new Error(`R2 metadata size mismatch for ${relPath}. Run the R2 sync again.`);
          }
        } else {
          if (!allowLocalAssets) {
            throw new Error(`${relPath} is not present in the R2 document manifest. Run the R2 sync before publishing.`);
          }
          const publicUrl = `${origin}/files/${relPath.split("/").map(encodeURIComponent).join("/")}`;
          items.push({
            name: entry.name,
            type: "file",
            path: relPath,
            ext: ext.slice(1) || "file",
            size,
            url: publicUrl,
            external: false
          });
          copies.push({ fullSrc, relPath });
        }
        // R2 entries are added below; local files remain only for indexing during sync.
      }
    }
    manifest[currentRelPath] = items;
  }

  if (hasSource) scanFolder();
  else manifest[""] = [];

  function ensureFolder(folder) {
    if (Object.hasOwn(manifest, folder)) return;
    const segments = folder.split("/");
    const name = segments.pop();
    const parent = segments.join("/");
    ensureFolder(parent);
    if (manifest[parent].some(item => item.name === name)) {
      throw new Error(`A file conflicts with the R2 folder: ${folder}`);
    }
    manifest[parent].push({ name, type: "folder", path: folder, external: true });
    manifest[folder] = [];
  }

  for (const file of r2ByPath.values()) {
      const parts = file.path.split("/");
      const name = parts.pop();
      const folder = parts.join("/");
      ensureFolder(folder);
      manifest[folder].push({
        name,
        type: "file",
        path: file.path,
        ext: path.extname(name).slice(1).toLowerCase() || "file",
        size: file.size,
        external: true,
        url: `${origin}/files/${file.path.split("/").map(encodeURIComponent).join("/")}`
      });
  }
  for (const items of Object.values(manifest)) {
    for (const item of items) {
      item.modifiedAt = item.path && Object.hasOwn(driveMetadata, item.path) ? driveMetadata[item.path] : null;
    }
    items.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1);
  }

  const destDir = path.join(siteDir, "files");
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const { fullSrc, relPath } of copies) {
    const fullDest = path.join(destDir, relPath);
    fs.mkdirSync(path.dirname(fullDest), { recursive: true });
    fs.copyFileSync(fullSrc, fullDest);
  }
  fs.writeFileSync(path.join(siteDir, "files_manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(
    path.join(siteDir, "r2-files.json"),
    fs.existsSync(r2ManifestPath) ? fs.readFileSync(r2ManifestPath) : '{"files":[]}\n'
  );
  const searchEntries = buildSearchIndex({
    sourceDir,
    r2ManifestPath,
    cachePath: searchCachePath || path.join(path.dirname(path.resolve(sourceDir)), "search-cache.json"),
    publicOrigin
  });
  fs.writeFileSync(path.join(siteDir, "repo_index.json"), JSON.stringify({ files: searchEntries }));
  buildSearchAssets(searchEntries, siteDir);
  console.log(`Built manifest for ${Object.keys(manifest).length} folders and ${searchEntries.length} searchable files.`);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildFilesManifest();
}
