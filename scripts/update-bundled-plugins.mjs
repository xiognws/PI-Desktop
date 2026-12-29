#!/usr/bin/env node
/**
 * Update bundled plugins from their GitHub sources through https://gh-proxy.com/.
 *
 * Usage:
 *   node scripts/update-bundled-plugins.mjs --all
 *   node scripts/update-bundled-plugins.mjs pi.file-manager
 *   node scripts/update-bundled-plugins.mjs --all --dry-run
 *   node scripts/update-bundled-plugins.mjs pi.file-manager --ref v0.17.0
 *
 * Every GitHub API / codeload / release request is wrapped as
 * `https://gh-proxy.com/<original https github url>` because direct GitHub
 * connections fail in some environments. The downloaded plugin replaces the
 * whole `apps/desktop/resources/plugins/<id>` directory; no stale files from
 * the previous bundled version are kept.
 */
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGINS_DIR = join(ROOT, "apps", "desktop", "resources", "plugins");
const GH_PROXY = "https://gh-proxy.com/";
const SOURCES_FILE = join(ROOT, "scripts", "bundled-plugin-sources.json");

/** Entries excluded from the whole-directory replacement. */
const EXCLUDED_ENTRIES = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);

function ghProxyUrl(url) {
  if (!/^https:\/\/(api\.)?(codeload\.)?github\.com\//.test(url)) {
    throw new Error(`Only HTTPS GitHub URLs can be wrapped with gh-proxy: ${url}`);
  }
  return `${GH_PROXY}${url}`;
}

function fail(message) {
  console.error(`update-bundled-plugins: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { all: false, dryRun: false, ref: null, ids: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") opts.all = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--ref") {
      opts.ref = argv[++i];
      if (!opts.ref) fail("--ref requires a tag or branch name");
    } else if (arg.startsWith("--")) {
      fail(`unknown option: ${arg}`);
    } else {
      opts.ids.push(arg);
    }
  }
  if (opts.all && opts.ids.length > 0) fail("--all cannot be combined with plugin ids");
  if (!opts.all && opts.ids.length === 0) fail("pass --all or one or more plugin ids");
  if (opts.ref && opts.ids.length !== 1) fail("--ref applies to exactly one plugin id");
  return opts;
}

/** Run curl with Windows Schannel revocation workaround and follow redirects. */
async function fetchBuffer(url, { headers = {} } = {}) {
  const args = [
    "--ssl-no-revoke",
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--max-time",
    "120",
    "--retry",
    "2",
  ];
  for (const [key, value] of Object.entries(headers)) {
    args.push("--header", `${key}: ${value}`);
  }
  args.push(ghProxyUrl(url));
  const result = spawnSync("curl", args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`curl failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`curl ${result.status} for ${url}: ${result.stderr.toString("utf8").trim()}`);
  }
  return result.stdout;
}

async function downloadToFile(url, file) {
  const args = [
    "--ssl-no-revoke",
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--max-time",
    "300",
    "--retry",
    "2",
    "--output",
    file,
    ghProxyUrl(url),
  ];
  const result = spawnSync("curl", args, { stdio: "inherit" });
  if (result.error) throw new Error(`curl failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`curl ${result.status} for ${url}`);
}

async function fetchJson(url) {
  const body = await fetchBuffer(url, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-desktop-plugin-updater" },
  });
  return JSON.parse(body.toString("utf8"));
}

async function resolveRef(source, ref) {
  if (ref) return { ref, version: ref.replace(/^v/, ""), commit: null };
  const tags = await fetchJson(
    `https://api.github.com/repos/${source.repo}/tags?per_page=30`,
  );
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new Error(`no tags found for ${source.repo}`);
  }
  // Prefer the highest semantic version tag; fall back to the first tag.
  const semver = (name) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(name);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? 0 : 1] : null;
  };
  const sorted = [...tags].sort((a, b) => {
    const sa = semver(a.name);
    const sb = semver(b.name);
    if (!sa || !sb) return (sa ? -1 : 0) - (sb ? -1 : 0);
    for (let i = 0; i < 3; i += 1) if (sa[i] !== sb[i]) return sb[i] - sa[i];
    return sb[3] - sa[3];
  });
  const tag = sorted[0];
  return { ref: tag.name, version: tag.name.replace(/^v/, ""), commit: tag.commit?.sha ?? null };
}

