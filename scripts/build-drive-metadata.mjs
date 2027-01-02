import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_TIFF_BYTES = 25 * 1024 * 1024;

export function buildDriveMetadata(entries) {
  if (!Array.isArray(entries)) throw new Error("Expected an rclone lsjson listing.");
  const metadata = Object.create(null);
  for (const entry of entries) {
    if (!entry || typeof entry.Path !== "string" || typeof entry.IsDir !== "boolean" ||
        entry.Path.includes("\\") || entry.Path.split("/").some(part => !part || part === "..")) {
      throw new Error("Invalid path in Drive metadata.");
    }
    if (entry.Path.split("/").some(part => part.startsWith(".") || part === "Thumbs.db")) continue;
    if (!entry.IsDir && /\.tiff?$/i.test(entry.Path) && entry.Size > MAX_TIFF_BYTES) continue;
    if (typeof entry.ModTime !== "string" || !Number.isFinite(Date.parse(entry.ModTime))) {
      throw new Error(`Invalid Drive modification time: ${entry.Path}`);
    }
    const modifiedAt = new Date(entry.ModTime).toISOString();
    if (Object.hasOwn(metadata, entry.Path)) {
      console.warn(`Duplicate Drive path: ${entry.Path}; differing modification dates are shown as unknown.`);
      if (metadata[entry.Path] !== modifiedAt) metadata[entry.Path] = null;
    } else {
      metadata[entry.Path] = modifiedAt;
    }
  }
  return Object.fromEntries(Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error("Usage: node scripts/build-drive-metadata.mjs <rclone-listing.json>");
  const metadata = buildDriveMetadata(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
  fs.writeFileSync("drive-metadata.json", JSON.stringify(metadata, null, 2) + "\n");
  console.log(`Recorded Drive modification times for ${Object.keys(metadata).length} paths.`);
}
