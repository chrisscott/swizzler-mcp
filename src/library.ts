import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SnapshotStamp, SwizzleDocument, TransferLibrary } from "./types.js";

/**
 * The app publishes here once "Share Library" is enabled. The container name comes
 * from the iCloud container id with dots replaced by tildes, which is how iCloud Drive
 * exposes an app's Documents folder on the Mac.
 */
export const DEFAULT_SNAPSHOT_PATH = join(
  homedir(),
  "Library/Mobile Documents/iCloud~com~getswizzler~app/Documents/Library.swizzle",
);

export function snapshotPath(): string {
  return resolveConfiguredPath(process.env.SWIZZLER_LIBRARY_PATH);
}

/**
 * The MCPB spec does not define what an unset optional `user_config` value becomes, so a
 * host may hand us the un-substituted `${user_config.library_path}` placeholder. Reading a
 * file by that literal name would fail in a baffling way; treat it as unset instead.
 */
export function resolveConfiguredPath(configured: string | undefined): string {
  const trimmed = configured?.trim();
  if (!trimmed || trimmed.includes("${")) return DEFAULT_SNAPSHOT_PATH;
  return trimmed;
}

/** Past this, tool results carry an explicit warning rather than a quiet age note. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** Upper bound on snapshot file size to prevent unbounded memory reads. */
export const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;

export interface Snapshot {
  library: TransferLibrary;
  stamp?: SnapshotStamp;
  /** When the app published it — the stamp if present, else the file's mtime. */
  publishedAt: Date;
  path: string;
}

export class SnapshotUnavailableError extends Error {
  constructor(readonly path: string, readonly cause: unknown) {
    super(`No Swizzler library snapshot at ${path}.`);
    this.name = "SnapshotUnavailableError";
  }
}

let cache: { path: string; mtimeMs: number; size: number; snapshot: Snapshot } | undefined;

function isTransferLibrary(value: unknown): value is TransferLibrary {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.recipes) &&
    Array.isArray(candidate.collections) &&
    Array.isArray(candidate.memberships)
  );
}

/**
 * Re-reads whenever the file changes, so a long-lived server never serves a snapshot
 * the app has since refreshed.
 */
export async function loadSnapshot(): Promise<Snapshot> {
  const path = snapshotPath();

  let mtimeMs: number;
  let size: number;
  try {
    // Also materialises the file if iCloud has evicted it to a placeholder.
    const info = await stat(path);
    if (!info.isFile()) {
      throw new Error("snapshot path is not a regular file");
    }
    if (info.size > MAX_SNAPSHOT_BYTES) {
      throw new Error(`snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes`);
    }
    mtimeMs = info.mtimeMs;
    size = info.size;
  } catch (cause) {
    throw new SnapshotUnavailableError(path, cause);
  }

  if (cache && cache.path === path && cache.mtimeMs === mtimeMs && cache.size === size) {
    return cache.snapshot;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    throw new SnapshotUnavailableError(path, cause);
  }

  if (!raw || typeof raw !== "object") {
    throw new SnapshotUnavailableError(path, new Error("document is not a JSON object"));
  }

  const document = raw as SwizzleDocument;
  if (!isTransferLibrary(document.library)) {
    throw new SnapshotUnavailableError(path, new Error("document has no valid library"));
  }

  const snapshot: Snapshot = {
    library: document.library,
    stamp: document.stamp,
    publishedAt: document.stamp?.exportedAt
      ? new Date(document.stamp.exportedAt)
      : new Date(mtimeMs),
    path,
  };

  cache = { path, mtimeMs, size, snapshot };
  return snapshot;
}

export function describeAge(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/**
 * Appended to every tool result. The snapshot only refreshes while the app runs, so a
 * silent stale answer is the main way this server can mislead — say the age out loud.
 */
export function freshnessNote(snapshot: Snapshot, now = Date.now()): string {
  const ageMs = now - snapshot.publishedAt.getTime();
  const age = describeAge(ageMs);

  if (ageMs > STALE_AFTER_MS) {
    const device = snapshot.stamp?.deviceModel ?? "another device";
    return (
      `\n\n[!] This snapshot was published ${age} (from ${device}) and may be out of date. ` +
      "Swizzler only refreshes it while the app is open — open it to publish current recipes."
    );
  }

  return `\n\nSnapshot published ${age}.`;
}
