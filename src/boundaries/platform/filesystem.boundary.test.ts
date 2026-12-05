// @vitest-environment node
/**
 * Boundary tests for DefaultFileSystemBoundary.
 * Tests filesystem operations against real filesystem with temp directories.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import type * as NodeFs from "node:fs/promises";

/**
 * Hoisted mock control for node:fs/promises rm and rename.
 * When an override is non-null, the mocked function delegates to it instead of the real
 * implementation. This lets the ETIMEDOUT test inject a never-resolving rm, and the rename
 * tests inject the EPERM Windows raises for a target held open, while keeping all other
 * tests on real filesystem operations.
 *
 * Outside the Electron runtime (Vitest), the boundary's original-fs require throws and
 * falls back to node:fs/promises, so mocking node:fs/promises intercepts the boundary's rm.
 */
const { rmControl, renameControl } = vi.hoisted(() => ({
  rmControl: { override: null as (() => Promise<void>) | null },
  renameControl: { override: null as (() => Promise<void> | undefined) | null },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      if (rmControl.override) return rmControl.override();
      return actual.rm(...args);
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      return renameControl.override?.() ?? actual.rename(...args);
    },
  };
});

import {
  symlink,
  writeFile as nodeWriteFile,
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  chmod,
  stat,
  lstat,
  open,
  utimes,
} from "node:fs/promises";
import { DefaultFileSystemBoundary } from "./filesystem";
import { SILENT_LOGGER } from "./logging";
import { FileSystemError } from "../../shared/errors/service-errors";
import { createTempDir } from "../../utils/testing/test-utils";

