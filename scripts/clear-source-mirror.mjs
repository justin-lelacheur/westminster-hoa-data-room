import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectDirectory = fileURLToPath(new URL("../", import.meta.url));

export function clearSourceMirror(sourceDir = path.join(projectDirectory, "shared-files")) {
  const resolved = path.resolve(sourceDir);
  const expected = path.resolve(projectDirectory, "shared-files");
  if (resolved !== expected) {
    throw new Error(`Refusing to clear an unexpected source directory: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  console.log("Removed the temporary Drive mirror after R2 sync and archive build.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  clearSourceMirror();
}
