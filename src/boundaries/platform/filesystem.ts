/**
 * FileSystemBoundary - Abstraction over filesystem operations.
 *
 * Provides an injectable interface for filesystem access, enabling:
 * - Unit testing of services with mock FileSystemBoundary
 * - Boundary testing of DefaultFileSystemBoundary against real filesystem
 * - Consistent error handling via FileSystemError
 *
 * Path handling:
 * - All methods accept Path objects or strings
 * - Internally converts paths to native format using path.toNative()
 * - This enables gradual migration to Path objects while maintaining backward compatibility
 */

import { tmpdir } from "node:os";
import { Path } from "../../utils/path/path";

/** Type for paths accepted by FileSystemBoundary (Path object or string) */
export type PathLike = Path | string;

/**
 * Convert a PathLike to a native path string for node:fs operations.
 * @internal
 */
function toNativePath(pathLike: PathLike): string {
  if (pathLike instanceof Path) {
    return pathLike.toNative();
  }
  return pathLike;
}

/**
 * Directory entry returned by readdir.
 */
export interface DirEntry {
  /** Entry name (not full path) */
  readonly name: string;
  /** True if entry is a directory */
  readonly isDirectory: boolean;
  /** True if entry is a regular file */
  readonly isFile: boolean;
  /** True if entry is a symbolic link */
  readonly isSymbolicLink: boolean;
}

/**
 * What `stat` reports about a file or directory.
 */
export interface FileStat {
  /** When its content last changed. */
  readonly mtime: Date;
  /** Its size in bytes (a directory's is platform-defined). */
  readonly size: number;
}

/**
 * Options for rm operation.
 */
export interface RmOptions {
  /** Remove directories and their contents recursively (default: false) */
  readonly recursive?: boolean;
  /** Ignore errors if path doesn't exist (default: false) */
  readonly force?: boolean;
  /** Max retry count for EBUSY/ENOTEMPTY on Windows (default: 0). Only applies when recursive is true. */
  readonly maxRetries?: number;
  /** Delay in ms between retries (default: 100). Only applies when maxRetries > 0. */
  readonly retryDelay?: number;
  /** Timeout in ms. If rm doesn't complete within this time, throws FileSystemError (UNKNOWN, originalCode: ETIMEDOUT). */
  readonly timeout?: number;
}

/**
 * Error codes for filesystem operations.
 * Defined in shared/errors/service-errors (no Node dependency); re-exported here
 * so existing consumers of this module keep working.
 */
export type { FileSystemErrorCode } from "../../shared/errors/service-errors";

/**
 * Abstraction over filesystem operations.
 * Enables unit testing of services that need filesystem access.
 *
 * All paths are absolute. Paths can be Path objects or strings.
 * All text operations use UTF-8 encoding.
 * Methods throw FileSystemError on failures.
 *
 * NOTE: No exists() method - use try/catch on actual operations to avoid TOCTOU races.
 */
export interface FileSystemBoundary {
  /**
   * Read entire file as UTF-8 string.
   *
   * @param path - Absolute path to file (Path object or string)
   * @returns File contents as string
   * @throws FileSystemError with code ENOENT if file not found
   * @throws FileSystemError with code EACCES if permission denied
   * @throws FileSystemError with code EISDIR if path is a directory
   *
   * @example
   * const content = await fs.readFile('/path/to/config.json');
   * const config = JSON.parse(content);
   */
  readFile(path: PathLike): Promise<string>;

  /**
   * Write content to file. Overwrites existing file by default.
   *
   * Pass `{ exclusive: true }` for an atomic create-if-absent write (the `wx`
   * flag): it throws FileSystemError with code EEXIST when the file already
   * exists instead of overwriting. This lets callers seed a file only when it is
   * new without a separate (TOCTOU-prone) existence check.
   *
   * @param path - Absolute path to file (Path object or string)
   * @param content - String content to write (UTF-8)
   * @param options.exclusive - Fail with EEXIST if the file already exists
   * @throws FileSystemError with code ENOENT if parent directory doesn't exist
   * @throws FileSystemError with code EACCES if permission denied
   * @throws FileSystemError with code EISDIR if path is a directory
   * @throws FileSystemError with code EEXIST if exclusive and the file exists
   *
   * @example
   * await fs.writeFile('/path/to/config.json', JSON.stringify(data, null, 2));
   * await fs.writeFile('/path/to/new.txt', tpl, { exclusive: true }); // create-only
   */
  writeFile(path: PathLike, content: string, options?: { exclusive?: boolean }): Promise<void>;

