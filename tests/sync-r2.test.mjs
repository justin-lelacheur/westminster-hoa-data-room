import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncR2 } from "../scripts/sync-r2.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hoa-r2-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "shared-files");
  fs.mkdirSync(path.join(sourceDir, "Finance"), { recursive: true });
  return { sourceDir, manifestPath: path.join(root, "r2-files.json") };
}

function sizedFile(sourceDir, name, size) {
  const file = path.join(sourceDir, name);
  const descriptor = fs.openSync(file, "w");
  fs.ftruncateSync(descriptor, size);
  fs.closeSync(descriptor);
  return file;
}

test("uploads every source document to R2 without deleting the temporary mirror", async t => {
  const config = fixture(t);
  const exact = sizedFile(config.sourceDir, "Finance/exact.pdf", 1024);
  const large = sizedFile(config.sourceDir, "Finance/large & scanned.pdf", 2048);
  const uploads = [];
  const files = await syncR2({
    ...config,
    remove: () => assert.fail("No removal expected"),
    upload: async file => {
      assert.equal(fs.existsSync(large), true);
      assert.equal(fs.existsSync(config.manifestPath), false);
      uploads.push(file.path);
    }
  });
  assert.deepEqual(uploads, ["Finance/exact.pdf", "Finance/large & scanned.pdf"]);
  assert.equal(fs.existsSync(exact), true);
  assert.equal(fs.existsSync(large), true);
  assert.equal(files[0].size, 1024);
  assert.match(files[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(files[0].objectKey, `files/${files[0].sha256}/Finance/exact.pdf`);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.manifestPath)), { files });
});

test("an upload failure leaves files and the previous manifest intact", async t => {
  const config = fixture(t);
  const large = sizedFile(config.sourceDir, "Finance/large.pdf", 2048);
  fs.writeFileSync(config.manifestPath, '{"files":[]}');
  await assert.rejects(syncR2({
    ...config,
    upload: async () => { throw new Error("Fixture upload failed"); },
    remove: () => {}
  }), /Fixture upload failed/);
  assert.equal(fs.existsSync(large), true);
  assert.equal(fs.readFileSync(config.manifestPath, "utf8"), '{"files":[]}');
});

test("unchanged files are not uploaded again", async t => {
  const config = fixture(t);
  sizedFile(config.sourceDir, "Finance/unchanged.pdf", 1024);
  const initial = await syncR2({
    ...config,
    upload: () => {},
    remove: () => {}
  });
  fs.writeFileSync(config.manifestPath, JSON.stringify({ files: initial }));
  await syncR2({
    ...config,
    upload: () => assert.fail("Unchanged content should not be uploaded"),
    remove: () => assert.fail("Unchanged content should not be removed")
  });
});

test("removed documents are deleted from R2 and metadata", async t => {
  const config = fixture(t);
  const previous = { path: "removed.pdf", objectKey: "files/a/removed.pdf" };
  fs.writeFileSync(config.manifestPath, JSON.stringify({ files: [previous] }));
  const removed = [];
  await syncR2({
    ...config,
    upload: async () => assert.fail("No upload expected"),
    remove: file => removed.push(file)
  });
  assert.deepEqual(removed, [previous]);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.manifestPath)), { files: [] });
});
