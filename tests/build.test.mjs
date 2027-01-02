import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildFilesManifest } from "../scripts/build-files-manifest.mjs";
import { buildDriveMetadata, MAX_TIFF_BYTES } from "../scripts/build-drive-metadata.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hoa-build-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "shared-files");
  const siteDir = path.join(root, "site");
  fs.mkdirSync(sourceDir);
  return {
    root, sourceDir, siteDir,
    r2ManifestPath: path.join(root, "r2-files.json"),
    driveMetadataPath: path.join(root, "drive-metadata.json")
  };
}

function write(root, name, content = "Fixture document") {
  const destination = path.join(root, name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
}

function r2Entry(sourceDir, name) {
  const contents = fs.readFileSync(path.join(sourceDir, name));
  const sha256 = createHash("sha256").update(contents).digest("hex");
  return { path: name, size: contents.length, sha256, objectKey: `files/${sha256}/${name}` };
}

function publishAllToR2(config) {
  const files = [];
  function visit(relative = "") {
    for (const entry of fs.readdirSync(path.join(config.sourceDir, relative), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "Thumbs.db") continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(name);
      else files.push(r2Entry(config.sourceDir, name));
    }
  }
  visit();
  fs.writeFileSync(config.r2ManifestPath, JSON.stringify({ files }, null, 2));
}

test("missing sync input fails instead of publishing an empty archive", t => {
  const { root, siteDir, r2ManifestPath } = fixture(t);
  assert.throws(() => buildFilesManifest({ sourceDir: path.join(root, "missing"), siteDir, r2ManifestPath }), /initial Drive sync/);
  assert.equal(fs.existsSync(siteDir), false);
});

test("copies encoded files and mixed-case TIFFs without inventing a Plat Maps folder", t => {
  const config = fixture(t);
  write(config.sourceDir, "ACC/Notes & #1.txt", "x".repeat(6100));
  write(config.sourceDir, "a.pdf", "%PDF fixture");
  write(config.sourceDir, "scan.TIFF");
  write(config.sourceDir, "scan.tIf");
  write(config.sourceDir, ".hidden");
  write(config.sourceDir, "Thumbs.db");
  publishAllToR2(config);
  const manifest = buildFilesManifest(config);
  assert.deepEqual(manifest[""].map(item => item.name), ["ACC", "a.pdf", "scan.tIf", "scan.TIFF"]);
  assert.equal(Object.hasOwn(manifest, "Plat Maps"), false);
  assert.equal(manifest.ACC[0].url, "https://data.westminsterhoa.com/files/ACC/Notes%20%26%20%231.txt");
  assert.equal(manifest.ACC[0].path, "ACC/Notes & #1.txt");
  assert.equal(fs.existsSync(path.join(config.siteDir, "files/ACC/Notes & #1.txt")), false);
  for (const [name, ext] of [["scan.tIf", "tif"], ["scan.TIFF", "tiff"]]) {
    const file = manifest[""].find(item => item.name === name);
    assert.equal(file.ext, ext);
    assert.equal(file.external, true);
    assert.equal(file.url, `https://data.westminsterhoa.com/files/${name}`);
  }
  const index = JSON.parse(fs.readFileSync(path.join(config.siteDir, "repo_index.json")));
  assert.equal(index.files.length, 5);
  const textChunks = index.files.filter(entry => entry.url === manifest.ACC[0].url);
  assert.equal(textChunks.length, 2);
  assert.equal(textChunks[0].text.length, 6000);
  assert.equal(textChunks[1].text.length, 100);
  assert.ok(index.files.some(entry => entry.url.endsWith("/a.pdf")));
});

test("retains a real Plat Maps folder without adding placeholder files", t => {
  const config = fixture(t);
  write(config.sourceDir, "Plat Maps/Overview.pdf");
  publishAllToR2(config);
  const manifest = buildFilesManifest(config);
  assert.equal(manifest[""].filter(item => item.path === "Plat Maps").length, 1);
  assert.deepEqual(manifest["Plat Maps"].map(item => item.name), ["Overview.pdf"]);
});

test("merges uploaded oversized documents and creates their missing parent folders", t => {
  const config = fixture(t);
  write(config.root, "r2-files.json", JSON.stringify({ files: [{
    path: "Finance/Expenses/Large & scanned.pdf",
    size: 100,
    sha256: "a".repeat(64)
  }] }));
  const manifest = buildFilesManifest(config);
  assert.ok(manifest[""].some(item => item.path === "Finance"));
  assert.ok(manifest.Finance.some(item => item.path === "Finance/Expenses"));
  assert.equal(manifest["Finance/Expenses"][0].url, "https://data.westminsterhoa.com/files/Finance/Expenses/Large%20%26%20scanned.pdf");
  assert.equal(manifest["Finance/Expenses"][0].external, true);
  assert.equal(fs.existsSync(path.join(config.siteDir, "files/.r2-files.json")), false);
});

test("uses an explicit public origin for staging manifests", t => {
  const config = fixture(t);
  write(config.sourceDir, "Notes.txt");
  publishAllToR2(config);
  const manifest = buildFilesManifest({
    ...config,
    publicOrigin: "https://westminster-hoa-data-room-staging.westminster-hoa.workers.dev"
  });
  assert.equal(
    manifest[""][0].url,
    "https://westminster-hoa-data-room-staging.westminster-hoa.workers.dev/files/Notes.txt"
  );
});

test("rejects invalid R2 paths instead of publishing broken links", t => {
  const config = fixture(t);
  const entry = { path: "../outside.pdf", size: 100, sha256: "a".repeat(64) };
  write(config.root, "r2-files.json", JSON.stringify({ files: [entry] }));
  assert.throws(() => buildFilesManifest(config), /Invalid R2 document metadata/);
  entry.path = "same.pdf";
  write(config.root, "r2-files.json", JSON.stringify({ files: [entry] }));
  assert.doesNotThrow(() => buildFilesManifest(config));
});

test("requires every temporary mirror file to be represented in R2", t => {
  const config = fixture(t);
  write(config.sourceDir, "missing.pdf");
  assert.throws(() => buildFilesManifest(config), /not present in the R2 document manifest/);
});

test("validation can explicitly build a legacy local-asset preview before migration", t => {
  const config = fixture(t);
  write(config.sourceDir, "legacy.pdf");
  const manifest = buildFilesManifest({ ...config, allowLocalAssets: true });
  assert.equal(manifest[""][0].external, false);
  assert.equal(fs.existsSync(path.join(config.siteDir, "files/legacy.pdf")), true);
});

test("rebuilding removes files deleted from the source", t => {
  const config = fixture(t);
  write(config.sourceDir, "removed.txt");
  publishAllToR2(config);
  buildFilesManifest(config);
  fs.unlinkSync(path.join(config.sourceDir, "removed.txt"));
  fs.writeFileSync(config.r2ManifestPath, '{"files":[]}');
  const manifest = buildFilesManifest(config);
  assert.equal(fs.existsSync(path.join(config.siteDir, "files/removed.txt")), false);
  assert.equal(manifest[""].some(item => item.name === "removed.txt"), false);
});

test("rejects symlinks rather than copying files outside the mirror", t => {
  const config = fixture(t);
  write(config.root, "outside.txt");
  fs.symlinkSync(path.join(config.root, "outside.txt"), path.join(config.sourceDir, "linked.txt"));
  assert.throws(() => buildFilesManifest(config), /Symbolic links.*linked\.txt/);
});

test("supports a synced repository containing only R2 documents", t => {
  const config = fixture(t);
  fs.rmSync(config.sourceDir, { recursive: true });
  write(config.root, "r2-files.json", JSON.stringify({ files: [{
    path: "Large.pdf", size: 100, sha256: "a".repeat(64)
  }] }));
  const manifest = buildFilesManifest(config);
  assert.equal(manifest[""].find(item => item.name === "Large.pdf").url, "https://data.westminsterhoa.com/files/Large.pdf");
});

test("preserves Drive file, folder, exported and R2 dates without using checkout mtimes", t => {
  const config = fixture(t);
  const modifiedAt = "2020-04-12T08:30:00.000Z";
  const listing = [
    { Path: "Finance", IsDir: true, ModTime: modifiedAt },
    { Path: "Finance/Exported sheet.xlsx", IsDir: false, ModTime: modifiedAt, Size: -1 },
    { Path: "Finance/Large.pdf", IsDir: false, ModTime: modifiedAt, Size: MAX_TIFF_BYTES + 1 },
    { Path: "Map.TiF", IsDir: false, ModTime: modifiedAt, Size: MAX_TIFF_BYTES },
    { Path: "Manual.TIFF", IsDir: false, ModTime: modifiedAt, Size: MAX_TIFF_BYTES + 1 },
    { Path: ".hidden", IsDir: false, ModTime: modifiedAt, Size: 12 }
  ];
  const metadata = buildDriveMetadata(listing);
  assert.equal(Object.hasOwn(metadata, "Manual.TIFF"), false);
  assert.equal(Object.hasOwn(metadata, ".hidden"), false);
  write(config.sourceDir, "Finance/Exported sheet.xlsx");
  write(config.sourceDir, "Map.TiF");
  write(config.sourceDir, "Unknown.txt");
  fs.writeFileSync(config.driveMetadataPath, JSON.stringify(metadata));
  fs.writeFileSync(config.r2ManifestPath, JSON.stringify({ files: [{
    path: "Finance/Large.pdf", size: 100, sha256: "a".repeat(64)
  }] }));
  publishAllToR2(config);
  const r2 = JSON.parse(fs.readFileSync(config.r2ManifestPath, "utf8"));
  r2.files.push({ path: "Finance/Large.pdf", size: 100, sha256: "a".repeat(64) });
  fs.writeFileSync(config.r2ManifestPath, JSON.stringify(r2));
  const manifest = buildFilesManifest(config);
  assert.equal(manifest[""].find(item => item.path === "Finance").modifiedAt, modifiedAt);
  assert.equal(manifest[""].find(item => item.path === "Map.TiF").modifiedAt, modifiedAt);
  assert.ok(manifest.Finance.every(item => item.modifiedAt === modifiedAt));
  assert.equal(manifest[""].find(item => item.path === "Unknown.txt").modifiedAt, null);
  const next = buildDriveMetadata([{ ...listing[1], Path: "Renamed.xlsx" }]);
  assert.deepEqual(Object.keys(next), ["Renamed.xlsx"]);
});

test("rejects malformed dates but does not guess dates for ambiguous Drive duplicates", t => {
  const entry = { Path: "file.pdf", IsDir: false, ModTime: "2020-04-12T08:30:00Z", Size: 12 };
  assert.throws(() => buildDriveMetadata({}), /rclone lsjson/);
  const warnings = [];
  t.mock.method(console, "warn", message => warnings.push(message));
  assert.equal(buildDriveMetadata([entry, entry])["file.pdf"], "2020-04-12T08:30:00.000Z");
  const ambiguous = buildDriveMetadata([entry, { ...entry, ModTime: "2021-01-01T00:00:00Z" }, entry]);
  assert.equal(ambiguous["file.pdf"], null);
  assert.ok(warnings.every(message => message.includes("Duplicate Drive path")));
  assert.throws(() => buildDriveMetadata([{ ...entry, Path: "../outside" }]), /Invalid path/);
  assert.throws(() => buildDriveMetadata([{ ...entry, ModTime: "invalid" }]), /Invalid Drive modification time/);
  const config = fixture(t);
  write(config.sourceDir, "file.pdf");
  publishAllToR2(config);
  fs.writeFileSync(config.driveMetadataPath, JSON.stringify(ambiguous));
  assert.equal(buildFilesManifest(config)[""].find(item => item.name === "file.pdf").modifiedAt, null);
  fs.writeFileSync(config.driveMetadataPath, JSON.stringify({ "file.pdf": "not a date" }));
  assert.throws(() => buildFilesManifest(config), /Invalid Drive modification metadata/);
});