  /**
   * Create directory. Creates parent directories as needed.
   * No-op if directory already exists.
   *
   * @param path - Absolute path to directory (Path object or string)
   * @throws FileSystemError with code EEXIST if path exists as a file
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example
   * await fs.mkdir('/path/to/new/directory');
   */
  mkdir(path: PathLike): Promise<void>;

  /**
   * List directory contents.
   *
   * @param path - Absolute path to directory (Path object or string)
   * @returns Array of directory entries with type information
   * @throws FileSystemError with code ENOENT if directory not found
   * @throws FileSystemError with code ENOTDIR if path is not a directory
   *
   * @example
   * const entries = await fs.readdir('/path/to/dir');
   * const subdirs = entries.filter(e => e.isDirectory);
   */
  readdir(path: PathLike): Promise<readonly DirEntry[]>;

  /**
   * Delete a file.
   *
   * @param path - Absolute path to file (Path object or string)
   * @throws FileSystemError with code ENOENT if file not found
   * @throws FileSystemError with code EISDIR if path is a directory
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example
   * await fs.unlink('/path/to/file.txt');
   */
  unlink(path: PathLike): Promise<void>;

  /**
   * Delete file or directory.
   *
   * @param path - Absolute path to file or directory (Path object or string)
   * @param options - rm options
   * @param options.recursive - If true, remove directory contents (default: false)
   * @param options.force - If true, ignore ENOENT errors (default: false)
   * @throws FileSystemError with code ENOENT if path not found (unless force: true)
   * @throws FileSystemError with code ENOTEMPTY if directory not empty (unless recursive: true)
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example Remove file
   * await fs.rm('/path/to/file.txt');
   *
   * @example Remove directory tree
   * await fs.rm('/path/to/dir', { recursive: true });
   *
   * @example Remove if exists (no error if missing)
   * await fs.rm('/path/to/maybe', { force: true });
   *
   * @example Remove empty directory only
   * await fs.rm('/path/to/empty-dir');
   */
  rm(path: PathLike, options?: RmOptions): Promise<void>;

  /**
   * Copy a file or directory tree to a new location.
   *
   * Uses native fs.cp() for performance. Symlinks are copied as symlinks.
   * Overwrites existing files at destination.
   * Creates destination parent directories if they don't exist.
   *
   * @param src - Absolute path to source file or directory (Path object or string)
   * @param dest - Absolute path to destination (Path object or string)
   * @throws FileSystemError with code ENOENT if source doesn't exist
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example Copy single file
   * await fs.copyTree('/src/config.json', '/dest/config.json');
   *
   * @example Copy directory
   * await fs.copyTree('/src/configs', '/dest/configs');
   */
  copyTree(src: PathLike, dest: PathLike): Promise<void>;

  /**
   * Make a file executable (sets mode 0o755).
   * On Windows, this is a no-op since executability is determined by file extension.
   *
   * @param path - Absolute path to file (Path object or string)
   * @throws FileSystemError with code ENOENT if file not found
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example Make script executable
   * await fs.makeExecutable('/path/to/script.sh');
   */
  makeExecutable(path: PathLike): Promise<void>;

  /**
   * Write binary content to file. Overwrites existing file.
   *
   * @param path - Absolute path to file (Path object or string)
   * @param content - Buffer content to write
   * @throws FileSystemError with code ENOENT if parent directory doesn't exist
   * @throws FileSystemError with code EACCES if permission denied
   * @throws FileSystemError with code EISDIR if path is a directory
   *
   * @example Write binary data
   * const buffer = await fetchBinaryData();
   * await fs.writeFileBuffer('/path/to/binary', buffer);
   */
  writeFileBuffer(path: PathLike, content: Buffer): Promise<void>;

  /**
   * Read binary content from file.
   *
   * @param path - Absolute path to file (Path object or string)
   * @throws FileSystemError with code ENOENT if file not found
   * @throws FileSystemError with code EACCES if permission denied
   * @throws FileSystemError with code EISDIR if path is a directory
   *
   * @example Read binary data
   * const png = await fs.readFileBuffer('/path/to/image.png');
   */
  readFileBuffer(path: PathLike): Promise<Buffer>;

  /**
   * Read up to `maxBytes` of a file, starting at byte `start`. Returns fewer
   * bytes when the file ends sooner, and an empty Buffer when `start` is at or
   * past its end — for reading what was appended to a growing file since a
   * known offset without reading all of it.
   *
   * @param path - Absolute path to file (Path object or string)
   * @param start - Byte offset to start at (>= 0)
   * @param maxBytes - Most bytes to read (>= 0)
   * @throws FileSystemError with code ENOENT if file not found
   * @throws FileSystemError with code EISDIR if path is a directory
   *
   * @example Read what was appended since the last read
   * const added = await fs.readFileRange('/path/to/log.jsonl', lastSize, 1024 * 1024);
   */
  readFileRange(path: PathLike, start: number, maxBytes: number): Promise<Buffer>;

