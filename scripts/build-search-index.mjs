import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const TEXT_EXTENSIONS = new Set([
  ".md", ".txt", ".csv", ".json", ".yml", ".yaml", ".py", ".js", ".sh", ".toml", ".xml", ".html"
]);
const CHUNK_LENGTH = 6000;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: options.encoding || "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeout || 180_000,
    ...options
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout;
}

function hashFile(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function normalizeText(text) {
  return redactCredentials(String(text || ""))
    .replace(/\0/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function redactCredentials(text) {
  return String(text || "")
    .replace(/\bAC[a-f0-9]{32}\b/gi, "[REDACTED_TWILIO_ACCOUNT_SID]")
    .replace(/\bSK[a-f0-9]{32}\b/gi, "[REDACTED_TWILIO_API_KEY]")
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, "[REDACTED_AWS_ACCESS_KEY]")
    .replace(/\bAIza[A-Za-z0-9_-]{35}\b/g, "[REDACTED_GOOGLE_API_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]");
}

function xmlText(xml) {
  return normalizeText(String(xml || "")
    .replace(/<w:tab\b[^>]*\/>/g, " ")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'"));
}

function ocrImages(files) {
  return files.map(file => run("tesseract", [file, "stdout", "-l", "eng"], { timeout: 300_000 }))
    .filter(Boolean)
    .join("\n");
}

function extractPdf(file) {
  const native = normalizeText(run("pdftotext", ["-enc", "UTF-8", "-layout", file, "-"]));
  if (native && native.replace(/\s/g, "").length >= 80) {
    return { text: native, method: "pdf-text" };
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hoa-ocr-"));
  try {
    run("pdftoppm", ["-jpeg", "-gray", "-r", "150", file, path.join(temp, "page")], {
      timeout: 600_000,
      maxBuffer: 1024
    });
    const pages = fs.readdirSync(temp)
      .filter(name => name.endsWith(".jpg"))
      .sort()
      .map(name => path.join(temp, name));
    return { text: normalizeText(ocrImages(pages)), method: "pdf-ocr" };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function extractOffice(file, extension) {
  if (extension === ".doc") {
    const extracted = normalizeText(run("antiword", [file])) ||
      normalizeText(run("strings", ["-n", "4", file]));
    return { text: extracted, method: "doc-text" };
  }
  const patterns = {
    ".docx": ["word/document.xml", "word/header*.xml", "word/footer*.xml", "word/footnotes.xml", "word/endnotes.xml"],
    ".pptx": ["ppt/slides/slide*.xml", "ppt/notesSlides/notesSlide*.xml"],
    ".xlsx": ["xl/sharedStrings.xml", "xl/worksheets/sheet*.xml"]
  }[extension];
  if (!patterns) return { text: "", method: "unsupported" };
  const xml = patterns
    .map(pattern => run("unzip", ["-p", file, pattern]))
    .filter(Boolean)
    .join("\n");
  return { text: xmlText(xml), method: `${extension.slice(1)}-text` };
}

function extractZip(file) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hoa-zip-"));
  try {
    if (run("unzip", ["-qq", file, "-d", temp]) === null) {
      return { text: "", method: "unsupported-zip" };
    }
    const text = [];
    function visit(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const child = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(child);
        else text.push(extractFile(child).text);
      }
    }
    visit(temp);
    return { text: normalizeText(text.filter(Boolean).join("\n")), method: "zip-text" };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function extractFile(file) {
  const extension = path.extname(file).toLowerCase();
  if (TEXT_EXTENSIONS.has(extension)) {
    return { text: normalizeText(fs.readFileSync(file, "utf8")), method: "plain-text" };
  }
  if (extension === ".pdf") return extractPdf(file);
  if ([".doc", ".docx", ".pptx", ".xlsx"].includes(extension)) return extractOffice(file, extension);
  if (extension === ".zip") return extractZip(file);
  if ([".jpg", ".jpeg", ".png", ".tif", ".tiff"].includes(extension)) {
    return { text: normalizeText(ocrImages([file])), method: "ocr" };
  }
  const mime = normalizeText(run("file", ["--brief", "--mime-type", file]));
  if (mime === "application/pdf") return extractPdf(file);
  if (mime.startsWith("image/")) return { text: normalizeText(ocrImages([file])), method: "ocr" };
  if (mime === "application/zip") return extractZip(file);
  if (mime.startsWith("text/") || ["application/json", "application/xml"].includes(mime)) {
    return { text: normalizeText(fs.readFileSync(file, "utf8")), method: "plain-text" };
  }
  return { text: "", method: "unsupported" };
}

function chunks(text) {
  const result = [];
  const normalized = normalizeText(text);
  for (let offset = 0; offset < normalized.length; offset += CHUNK_LENGTH) {
    result.push(normalized.slice(offset, offset + CHUNK_LENGTH));
  }
  return result.length ? result : [""];
}

function loadCache(cachePath) {
  if (!fs.existsSync(cachePath)) return { version: 3, files: {} };
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  if (cache?.version !== 3) return { version: 3, files: {} };
  if (!cache.files || typeof cache.files !== "object" || Array.isArray(cache.files)) {
    throw new Error("Invalid Data Room search cache.");
  }
  return cache;
}

function collectFiles(sourceDir) {
  const files = [];
  function visit(relative = "") {
    for (const entry of fs.readdirSync(path.join(sourceDir, relative), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "Thumbs.db") continue;
      const relPath = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(relPath);
      else if (entry.isFile()) files.push(relPath);
    }
  }
  if (fs.existsSync(sourceDir)) visit();
  return files;
}

export function buildSearchIndex({
  sourceDir,
  r2ManifestPath,
  cachePath,
  publicOrigin,
  extract = extractFile
}) {
  const cache = loadCache(cachePath);
  const next = { version: 3, files: {} };
  const sources = collectFiles(sourceDir).map(relativePath => ({
    relativePath,
    file: path.join(sourceDir, relativePath)
  }));
  const localPaths = new Set(sources.map(source => source.relativePath));
  if (fs.existsSync(r2ManifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(r2ManifestPath, "utf8"));
    for (const item of manifest.files || []) {
      if (localPaths.has(item.path)) continue;
      const url = `${new URL(publicOrigin).origin}/files/${item.path.split("/").map(encodeURIComponent).join("/")}`;
      const temporary = path.join(os.tmpdir(), `hoa-r2-${item.sha256}${path.extname(item.path)}`);
      if (!fs.existsSync(temporary) && !cache.files[item.path]?.text) {
        const downloaded = run("curl", ["-fsS", url, "-o", temporary], { timeout: 600_000 });
        if (downloaded === null) continue;
      }
      sources.push({ relativePath: item.path, file: temporary, sha256: item.sha256, temporary });
    }
  }

  const entries = [];
  try {
    for (const source of sources) {
      const sha256 = source.sha256 || hashFile(source.file);
      const cached = cache.files[source.relativePath];
      let record;
      if (cached?.sha256 === sha256 && typeof cached.text === "string") {
        record = cached;
      } else if (fs.existsSync(source.file)) {
        record = { sha256, ...extract(source.file) };
      } else {
        continue;
      }
      next.files[source.relativePath] = record;
      const url = `${new URL(publicOrigin).origin}/files/${source.relativePath.split("/").map(encodeURIComponent).join("/")}`;
      chunks(record.text).forEach((text, index, all) => entries.push({
        title: `${source.relativePath}${all.length > 1 ? ` (part ${index + 1})` : ""}`,
        url,
        text,
        source: "Data Room",
        path: source.relativePath,
        chunk: index,
        method: record.method,
        sha256
      }));
    }
  } finally {
    for (const source of sources) {
      if (source.temporary && fs.existsSync(source.temporary)) fs.rmSync(source.temporary);
    }
  }
  fs.writeFileSync(cachePath, `${JSON.stringify(next, null, 2)}\n`);
  return entries;
}
