# westminster-hoa-data-room

Public document index for the Westminster at Crabapple HOA portal.
Only put documents approved for **public distribution** in the source Drive
folder. Document binaries are public R2 objects; their paths and metadata are
tracked in Git. This is not the resident directory or an archive for
confidential board records.

## Google Drive sync

The [workflow](.github/workflows/sync-drive.yml) runs daily at 08:00 UTC, when its
configuration changes on `main`, and from GitHub Actions with **Run workflow**.
The path-filtered push trigger bootstraps the first sync without looping on
document commits. It uses the existing read-only OAuth application, not a
service account.

Configure these repository Actions secrets:

- `GDRIVE_CLIENT_ID`
- `GDRIVE_CLIENT_SECRET`
- `GDRIVE_TOKEN`: the complete rclone OAuth token JSON, including its refresh token
- `GDRIVE_FOLDER_ID`
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`: credentials from an R2 token with
  **Object Read & Write** permission restricted to `westminster-hoa-data`

Also set the Actions repository variable `R2_ENDPOINT` to the S3 API endpoint
shown in your Cloudflare R2 overview (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`).
Do not put credentials in source files or commit them.

During each sync, the temporary Drive mirror lives in `shared-files/`. Do not
edit that directory manually: Drive deletions and changes replace it on the next
sync, and the workflow removes it after R2 upload and index generation. Git
retains metadata and configuration, never document binaries. Desktop metadata
is excluded. TIFFs (`.tif` and `.tiff`, case-insensitive) up to **25 MiB
(26,214,400 bytes)** are mirrored and included in R2. Oversized TIFFs remain
excluded by the Drive sync and must be handled separately.

The general mirror first removes old TIFF copies, then a size-filtered copy
restores eligible TIFFs. This also removes deleted, renamed, moved, or newly
oversized TIFFs from the next published archive. Eligible TIFFs are recopied on
each sync. Their original bytes are preserved; browsers without TIFF support
show the existing download fallback rather than an inline preview.

Every other document, regardless of size, is uploaded to R2 before the commit
and represented in `r2-files.json`. Existing historical Git commits are not
rewritten.

Export preference is `xlsx,pptx,pdf`: rclone chooses the first supported format,
so Sheets become XLSX, Slides become PPTX, and Docs become PDF. Putting PDF
first would also export Sheets and Slides as PDF.

The sync also records original Drive file and folder modification times in
`drive-metadata.json`, using the same export formats as the mirror. This metadata
is committed separately so a Git checkout or Worker rebuild cannot reset the
dates. The public manifest exposes these as `modifiedAt` (UTC ISO timestamps).
Paths no longer in Drive are removed on the next sync. Missing dates have `null`
values, never fabricated checkout times.
Malformed dates fail the sync instead of publishing misleading metadata.
Duplicate Drive paths produce a warning, preserving rclone's existing duplicate
handling; if their dates differ, the date is unknown rather than guessed.
Only paths and timestamps are retained from the listing.

## Independent Data Room Worker

This repository deploys `westminster-hoa-data-room` independently of the portal:

```sh
npm ci
npm test
npm run check
```

The build produces `dist/files_manifest.json`, extracted search records, compact
query shards, per-chunk JSON, and `r2-files.json`; it does not bundle document
binaries into `dist/files/`. File URLs
use `https://data.westminsterhoa.com/files/<encoded-relative-path>`. Native
PDF/Office text is extracted and image-only documents are OCRed. Missing input,
symlinks, invalid R2 metadata, duplicate paths, or local mirror files missing
from the R2 manifest fail the build.

Static assets serve the UI and indexes. The Worker streams every document from
the existing `westminster-hoa-data` R2 binding, preserving byte
ranges, conditional reads, HEAD requests, and existing root plat-map paths.
The `/download/` prefix adds attachment headers without changing inline preview
URLs. Browser reads use public CORS; no credentials are required or permitted
for these public documents. Only GET, HEAD, and OPTIONS are supported.

The portal fetches the manifest at runtime and reads the search index through
its `DATA_ROOM` service binding. Neither repository's build clones or deploys the
other. The portal retains redirects for old `/files/*` and index URLs.

### Deployment and cutover

The sync no longer calls a production deploy hook directly. After a changed
sync commits, it starts `.github/workflows/release-data-room.yml` with the
`drive-sync` source. That content-only path uploads an immutable production
version directly after the sync has already tested and built the archive, then
runs a production readiness check without staging or approval. Manual and code
releases continue through validation, staging, and the `production` environment
approval gate.

Create `CLOUDFLARE_API_TOKEN` in the repository's `staging` and `production`
GitHub Environments. Restrict it to the Data Room Worker and the staging R2
resource. The old `DATA_ROOM_DEPLOY_HOOK` secret is no longer required after
this workflow is active.

1. Keep Cloudflare Workers Builds disabled for this Worker. GitHub Actions is the
   authoritative release path.
2. Keep the existing R2 custom domain `data.westminsterhoa.com` and its DNS/TLS
   configuration. The checked-in Worker **route** `data.westminsterhoa.com/*`
   runs in front of it; do not replace it with a competing Worker custom domain.
   Bind `ARCHIVE` to the existing bucket, without creating or deleting objects.
3. Verify the public manifest, a small R2 file, a large R2 file, CORS, range,
   download endpoint before deploying the portal's runtime-consumer changes.
4. Run the Drive workflow manually and verify that it starts the reviewed
   release workflow when document content changes. A manual sync also verifies
   the release path without changing the archive.

Removing the new Worker route restores direct R2-domain delivery if a route
rollback is needed. Do not remove the bucket custom domain or existing objects.
Keep the prior portal deployment available until archive verification completes.

### Automatic R2 document uploads

[sync-r2.mjs](scripts/sync-r2.mjs) uploads every mirrored document to
`westminster-hoa-data/files/<sha256>/<original-relative-path>`. The metadata records their
path, byte size, SHA-256 digest, and immutable object key; no document content or credentials go into
that metadata. Uploads must all succeed before metadata and document deletions
are committed. Missing credentials or an upload failure fails the workflow.
Oversized TIFFs are excluded before this step and remain manually managed.

Uploads use immutable content-addressed keys. A changed file gets a new R2 key,
and the stable public manifest switches only after the reviewed Worker release.
Files removed from Drive disappear from the next manifest and their tracked R2
objects are deleted. Manually managed objects outside `r2-files.json` are not
touched. Review storage usage periodically to stay within R2's 10 GB free tier.

## Public search extraction

Builds generate `dist/repo_index.json` from every public Data Room file without
changing the source documents. Native PDF and Office text is extracted first;
image-only PDFs, TIFFs, JPEGs, and PNGs fall back to local OCR. The extracted
text is split into 6,000-character chunks and linked to the original public file
URL.

`search-cache.json` is committed to avoid reprocessing unchanged files. Each
record is keyed by source path and SHA-256 digest, so scheduled Google Drive
syncs extract only new or changed documents. Supported system tools are
Poppler, Tesseract, and `antiword`/fallback legacy document strings.

The build also publishes small query shards and per-chunk JSON files for low
latency retrieval. `Sync Data Room Vector Search` embeds changed chunks with
Workers AI BGE-M3 and upserts them into Vectorize; `vector-cache.json` prevents
unchanged chunks from consuming embedding allocation again. MCP search uses
semantic Vectorize results first and falls back to deterministic keyword
shards.

```sh
npm test
```

Only documents approved for public distribution belong in either store.