  /**
   * Rename (move) a file or directory atomically.
   * This is the standard pattern for atomic file writes:
   * 1. Write to a temp file
   * 2. Rename temp file to target (atomic on most filesystems)
   *
   * On Windows, renaming over a file that another process holds open — even
   * a reader — fails with EPERM until the handle closes. A failure with
   * EPERM, EACCES or EBUSY is therefore retried for a few hundred
   * milliseconds before it is thrown.
   *
   * @param oldPath - Current path of the file/directory (Path object or string)
   * @param newPath - New path for the file/directory (Path object or string)
   * @throws FileSystemError with code ENOENT if oldPath doesn't exist
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example Atomic write pattern
   * await fs.writeFile('/path/to/file.tmp', content);
   * await fs.rename('/path/to/file.tmp', '/path/to/file');
   */
  rename(oldPath: PathLike, newPath: PathLike): Promise<void>;

  /**
   * Create a unique temporary directory.
   * The directory is created inside the system temp directory.
   *
   * @param prefix - Prefix string to use for the directory name
   * @returns Path to the newly created temporary directory
   * @throws FileSystemError with code EACCES if permission denied
   *
   * @example Create temp dir for initial prompt
   * const tempDir = await fs.mkdtemp('initial-prompt-');
   * // tempDir might be /tmp/initial-prompt-abc123
   */
  mkdtemp(prefix: string): Promise<Path>;

  /**
   * Resolve a path to its canonical form, following every symlink (and, on
   * Windows, junction) along it — the path git and the OS report for it.
   *
   * @param path - Absolute path to an existing file or directory (Path object or string)
   * @returns The resolved path
   * @throws FileSystemError with code ENOENT if the path does not exist
   *
   * @example
   * await fs.realpath('/var/folders/x'); // macOS: /private/var/folders/x
   */
  realpath(path: PathLike): Promise<Path>;

  /**
   * Read a file's or directory's metadata, following symlinks.
   *
   * @param path - Absolute path (Path object or string)
   * @returns Its metadata
   * @throws FileSystemError with code ENOENT if the path does not exist
   *
   * @example
   * const { mtime } = await fs.stat('/path/to/file.png');
   */
  stat(path: PathLike): Promise<FileStat>;
}

// ============================================================================
// Helper Functions
// ============================================================================

import { createRequire } from "node:module";
import * as nodeFsPromises from "node:fs/promises";
import { FileSystemError, KNOWN_FILESYSTEM_ERROR_CODES } from "../../shared/errors/service-errors";
import type { KnownFileSystemErrorCode } from "../../shared/errors/service-errors";

// In the packaged Electron main process, node:fs is asar-patched: any op on a path
// containing a *.asar treats it as a virtual directory and caches the archive fd for
// the process lifetime, so recursive rm/readdir over a workspace's node_modules opens
// and locks an embedded electron default_app.asar — which made orphaned-workspace
// cleanup fail with ENOTEMPTY in packaged builds (process.noAsar is intentionally left
// off there so the app can load its own asar). original-fs is Electron's un-patched fs,
// present ONLY in the Electron runtime; fall back to node:fs/promises everywhere else
// (Vitest, tsx-run build/install scripts, plain Node) where it does not resolve.
function resolveFsPromises(): typeof nodeFsPromises {
  try {
    return (createRequire(import.meta.url)("original-fs") as { promises: typeof nodeFsPromises })
      .promises;
  } catch {
    return nodeFsPromises;
  }
}
const fs = resolveFsPromises();
import type { Logger } from "./logging";
import { withTimeout } from "../../utils/timeout";

/**
 * Known error codes that map to FileSystemErrorCode.
 * Derived from the union's source tuple - cannot drift.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>(KNOWN_FILESYSTEM_ERROR_CODES);

function isKnownErrorCode(code: string): code is KnownFileSystemErrorCode {
  return KNOWN_ERROR_CODES.has(code);
}

/**
 * Rename codes a lingering handle produces on Windows: another process (`ch`
 * reading state.json, a virus scanner) holding the target open makes a rename
 * over it fail until that handle closes, typically within milliseconds.
 */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Waits before each rename retry: ~300ms in all. Long enough to outlast a
 * reader's open-read-close; short enough that a genuine permission error
 * still surfaces promptly.
 */