describe("DefaultFileSystemBoundary", () => {
  let fs: DefaultFileSystemBoundary;
  let tempDir: { path: string; cleanup: () => Promise<void> };

  beforeEach(async () => {
    fs = new DefaultFileSystemBoundary(SILENT_LOGGER);
    tempDir = await createTempDir();
  });

  afterEach(async () => {
    await tempDir.cleanup();
  });

  describe("readFile", () => {
    it("reads file content", async () => {
      const filePath = join(tempDir.path, "test.txt");
      await nodeWriteFile(filePath, "Hello, World!", "utf-8");

      const content = await fs.readFile(filePath);

      expect(content).toBe("Hello, World!");
    });

    it("reads UTF-8 content correctly", async () => {
      const filePath = join(tempDir.path, "unicode.txt");
      const unicodeContent = "Hello 世界 🌍";
      await nodeWriteFile(filePath, unicodeContent, "utf-8");

      const content = await fs.readFile(filePath);

      expect(content).toBe(unicodeContent);
    });

    it("throws ENOENT for non-existent file", async () => {
      const filePath = join(tempDir.path, "non-existent.txt");

      await expect(fs.readFile(filePath)).rejects.toThrow(FileSystemError);

      try {
        await fs.readFile(filePath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
        expect((error as FileSystemError).path).toBe(filePath);
      }
    });

    it("throws EISDIR when reading a directory", async () => {
      const dirPath = join(tempDir.path, "test-dir");
      await nodeMkdir(dirPath);

      await expect(fs.readFile(dirPath)).rejects.toThrow(FileSystemError);

      try {
        await fs.readFile(dirPath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("EISDIR");
        expect((error as FileSystemError).path).toBe(dirPath);
      }
    });
  });

  describe("readFileBuffer", () => {
    it("reads binary content as a Buffer", async () => {
      const filePath = join(tempDir.path, "image.bin");
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10]);
      await nodeWriteFile(filePath, bytes);

      const content = await fs.readFileBuffer(filePath);

      expect(Buffer.isBuffer(content)).toBe(true);
      expect(content.equals(bytes)).toBe(true);
    });

    it("throws FileSystemError with ENOENT for missing file", async () => {
      const filePath = join(tempDir.path, "missing.bin");

      await expect(fs.readFileBuffer(filePath)).rejects.toThrow(FileSystemError);
      try {
        await fs.readFileBuffer(filePath);
      } catch (error) {
        expect((error as FileSystemError).code).toBe("ENOENT");
      }
    });

    it("throws FileSystemError with EISDIR for directory", async () => {
      await expect(fs.readFileBuffer(tempDir.path)).rejects.toThrow(FileSystemError);
      try {
        await fs.readFileBuffer(tempDir.path);
      } catch (error) {
        expect((error as FileSystemError).code).toBe("EISDIR");
      }
    });
  });

  describe("readFileRange", () => {
    it("reads the bytes from start, up to maxBytes", async () => {
      const filePath = join(tempDir.path, "log.txt");
      await nodeWriteFile(filePath, "0123456789");

      expect((await fs.readFileRange(filePath, 3, 4)).toString()).toBe("3456");
    });

    it("returns what is left when the file ends sooner", async () => {
      const filePath = join(tempDir.path, "log.txt");
      await nodeWriteFile(filePath, "0123456789");

      expect((await fs.readFileRange(filePath, 7, 100)).toString()).toBe("789");
    });

    it("returns an empty buffer at or past the end", async () => {
      const filePath = join(tempDir.path, "log.txt");
      await nodeWriteFile(filePath, "0123456789");

      expect((await fs.readFileRange(filePath, 10, 5)).length).toBe(0);
      expect((await fs.readFileRange(filePath, 50, 5)).length).toBe(0);
    });

    it("throws FileSystemError with ENOENT for missing file", async () => {
      const filePath = join(tempDir.path, "missing.txt");

      await expect(fs.readFileRange(filePath, 0, 10)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("writeFile", () => {
    it("writes file content", async () => {
      const filePath = join(tempDir.path, "test.txt");

      await fs.writeFile(filePath, "Hello, World!");

      const content = await fs.readFile(filePath);
      expect(content).toBe("Hello, World!");
    });

    it("overwrites existing file", async () => {
      const filePath = join(tempDir.path, "test.txt");
      await nodeWriteFile(filePath, "Original content", "utf-8");

      await fs.writeFile(filePath, "New content");

      const content = await fs.readFile(filePath);
      expect(content).toBe("New content");
    });

    it("writes UTF-8 content correctly", async () => {
      const filePath = join(tempDir.path, "unicode.txt");
      const unicodeContent = "Hello 世界 🌍";

      await fs.writeFile(filePath, unicodeContent);

      const content = await fs.readFile(filePath);
      expect(content).toBe(unicodeContent);
    });

    it("throws ENOENT when parent directory does not exist", async () => {
      const filePath = join(tempDir.path, "non-existent-dir", "test.txt");

      await expect(fs.writeFile(filePath, "content")).rejects.toThrow(FileSystemError);

      try {
        await fs.writeFile(filePath, "content");
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
        expect((error as FileSystemError).path).toBe(filePath);
      }
    });

    it("throws EISDIR when path is a directory", async () => {
      const dirPath = join(tempDir.path, "test-dir");
      await nodeMkdir(dirPath);

      await expect(fs.writeFile(dirPath, "content")).rejects.toThrow(FileSystemError);

      try {
        await fs.writeFile(dirPath, "content");
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("EISDIR");
        expect((error as FileSystemError).path).toBe(dirPath);
      }
    });

    it("creates a new file when exclusive", async () => {
      const filePath = join(tempDir.path, "new.txt");

      await fs.writeFile(filePath, "seed", { exclusive: true });

      expect(await fs.readFile(filePath)).toBe("seed");
    });

    it("throws EEXIST when exclusive and the file already exists", async () => {
      const filePath = join(tempDir.path, "existing.txt");
      await nodeWriteFile(filePath, "original", "utf-8");

      await expect(fs.writeFile(filePath, "seed", { exclusive: true })).rejects.toThrow(
        FileSystemError
      );

      try {
        await fs.writeFile(filePath, "seed", { exclusive: true });
      } catch (error) {
        expect((error as FileSystemError).fsCode).toBe("EEXIST");
        expect((error as FileSystemError).path).toBe(filePath);
      }
      // The original content must be untouched.
      expect(await fs.readFile(filePath)).toBe("original");
    });
  });

  describe("mkdir", () => {
    it("creates directory", async () => {
      const dirPath = join(tempDir.path, "new-dir");

      await fs.mkdir(dirPath);

      const entries = await fs.readdir(tempDir.path);
      expect(entries.map((e) => e.name)).toContain("new-dir");
    });

    it("creates nested directories by default", async () => {
      const dirPath = join(tempDir.path, "a", "b", "c");

      await fs.mkdir(dirPath);

      const entries = await fs.readdir(join(tempDir.path, "a", "b"));
      expect(entries.map((e) => e.name)).toContain("c");
    });

    it("is no-op when directory already exists", async () => {
      const dirPath = join(tempDir.path, "existing-dir");
      await nodeMkdir(dirPath);

      // Should not throw
      await expect(fs.mkdir(dirPath)).resolves.toBeUndefined();
    });

    it("throws EEXIST when file exists at path", async () => {
      const filePath = join(tempDir.path, "file-not-dir");
      await nodeWriteFile(filePath, "content", "utf-8");

      await expect(fs.mkdir(filePath)).rejects.toThrow(FileSystemError);

      try {
        await fs.mkdir(filePath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("EEXIST");
        expect((error as FileSystemError).path).toBe(filePath);
      }
    });
  });

  describe("readdir", () => {
    it("lists directory contents", async () => {
      const filePath = join(tempDir.path, "file.txt");
      const dirPath = join(tempDir.path, "subdir");
      await nodeWriteFile(filePath, "content", "utf-8");
      await nodeMkdir(dirPath);

      const entries = await fs.readdir(tempDir.path);

      const names = entries.map((e) => e.name);
      expect(names).toContain("file.txt");
      expect(names).toContain("subdir");
    });

    it("returns correct type information for files", async () => {
      const filePath = join(tempDir.path, "file.txt");
      await nodeWriteFile(filePath, "content", "utf-8");

      const entries = await fs.readdir(tempDir.path);
      const fileEntry = entries.find((e) => e.name === "file.txt");

      expect(fileEntry).toBeDefined();
      expect(fileEntry?.isFile).toBe(true);
      expect(fileEntry?.isDirectory).toBe(false);
      expect(fileEntry?.isSymbolicLink).toBe(false);
    });

    it("returns correct type information for directories", async () => {
      const dirPath = join(tempDir.path, "subdir");
      await nodeMkdir(dirPath);

      const entries = await fs.readdir(tempDir.path);
      const dirEntry = entries.find((e) => e.name === "subdir");

      expect(dirEntry).toBeDefined();
      expect(dirEntry?.isFile).toBe(false);
      expect(dirEntry?.isDirectory).toBe(true);
      expect(dirEntry?.isSymbolicLink).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "returns correct type information for symlinks",
      async () => {
        const filePath = join(tempDir.path, "file.txt");
        const symlinkPath = join(tempDir.path, "link");
        await nodeWriteFile(filePath, "content", "utf-8");
        await symlink(filePath, symlinkPath);

        const entries = await fs.readdir(tempDir.path);
        const linkEntry = entries.find((e) => e.name === "link");

        expect(linkEntry).toBeDefined();
        expect(linkEntry?.isSymbolicLink).toBe(true);
      }
    );

    it("returns empty array for empty directory", async () => {
      const dirPath = join(tempDir.path, "empty");
      await nodeMkdir(dirPath);

      const entries = await fs.readdir(dirPath);

      expect(entries).toEqual([]);
    });

    it("throws ENOENT for non-existent directory", async () => {
      const dirPath = join(tempDir.path, "non-existent");

      await expect(fs.readdir(dirPath)).rejects.toThrow(FileSystemError);

      try {
        await fs.readdir(dirPath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
        expect((error as FileSystemError).path).toBe(dirPath);
      }
    });

    it("throws ENOTDIR when path is a file", async () => {
      const filePath = join(tempDir.path, "file.txt");
      await nodeWriteFile(filePath, "content", "utf-8");

      await expect(fs.readdir(filePath)).rejects.toThrow(FileSystemError);

      try {
        await fs.readdir(filePath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOTDIR");
        expect((error as FileSystemError).path).toBe(filePath);
      }
    });
  });

  describe("unlink", () => {
    it("deletes file", async () => {
      const filePath = join(tempDir.path, "file.txt");
      await nodeWriteFile(filePath, "content", "utf-8");

      await fs.unlink(filePath);

      await expect(fs.readFile(filePath)).rejects.toThrow();
    });

    it("throws ENOENT for non-existent file", async () => {
      const filePath = join(tempDir.path, "non-existent.txt");

      await expect(fs.unlink(filePath)).rejects.toThrow(FileSystemError);

      try {
        await fs.unlink(filePath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
        expect((error as FileSystemError).path).toBe(filePath);
      }
    });

    // POSIX lets unlink() of a directory fail with either EISDIR or EPERM.
    // Linux picks EISDIR, macOS picks EPERM.
    it.skipIf(process.platform === "win32")(
      "throws EISDIR/EPERM when path is a directory",
      async () => {
        const dirPath = join(tempDir.path, "subdir");
        await nodeMkdir(dirPath);

        await expect(fs.unlink(dirPath)).rejects.toThrow(FileSystemError);

        const expectedCode = process.platform === "darwin" ? "EPERM" : "EISDIR";

        try {
          await fs.unlink(dirPath);
        } catch (error) {
          expect(error).toBeInstanceOf(FileSystemError);
          expect((error as FileSystemError).fsCode).toBe(expectedCode);
          expect((error as FileSystemError).path).toBe(dirPath);
        }
      }
    );
  });

  describe("rm", () => {
    it("deletes file", async () => {
      const filePath = join(tempDir.path, "file.txt");
      await nodeWriteFile(filePath, "content", "utf-8");

      await fs.rm(filePath);

      await expect(fs.readFile(filePath)).rejects.toThrow();
    });

    it("removes empty directory without recursive flag", async () => {
      const dirPath = join(tempDir.path, "empty-dir");
      await nodeMkdir(dirPath);

      await fs.rm(dirPath);

      await expect(fs.readdir(dirPath)).rejects.toThrow();
    });

    it("throws ENOTEMPTY for non-empty directory without recursive flag", async () => {
      const dirPath = join(tempDir.path, "non-empty-dir");
      await nodeMkdir(dirPath);
      await nodeWriteFile(join(dirPath, "file.txt"), "content", "utf-8");

      await expect(fs.rm(dirPath)).rejects.toThrow(FileSystemError);

      try {
        await fs.rm(dirPath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOTEMPTY");
        expect((error as FileSystemError).path).toBe(dirPath);
      }
    });

    it("deletes empty directory with recursive option", async () => {
      const dirPath = join(tempDir.path, "empty-dir");
      await nodeMkdir(dirPath);

      await fs.rm(dirPath, { recursive: true });

      await expect(fs.readdir(dirPath)).rejects.toThrow();
    });

    it("deletes directory tree with recursive option", async () => {
      const dirPath = join(tempDir.path, "parent");
      const subDirPath = join(dirPath, "child");
      const filePath = join(subDirPath, "file.txt");
      await nodeMkdir(subDirPath, { recursive: true });
      await nodeWriteFile(filePath, "content", "utf-8");

      await fs.rm(dirPath, { recursive: true });

      await expect(fs.readdir(dirPath)).rejects.toThrow();
    });

    it("throws ENOENT for non-existent path", async () => {
      const path = join(tempDir.path, "non-existent");

      await expect(fs.rm(path)).rejects.toThrow(FileSystemError);

      try {
        await fs.rm(path);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
        expect((error as FileSystemError).path).toBe(path);
      }
    });

    it("does not throw with force option for non-existent path", async () => {
      const path = join(tempDir.path, "non-existent");

      await expect(fs.rm(path, { force: true })).resolves.toBeUndefined();
    });

    it("force option ignores ENOENT but still removes existing", async () => {
      const filePath = join(tempDir.path, "file.txt");
      await nodeWriteFile(filePath, "content", "utf-8");

      await fs.rm(filePath, { force: true });

      await expect(fs.readFile(filePath)).rejects.toThrow();
    });

    it("recursive and force together", async () => {
      const dirPath = join(tempDir.path, "parent");
      const filePath = join(dirPath, "file.txt");
      await nodeMkdir(dirPath);
      await nodeWriteFile(filePath, "content", "utf-8");

      await fs.rm(dirPath, { recursive: true, force: true });

      await expect(fs.readdir(dirPath)).rejects.toThrow();
    });

    it("recursively removes a tree containing a *.asar file (orphan-cleanup regression)", async () => {
      // A workspace's installed electron leaves .../dist/resources/default_app.asar.
      // In the packaged app, node:fs is asar-patched and treats that file as a virtual
      // directory, so recursive rm leaves it behind and rmdir fails with ENOTEMPTY.
      // The boundary uses original-fs to avoid asar handling; this asserts the .asar
      // file is treated as a plain file and the whole tree is removed.
      const resourcesDir = join(tempDir.path, "electron", "dist", "resources");
      const asarPath = join(resourcesDir, "default_app.asar");
      await nodeMkdir(resourcesDir, { recursive: true });
      await nodeWriteFile(asarPath, "not a real asar", "utf-8");

      await fs.rm(join(tempDir.path, "electron"), { recursive: true, force: true });

      await expect(fs.readdir(join(tempDir.path, "electron"))).rejects.toThrow();
    });

    it("rm with timeout succeeds when operation completes within timeout", async () => {
      const dirPath = join(tempDir.path, "timeout-success");
      await nodeMkdir(dirPath);
      await nodeWriteFile(join(dirPath, "file.txt"), "content", "utf-8");

      await fs.rm(dirPath, { recursive: true, force: true, timeout: 5000 });

      await expect(fs.readdir(dirPath)).rejects.toThrow();
    });

    it("rm with timeout throws ETIMEDOUT when operation exceeds timeout", async () => {
      vi.useFakeTimers();
      // Override node:fs/promises rm to return a never-resolving promise
      rmControl.override = () => new Promise<void>(() => {});

      try {
        const dirPath = join(tempDir.path, "timeout-hang");

        const rmPromise = fs.rm(dirPath, { recursive: true, timeout: 100 });

        // Attach rejection handler BEFORE advancing timers to avoid unhandled rejection
        const resultPromise = rmPromise.catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(100);

        const error = await resultPromise;
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("UNKNOWN");
        expect((error as FileSystemError).originalCode).toBe("ETIMEDOUT");
      } finally {
        rmControl.override = null;
        vi.useRealTimers();
      }
    });
  });

  describe("copyTree", () => {
    it("copies text file with content verification", async () => {
      const srcPath = join(tempDir.path, "src.txt");
      const destPath = join(tempDir.path, "dest.txt");
      const content = "Hello, World! Line 1\nLine 2\nLine 3 with UTF-8: 日本語";
      await nodeWriteFile(srcPath, content, "utf-8");

      await fs.copyTree(srcPath, destPath);

      const destContent = await fs.readFile(destPath);
      expect(destContent).toBe(content);
    });

    it("copies binary file with null bytes byte-for-byte", async () => {
      const srcPath = join(tempDir.path, "binary.bin");
      const destPath = join(tempDir.path, "binary-copy.bin");
      // Create binary content with null bytes
      const binaryContent = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0xfe, 0x00, 0x00, 0x89]);
      await nodeWriteFile(srcPath, binaryContent);

      await fs.copyTree(srcPath, destPath);

      // Verify byte-for-byte
      const destBuffer = await nodeReadFile(destPath);
      expect(Buffer.compare(destBuffer, binaryContent)).toBe(0);
    });

    it("copies small PNG binary file correctly", async () => {
      const srcPath = join(tempDir.path, "image.png");
      const destPath = join(tempDir.path, "image-copy.png");
      // Minimal valid PNG (1x1 transparent pixel)
      const pngHeader = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
        0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00,
        0x02, 0x00, 0x00, 0x05, 0x00, 0x01, 0xe9, 0xfa, 0xdc, 0xd8, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
      ]);
      await nodeWriteFile(srcPath, pngHeader);

      await fs.copyTree(srcPath, destPath);

      const destBuffer = await nodeReadFile(destPath);
      expect(Buffer.compare(destBuffer, pngHeader)).toBe(0);
    });

    it("copies nested directory structure (3+ levels deep)", async () => {
      const srcDir = join(tempDir.path, "src");
      const destDir = join(tempDir.path, "dest");

      // Create 4-level deep structure
      await nodeMkdir(join(srcDir, "level1", "level2", "level3"), { recursive: true });
      await nodeWriteFile(join(srcDir, "root.txt"), "root", "utf-8");
      await nodeWriteFile(join(srcDir, "level1", "l1.txt"), "level1", "utf-8");
      await nodeWriteFile(join(srcDir, "level1", "level2", "l2.txt"), "level2", "utf-8");
      await nodeWriteFile(join(srcDir, "level1", "level2", "level3", "l3.txt"), "level3", "utf-8");

      await fs.copyTree(srcDir, destDir);

      // Verify all files copied
      expect(await fs.readFile(join(destDir, "root.txt"))).toBe("root");
      expect(await fs.readFile(join(destDir, "level1", "l1.txt"))).toBe("level1");
      expect(await fs.readFile(join(destDir, "level1", "level2", "l2.txt"))).toBe("level2");
      expect(await fs.readFile(join(destDir, "level1", "level2", "level3", "l3.txt"))).toBe(
        "level3"
      );
    });

    it.skipIf(process.platform === "win32")(
      "preserves file permissions (basic chmod check)",
      async () => {
        const srcPath = join(tempDir.path, "executable.sh");
        const destPath = join(tempDir.path, "executable-copy.sh");
        await nodeWriteFile(srcPath, "#!/bin/bash\necho hello", "utf-8");

        // Make file executable
        await chmod(srcPath, 0o755);

        await fs.copyTree(srcPath, destPath);

        const destStat = await stat(destPath);
        // Check executable bit is preserved (at least for owner)
        const ownerExecuteBit = 0o100;
        expect(destStat.mode & ownerExecuteBit).toBe(ownerExecuteBit);
      }
    );

    it.skipIf(process.platform === "win32")(
      "copies symlinks as symlinks (native fs.cp behavior)",
      async () => {
        const srcDir = join(tempDir.path, "src");
        const destDir = join(tempDir.path, "dest");
        await nodeMkdir(srcDir);

        // Create a regular file and a symlink to it
        const filePath = join(srcDir, "file.txt");
        const linkPath = join(srcDir, "link.txt");
        await nodeWriteFile(filePath, "content", "utf-8");
        await symlink(filePath, linkPath);

        await fs.copyTree(srcDir, destDir);

        // Verify file was copied
        expect(await fs.readFile(join(destDir, "file.txt"))).toBe("content");

        // Verify symlink exists at destination (as a symlink)
        const destLinkStat = await lstat(join(destDir, "link.txt"));
        expect(destLinkStat.isSymbolicLink()).toBe(true);
      }
    );

    it("throws ENOENT when source does not exist", async () => {
      const srcPath = join(tempDir.path, "non-existent");
      const destPath = join(tempDir.path, "dest");

      await expect(fs.copyTree(srcPath, destPath)).rejects.toThrow(FileSystemError);

      try {
        await fs.copyTree(srcPath, destPath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
      }
    });

    it("overwrites existing destination files", async () => {
      const srcPath = join(tempDir.path, "src.txt");
      const destPath = join(tempDir.path, "dest.txt");
      await nodeWriteFile(srcPath, "new content", "utf-8");
      await nodeWriteFile(destPath, "old content", "utf-8");

      await fs.copyTree(srcPath, destPath);

      expect(await fs.readFile(destPath)).toBe("new content");
    });

    it("creates parent directories for destination", async () => {
      const srcPath = join(tempDir.path, "src.txt");
      const destPath = join(tempDir.path, "new", "nested", "deep", "dest.txt");
      await nodeWriteFile(srcPath, "content", "utf-8");

      await fs.copyTree(srcPath, destPath);

      expect(await fs.readFile(destPath)).toBe("content");
    });

    it.skipIf(process.platform === "win32")(
      "copies symlink at root level as symlink (native fs.cp behavior)",
      async () => {
        const targetPath = join(tempDir.path, "target.txt");
        const linkPath = join(tempDir.path, "link");
        const destPath = join(tempDir.path, "dest");
        await nodeWriteFile(targetPath, "content", "utf-8");
        await symlink(targetPath, linkPath);

        await fs.copyTree(linkPath, destPath);

        // Verify symlink was copied as symlink
        const destStat = await lstat(destPath);
        expect(destStat.isSymbolicLink()).toBe(true);
      }
    );
  });

  describe("makeExecutable", () => {
    it("sets file permissions to 0o755 on Unix", async () => {
      // Skip on Windows - permissions work differently
      if (process.platform === "win32") {
        return;
      }

      const filePath = join(tempDir.path, "script.sh");
      await nodeWriteFile(filePath, "#!/bin/sh\necho hello", "utf-8");

      await fs.makeExecutable(filePath);

      // Verify permissions include execute bits for all (owner, group, other)
      const stats = await stat(filePath);
      expect(stats.mode & 0o755).toBe(0o755);
    });

    it("is no-op on Windows (does not throw)", async () => {
      // This test verifies the function doesn't fail on Windows
      // On Unix, it will actually set permissions
      const filePath = join(tempDir.path, "script.sh");
      await nodeWriteFile(filePath, "#!/bin/sh\necho hello", "utf-8");

      // Should not throw regardless of platform
      await expect(fs.makeExecutable(filePath)).resolves.toBeUndefined();
    });

    it("throws ENOENT for non-existent file", async () => {
      // Skip on Windows - makeExecutable is a no-op
      if (process.platform === "win32") {
        return;
      }

      const filePath = join(tempDir.path, "non-existent.sh");

      await expect(fs.makeExecutable(filePath)).rejects.toThrow(FileSystemError);

      try {
        await fs.makeExecutable(filePath);
      } catch (error) {
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("ENOENT");
      }
    });
  });

  describe("realpath", () => {
    it("resolves a directory reached through a symlink", async () => {
      const real = join(tempDir.path, "real");
      await nodeMkdir(join(real, "inner"), { recursive: true });
      // A junction on Windows (no privilege needed), a plain symlink elsewhere.
      await symlink(real, join(tempDir.path, "link"), "junction");

      const resolved = await fs.realpath(join(tempDir.path, "link", "inner"));

      expect(resolved.equals(await fs.realpath(join(real, "inner")))).toBe(true);
      expect(resolved.basename).toBe("inner");
      expect(resolved.dirname.basename).toBe("real");
    });

    it("throws ENOENT for a path that does not exist", async () => {
      await expect(fs.realpath(join(tempDir.path, "missing"))).rejects.toMatchObject({
        fsCode: "ENOENT",
      });
    });
  });

  describe("stat", () => {
    it("reports a file's modification time", async () => {
      const target = join(tempDir.path, "shot.png");
      await nodeWriteFile(target, "png", "utf-8");
      const mtime = new Date("2026-10-01T12:00:00Z");
      await utimes(target, mtime, mtime);

      const result = await fs.stat(target);

      expect(result.mtime.getTime()).toBe(mtime.getTime());
    });

    it("reports a file's size in bytes", async () => {
      const target = join(tempDir.path, "log.txt");
      await nodeWriteFile(target, "héllo", "utf-8");

      expect((await fs.stat(target)).size).toBe(6);
    });

    it("throws ENOENT for a path that does not exist", async () => {
      await expect(fs.stat(join(tempDir.path, "missing"))).rejects.toMatchObject({
        fsCode: "ENOENT",
      });
    });
  });

  describe("rename", () => {
    /** The error Node raises on Windows for a rename over a target held open. */
    function eperm(): NodeJS.ErrnoException {
      return Object.assign(new Error("EPERM: operation not permitted, rename"), {
        code: "EPERM",
      });
    }

    afterEach(() => {
      renameControl.override = null;
    });

    it("replaces the target with the source", async () => {
      const source = join(tempDir.path, "state.json.tmp");
      const target = join(tempDir.path, "state.json");
      await nodeWriteFile(source, "new", "utf-8");
      await nodeWriteFile(target, "old", "utf-8");

      await fs.rename(source, target);

      expect(await nodeReadFile(target, "utf-8")).toBe("new");
    });

    it("replaces a target another handle holds open", async () => {
      // On Windows the rename fails with EPERM while the handle is open, and
      // succeeds on a retry once it closes; elsewhere it succeeds at once.
      const source = join(tempDir.path, "state.json.tmp");
      const target = join(tempDir.path, "state.json");
      await nodeWriteFile(source, "new", "utf-8");
      await nodeWriteFile(target, "old", "utf-8");
      const reader = await open(target, "r");
      const closed = new Promise<void>((resolve) => {
        setTimeout(() => void reader.close().then(resolve), 20);
      });

      try {
        await fs.rename(source, target);
      } finally {
        await closed;
      }

      expect(await nodeReadFile(target, "utf-8")).toBe("new");
    });

    it("retries a transient EPERM until the rename goes through", async () => {
      const source = join(tempDir.path, "state.json.tmp");
      const target = join(tempDir.path, "state.json");
      await nodeWriteFile(source, "new", "utf-8");
      let failures = 2;
      renameControl.override = () => (failures-- > 0 ? Promise.reject(eperm()) : undefined);

      await fs.rename(source, target);

      expect(failures).toBe(-1);
      expect(await nodeReadFile(target, "utf-8")).toBe("new");
    });

    it("throws EPERM once the retries are exhausted", async () => {
      vi.useFakeTimers();
      let attempts = 0;
      renameControl.override = () => {
        attempts++;
        return Promise.reject(eperm());
      };

      try {
        const result = fs
          .rename(join(tempDir.path, "a"), join(tempDir.path, "b"))
          .catch((error: unknown) => error);
        await vi.runAllTimersAsync();

        const error = await result;
        expect(error).toBeInstanceOf(FileSystemError);
        expect((error as FileSystemError).fsCode).toBe("EPERM");
        expect(attempts).toBe(7);
      } finally {
        vi.useRealTimers();
      }
    });

    it("throws ENOENT at once, without retrying", async () => {
      await expect(
        fs.rename(join(tempDir.path, "missing"), join(tempDir.path, "b"))
      ).rejects.toMatchObject({ fsCode: "ENOENT" });
    });
  });

  describe("mkdtemp", () => {
    it("creates unique temporary directory with prefix", async () => {
      const result = await fs.mkdtemp("initial-prompt-");

      // Verify directory was created
      const entries = await fs.readdir(result);
      expect(entries).toEqual([]);

      // Verify path contains prefix
      expect(result.toString()).toContain("initial-prompt-");

      // Cleanup
      await fs.rm(result, { recursive: true, force: true });
    });

    it("creates directories with unique paths", async () => {
      const result1 = await fs.mkdtemp("test-");
      const result2 = await fs.mkdtemp("test-");

      // Verify paths are different
      expect(result1.toString()).not.toBe(result2.toString());

      // Cleanup
      await fs.rm(result1, { recursive: true, force: true });
      await fs.rm(result2, { recursive: true, force: true });
    });
  });
});