async function extractTarGz(archive, dest) {
  // MSYS tar treats `D:` as a remote host; use Windows bsdtar and validate
  // member paths before extraction to avoid path traversal.
  const bsdTar = "C:\\Windows\\System32\\tar.exe";
  const list = spawnSync(bsdTar, ["-tzf", archive], { encoding: "utf8" });
  if (list.error) throw new Error(`tar -tzf failed: ${list.error.message}`);
  if (list.status !== 0) {
    throw new Error(`tar -tzf exited with ${list.status}: ${list.stderr?.trim() ?? ""}`);
  }
  const root = resolve(dest);
  for (const name of list.stdout.split(/\r?\n/)) {
    if (!name) continue;
    const target = resolve(root, name);
    if (target !== root && !target.startsWith(root + "\\")) {
      throw new Error(`unsafe archive member: ${name}`);
    }
  }
  const result = spawnSync(bsdTar, ["-xzf", archive, "-C", dest], { stdio: "inherit" });
  if (result.error) throw new Error(`tar -xzf failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`tar -xzf exited with ${result.status}`);
}

async function extractZip(archive, dest) {
  const result = spawnSync("powershell", [
    "-NoProfile",
    "-Command",
    "Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force",
    archive,
    dest,
  ], { stdio: "inherit" });
  if (result.error) throw new Error(`Expand-Archive failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Expand-Archive exited with ${result.status}`);
}

async function singleChildDir(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return dir;
  return join(dir, entries[0].name);
}

async function findManifest(dir) {
  const direct = join(dir, "manifest.json");
  try {
    if ((await stat(direct)).isFile()) return dir;
  } catch {}
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !EXCLUDED_ENTRIES.has(entry.name)) {
      const found = await findManifest(join(dir, entry.name));
      if (found) return found;
    }
  }
  return null;
}

async function copyTree(src, dest) {
  await mkdir(dest, { recursive: true });
  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (EXCLUDED_ENTRIES.has(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

async function replaceDirectory(src, dest) {
  // Whole-directory replacement: stage the new copy beside dest, remove the
  // old bundled plugin, then rename the staged tree into place.
  const staged = `${dest}.tmp-update`;
  await rm(staged, { recursive: true, force: true });
  await copyTree(src, staged);
  await rm(dest, { recursive: true, force: true });
  await rename(staged, dest);
}


async function resolveDownload(source, ref) {
  if (source.releaseAsset) {
    const release = await fetchJson(
      `https://api.github.com/repos/${source.repo}/releases/tags/${encodeURIComponent(ref)}`,
    );
    const asset = release.assets?.find((a) => a.name === source.releaseAsset);
    if (!asset) throw new Error(`release ${ref} of ${source.repo} has no asset ${source.releaseAsset}`);
    return { url: asset.browser_download_url, ext: source.releaseAsset.endsWith(".zip") ? ".zip" : ".tar.gz" };
  }
  return {
    url: `https://codeload.github.com/${source.repo}/tar.gz/refs/tags/${encodeURIComponent(ref)}`,
    ext: ".tar.gz",
  };
}

async function updateOne(source, opts, scratchRoot) {
  const target = join(PLUGINS_DIR, source.id);
  const { ref, version, commit } = await resolveRef(source, opts.ref);
  console.log(`[${source.id}] ${source.repo} @ ${ref} (version ${version}) -> ${relative(ROOT, target)}`);
  if (opts.dryRun) return;

  const { url, ext } = await resolveDownload(source, ref);
  const work = await mkdtemp(join(scratchRoot, `${source.id.replace(/[^a-z0-9]/gi, "_")}-`));
  try {
    const archive = join(work, `plugin${ext}`);
    console.log(`[${source.id}] downloading via ${GH_PROXY}`);
    await downloadToFile(url, archive);
    const unpacked = join(work, "unpacked");
    await mkdir(unpacked, { recursive: true });
    if (ext === ".zip") await extractZip(archive, unpacked);
    else await extractTarGz(archive, unpacked);
    const root = await singleChildDir(unpacked);
    const pluginRoot = await findManifest(root);
    if (!pluginRoot) throw new Error(`no manifest.json in downloaded archive from ${url}`);
    const manifest = JSON.parse(await readFile(join(pluginRoot, "manifest.json"), "utf8"));
    if (source.expectedVersion && manifest.version !== source.expectedVersion) {
      throw new Error(
        `unexpected manifest version ${manifest.version} (expected ${source.expectedVersion})`,
      );
    }
    await replaceDirectory(pluginRoot, target);
    console.log(
      `[${source.id}] replaced with ${manifest.id ?? source.id}@${manifest.version}`
      + (commit ? ` (commit ${commit})` : ""),
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sources = JSON.parse(await readFile(SOURCES_FILE, "utf8"));
  const byId = new Map(sources.map((s) => [s.id, s]));
  const ids = opts.all ? sources.map((s) => s.id) : opts.ids;
  for (const id of ids) {
    if (!byId.has(id)) fail(`unknown plugin id: ${id}`);
  }
  // Scratch under D:/PiWorkspace/data/tmp when available, else OS temp.
  const scratchRoot = process.env.PI_DATA_TMP || join("D:\\PiWorkspace", "data", "tmp");
  await mkdir(scratchRoot, { recursive: true });
  for (const id of ids) {
    await updateOne(byId.get(id), opts, scratchRoot);
  }
}

main().catch((error) => fail(error.stack || error.message));