const RENAME_RETRY_DELAYS_MS: readonly number[] = [5, 10, 20, 40, 80, 150];

/**
 * SystemError info structure for fs.rm() errors.
 * Node.js rm() returns errors with ERR_FS_* codes and info.code containing POSIX code.
 */
interface SystemErrorInfo {
  readonly code?: string;
  readonly message?: string;
  readonly path?: string;
  readonly syscall?: string;
}

/**
 * Extract the POSIX error code from a Node.js error.
 * Handles both ErrnoException (regular fs errors) and SystemError (rm errors).
 *
 * @param error - The Node.js error object
 * @returns The POSIX error code (e.g., "ENOENT") or undefined
 */
function extractErrorCode(error: Error): string | undefined {
  const nodeError = error as NodeJS.ErrnoException & { info?: SystemErrorInfo };

  // First check if it's a SystemError from fs.rm() with info.code
  // These have codes like ERR_FS_EISDIR but info.code contains "EISDIR"
  if (nodeError.info?.code) {
    return nodeError.info.code;
  }

  // Otherwise use the standard error.code property
  return nodeError.code;
}

/**
 * Map a Node.js filesystem error to a FileSystemError.
 *
 * @param error - The original Node.js error
 * @param path - The filesystem path that caused the error
 * @returns A FileSystemError with mapped error code
 */
function mapError(error: unknown, path: string): FileSystemError {
  if (!(error instanceof Error)) {
    return new FileSystemError("UNKNOWN", path, String(error));
  }

  const code = extractErrorCode(error);

  if (code && isKnownErrorCode(code)) {
    return new FileSystemError(code, path, error.message, error);
  }

  // Unknown error code - preserve original code
  return new FileSystemError("UNKNOWN", path, error.message, error, code);
}

// ============================================================================
// DefaultFileSystemBoundary Implementation
// ============================================================================

/**
 * Default implementation of FileSystemBoundary using node:fs/promises.
 * Maps Node.js errors to FileSystemError for consistent error handling.
 * Accepts both Path objects and strings, converting to native format internally.
 */
export class DefaultFileSystemBoundary implements FileSystemBoundary {
  /**
   * @param io - Stands in for the OS in tests of failures it cannot be made to
   *   produce on demand: a removal that hangs, a rename Windows refuses.
   */
  constructor(
    private readonly logger: Logger,
    private readonly io: Pick<typeof nodeFsPromises, "rm" | "rename"> = fs
  ) {}

  async readFile(filePath: PathLike): Promise<string> {
    const nativePath = toNativePath(filePath);
    this.logger.scoped({ path: nativePath }).debug("Read");
    try {
      return await fs.readFile(nativePath, "utf-8");
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async writeFile(
    filePath: PathLike,
    content: string,
    options?: { exclusive?: boolean }
  ): Promise<void> {
    const nativePath = toNativePath(filePath);
    this.logger
      .scoped({ path: nativePath })
      .debug("Write", { exclusive: options?.exclusive ?? false });
    try {
      await fs.writeFile(nativePath, content, {
        encoding: "utf-8",
        ...(options?.exclusive === true && { flag: "wx" }),
      });
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async mkdir(dirPath: PathLike): Promise<void> {
    const nativePath = toNativePath(dirPath);
    this.logger.scoped({ path: nativePath }).debug("Mkdir");
    try {
      await fs.mkdir(nativePath, { recursive: true });
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async readdir(dirPath: PathLike): Promise<readonly DirEntry[]> {
    const nativePath = toNativePath(dirPath);
    try {
      const entries = await fs.readdir(nativePath, { withFileTypes: true });
      const result = entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        isSymbolicLink: entry.isSymbolicLink(),
      }));
      this.logger.scoped({ path: nativePath }).debug("Readdir", { count: result.length });
      return result;
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async unlink(filePath: PathLike): Promise<void> {
    const nativePath = toNativePath(filePath);
    this.logger.scoped({ path: nativePath }).debug("Unlink");
    try {
      await fs.unlink(nativePath);
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async rm(targetPath: PathLike, options?: RmOptions): Promise<void> {
    const nativePath = toNativePath(targetPath);
    const recursive = options?.recursive ?? false;
    const force = options?.force ?? false;
    this.logger.scoped({ path: nativePath }).debug("Rm", { recursive });
    try {
      if (recursive) {
        // Use fs.rm for recursive deletion
        // maxRetries/retryDelay handle EBUSY/ENOTEMPTY on Windows (lingering file handles)
        const rmPromise = this.io.rm(nativePath, {
          recursive,
          force,
          ...(options?.maxRetries !== undefined && { maxRetries: options.maxRetries }),
          ...(options?.retryDelay !== undefined && { retryDelay: options.retryDelay }),
        });

        if (options?.timeout !== undefined) {
          const timeout = options.timeout;
          await withTimeout(rmPromise, timeout, () =>
            Object.assign(new Error(`rm timed out after ${timeout}ms`), { code: "ETIMEDOUT" })
          );
        } else {
          await rmPromise;
        }
      } else {
        // For non-recursive: check if directory or file
        const stat = await fs.stat(nativePath);
        if (stat.isDirectory()) {
          // Use rmdir for directories - fails with ENOTEMPTY if not empty
          await fs.rmdir(nativePath);
        } else {
          // Use rm for files
          await this.io.rm(nativePath, { force });
        }
      }
    } catch (error) {
      // Handle ENOENT when force is true
      const nodeError = error as NodeJS.ErrnoException;
      if (force && nodeError.code === "ENOENT") {
        return;
      }
      throw mapError(error, nativePath);
    }
  }

  async copyTree(src: PathLike, dest: PathLike): Promise<void> {
    const nativeSrc = toNativePath(src);
    const nativeDest = toNativePath(dest);
    this.logger.debug("CopyTree", { src: nativeSrc, dest: nativeDest });
    try {
      await fs.cp(nativeSrc, nativeDest, {
        recursive: true,
        force: true,
        preserveTimestamps: true,
      });
    } catch (error) {
      throw mapError(error, nativeSrc);
    }
    this.logger.debug("CopyTree complete", { src: nativeSrc, dest: nativeDest });
  }

  async makeExecutable(filePath: PathLike): Promise<void> {
    const nativePath = toNativePath(filePath);
    // On Windows, executability is determined by file extension, not permissions
    if (process.platform === "win32") {
      return;
    }

    try {
      await fs.chmod(nativePath, 0o755);
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async writeFileBuffer(filePath: PathLike, content: Buffer): Promise<void> {
    const nativePath = toNativePath(filePath);
    this.logger.scoped({ path: nativePath }).debug("WriteBuffer", { size: content.length });
    try {
      await fs.writeFile(nativePath, content);
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async readFileBuffer(filePath: PathLike): Promise<Buffer> {
    const nativePath = toNativePath(filePath);
    this.logger.scoped({ path: nativePath }).debug("ReadBuffer");
    try {
      return await fs.readFile(nativePath);
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async readFileRange(filePath: PathLike, start: number, maxBytes: number): Promise<Buffer> {
    const nativePath = toNativePath(filePath);
    this.logger.scoped({ path: nativePath }).debug("ReadRange", { start, maxBytes });
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(nativePath, "r");
      const buffer = Buffer.alloc(maxBytes);
      let total = 0;
      while (total < maxBytes) {
        const { bytesRead } = await handle.read(buffer, total, maxBytes - total, start + total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      return buffer.subarray(0, total);
    } catch (error) {
      throw mapError(error, nativePath);
    } finally {
      await handle?.close();
    }
  }

  async rename(oldPath: PathLike, newPath: PathLike): Promise<void> {
    const nativeOldPath = toNativePath(oldPath);
    const nativeNewPath = toNativePath(newPath);
    this.logger.debug("Rename", { oldPath: nativeOldPath, newPath: nativeNewPath });
    for (let attempt = 0; ; attempt++) {
      try {
        await this.io.rename(nativeOldPath, nativeNewPath);
        return;
      } catch (error) {
        const code = error instanceof Error ? extractErrorCode(error) : undefined;
        const delay = RENAME_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || code === undefined || !TRANSIENT_RENAME_CODES.has(code)) {
          throw mapError(error, nativeOldPath);
        }
        this.logger.debug("Rename retry", { newPath: nativeNewPath, code, attempt: attempt + 1 });
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async realpath(target: PathLike): Promise<Path> {
    const nativePath = toNativePath(target);
    try {
      return new Path(await fs.realpath(nativePath));
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async stat(target: PathLike): Promise<FileStat> {
    const nativePath = toNativePath(target);
    try {
      const stats = await fs.stat(nativePath);
      return { mtime: stats.mtime, size: stats.size };
    } catch (error) {
      throw mapError(error, nativePath);
    }
  }

  async mkdtemp(prefix: string): Promise<Path> {
    this.logger.debug("Mkdtemp", { prefix });
    try {
      const tmpDir = tmpdir();
      const created = await fs.mkdtemp(`${tmpDir}/${prefix}`);
      this.logger.scoped({ path: created }).debug("Mkdtemp created");
      return new Path(created);
    } catch (error) {
      throw mapError(error, prefix);
    }
  }
}
