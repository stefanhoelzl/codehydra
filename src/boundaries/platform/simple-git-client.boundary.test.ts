// @vitest-environment node
/**
 * Boundary tests for SimpleGitClient.
 * These tests use real git repositories to verify the implementation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SimpleGitClient } from "./simple-git-client";
import { GitError } from "../../shared/errors/service-errors";
import {
  createTestGitRepo,
  createCommitInRemote,
  createTempDir,
  withTempRepoWithRemote,
} from "../../utils/testing/test-utils";
import { promises as fs } from "fs";
import nodePath from "path";
import { execFileSync } from "node:child_process";
import { simpleGit } from "simple-git";
import { SILENT_LOGGER } from "./logging";
import { parseBranchConfigs } from "./git-worktree-provider";
import { Path } from "../../utils/path/path";

// These tests spawn real git processes against temp-dir repos. On Windows CI,
// process-spawn overhead plus Defender scanning of fresh temp files makes each
// spawn slow under contention, so every test and hook gets a generous timeout.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Read a single branch config value via getGitConfig (replaces the removed getBranchConfig). */
async function readBranchConfig(
  client: SimpleGitClient,
  repoPath: Path,
  branch: string,
  key: string
): Promise<string | null> {
  const fullKey = `branch.${branch}.${key}`;
  const map = await client.getGitConfig(repoPath, { key: fullKey });
  return map.get(fullKey) ?? null;
}

/**
 * A `git` that wraps the real one and reports config writes running at once.
 *
 * Every config write (`git config` without a read flag, `git branch`) claims
 * `<dir>/active` with an atomic mkdir, holds it for 100ms, and releases it. A
 * write that finds it already claimed appends to `<dir>/overlaps`; each write
 * appends to `<dir>/writes`. The hold is what makes an overlap certain rather
 * than lucky — the real `git config` takes under a millisecond.
 *
 * A shell script, so POSIX only: on Windows, spawn resolves `git` to git.exe and
 * never finds it.
 */
async function writeGitShim(dir: string): Promise<void> {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();
  const script = `#!/bin/sh
write=
case " $* " in
  *" config "*) case " $* " in *" --get"*) ;; *) write=1 ;; esac ;;
  *" branch "*) write=1 ;;
esac
if [ -n "$write" ]; then
  echo "$*" >> "${dir}/writes"
  claimed=
  if mkdir "${dir}/active" 2>/dev/null; then claimed=1; else echo "$*" >> "${dir}/overlaps"; fi
  sleep 0.1
  "${realGit}" "$@"
  status=$?
  if [ -n "$claimed" ]; then rmdir "${dir}/active"; fi
  exit $status
fi
exec "${realGit}" "$@"
`;
  await fs.writeFile(nodePath.join(dir, "git"), script, { mode: 0o755 });
}

describe("SimpleGitClient", () => {
  let client: SimpleGitClient;
  let cleanup: () => Promise<void>;
  let repoPath: Path;

  beforeEach(async () => {
    client = new SimpleGitClient(SILENT_LOGGER);
    const result = await createTestGitRepo();
    repoPath = new Path(result.path);
    cleanup = result.cleanup;
  });

  afterEach(async () => {
    await cleanup();
  });

  describe("isRepositoryRoot", () => {
    it("returns true for a git repository root", async () => {
      const result = await client.isRepositoryRoot(repoPath);

      expect(result).toBe(true);
    });

    it("returns false for a subdirectory within a git repository", async () => {
      // Create a subdirectory
      const subDir = new Path(repoPath, "subdir");
      await fs.mkdir(subDir.toNative());

      const result = await client.isRepositoryRoot(subDir);

      expect(result).toBe(false);
    });

    it("returns false for a non-git directory", async () => {
      const tempDir = await createTempDir();
      try {
        const result = await client.isRepositoryRoot(new Path(tempDir.path));
        expect(result).toBe(false);
      } finally {
        await tempDir.cleanup();
      }
    });

    it("throws GitError for non-existent path", async () => {
      const nonExistentPath = new Path(repoPath, "non-existent");

      await expect(client.isRepositoryRoot(nonExistentPath)).rejects.toThrow(GitError);
    });
  });

  describe("ambient environment", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // The app inherits the user's environment, and editor terminals add git's own
    // variables to it. simple-git guards these: unless allowed, it refuses to run
    // a command whose env carries one (which made every repository look like a
    // non-repo) or strips it (which ignores the user's git setup).
    it("runs git with editor, askpass and ssh variables in the environment", async () => {
      vi.stubEnv("EDITOR", "vi");
      vi.stubEnv("GIT_EDITOR", "vi");
      vi.stubEnv("GIT_SEQUENCE_EDITOR", "vi");
      vi.stubEnv("GIT_ASKPASS", "/bin/true");
      vi.stubEnv("GIT_SSH_COMMAND", "ssh");

      expect(await client.isRepositoryRoot(repoPath)).toBe(true);
      expect(await client.listBranches(repoPath)).not.toHaveLength(0);
    });

    it("passes the user's git variables through to git", async () => {
      const home = await createTempDir();
      try {
        // Observed through `init.defaultBranch`: getGitConfig reads only the
        // repository's own (--local) config, so it cannot see either source.
        const globalConfig = nodePath.join(home.path, "gitconfig");
        await fs.writeFile(globalConfig, "[init]\n\tdefaultBranch = fromglobal\n");
        vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
        const fromFile = new Path(home.path, "from-file");
        await fs.mkdir(fromFile.toNative());
        await client.init(fromFile);
        expect(await client.getDefaultBranch(fromFile)).toBe("fromglobal");

        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", "init.defaultBranch");
        vi.stubEnv("GIT_CONFIG_VALUE_0", "fromenv");
        const fromEnv = new Path(home.path, "from-env");
        await fs.mkdir(fromEnv.toNative());
        await client.init(fromEnv);
        expect(await client.getDefaultBranch(fromEnv)).toBe("fromenv");
      } finally {
        await home.cleanup();
      }
    });
  });

  describe("listWorktrees", () => {
    it("lists main worktree", async () => {
      const worktrees = await client.listWorktrees(repoPath);

      expect(worktrees).toHaveLength(1);
      expect(worktrees[0]!.isMain).toBe(true);
      expect(worktrees[0]!.path.equals(repoPath)).toBe(true);
    });

    it("includes branch information", async () => {
      const worktrees = await client.listWorktrees(repoPath);

      expect(worktrees[0]!.branch).toBe("main");
    });

    it("throws GitError for non-git directory", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(client.listWorktrees(new Path(tempDir.path))).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("addWorktree and removeWorktree", () => {
    let worktreePath: Path;

    beforeEach(async () => {
      // Create a branch to use for the worktree
      await client.createBranch(repoPath, "feature-branch", "main");
      worktreePath = new Path(repoPath.dirname, "worktree-test");
    });

    afterEach(async () => {
      // Clean up worktree if it exists
      try {
        await fs.rm(worktreePath.toNative(), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });

    it("adds a worktree", async () => {
      await client.addWorktree(repoPath, worktreePath, "feature-branch");

      const worktrees = await client.listWorktrees(repoPath);
      expect(worktrees).toHaveLength(2);

      const newWorktree = worktrees.find((w) => !w.isMain);
      expect(newWorktree).toBeDefined();
      expect(newWorktree!.path.equals(worktreePath)).toBe(true);
      expect(newWorktree!.branch).toBe("feature-branch");
    });

    it("removes a worktree", async () => {
      await client.addWorktree(repoPath, worktreePath, "feature-branch");
      await client.removeWorktree(repoPath, worktreePath);

      const worktrees = await client.listWorktrees(repoPath);
      expect(worktrees).toHaveLength(1);
      expect(worktrees[0]!.isMain).toBe(true);
    });

    it("throws GitError when adding worktree with non-existent branch", async () => {
      await expect(
        client.addWorktree(repoPath, worktreePath, "non-existent-branch")
      ).rejects.toThrow(GitError);
    });

    it("throws GitError when removing non-existent worktree", async () => {
      const nonExistentPath = new Path(repoPath.dirname, "non-existent");
      await expect(client.removeWorktree(repoPath, nonExistentPath)).rejects.toThrow(GitError);
    });
  });

  describe("getWorktreeGitDir", () => {
    it("resolves a linked worktree's private git directory", async () => {
      await client.createBranch(repoPath, "gitdir-test", "main");
      const worktreePath = new Path(repoPath.dirname, "gitdir-test");
      try {
        await client.addWorktree(repoPath, worktreePath, "gitdir-test");

        const gitDir = await client.getWorktreeGitDir(worktreePath);

        // By name: git reports the real path, which differs where the temp dir is
        // a symlink (macOS /var → /private/var)
        expect(gitDir.basename).toBe("gitdir-test");
        expect(gitDir.dirname.basename).toBe("worktrees");
      } finally {
        await fs.rm(worktreePath.toNative(), { recursive: true, force: true });
      }
    });

    it("throws GitError for a path that is not a worktree", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(client.getWorktreeGitDir(new Path(tempDir.path))).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("repairWorktrees", () => {
    it("reconnects worktrees to a repository that moved", async () => {
      await client.createBranch(repoPath, "repair-test", "main");
      const worktreePath = new Path(repoPath.dirname, "worktree-repair");
      await client.addWorktree(repoPath, worktreePath, "repair-test");
      const destination = await createTempDir();
      const movedRepo = new Path(destination.path, "moved-repo");
      try {
        await fs.rename(repoPath.toNative(), movedRepo.toNative());
        // The worktree's .git file still names the old location.
        await expect(client.getStatus(worktreePath)).rejects.toThrow();

        await client.repairWorktrees(movedRepo, [worktreePath]);

        await expect(client.getStatus(worktreePath)).resolves.toBeDefined();
        const worktrees = await client.listWorktrees(movedRepo);
        expect(worktrees.some((w) => !w.isMain && w.path.equals(worktreePath))).toBe(true);
      } finally {
        await fs.rm(worktreePath.toNative(), { recursive: true, force: true });
        await destination.cleanup();
      }
    });

    it("does nothing for no worktrees", async () => {
      await expect(client.repairWorktrees(repoPath, [])).resolves.toBeUndefined();
    });
  });

  describe("pruneWorktrees", () => {
    it("prunes stale worktree entries", async () => {
      // Create a worktree
      await client.createBranch(repoPath, "prune-test", "main");
      const worktreePath = new Path(repoPath.dirname, "worktree-prune");
      await client.addWorktree(repoPath, worktreePath, "prune-test");

      // Manually delete the worktree directory (simulating stale entry)
      await fs.rm(worktreePath.toNative(), { recursive: true, force: true });

      // Prune should not throw
      await expect(client.pruneWorktrees(repoPath)).resolves.not.toThrow();
    });
  });

  describe("listBranches", () => {
    it("lists local branches", async () => {
      const branches = await client.listBranches(repoPath);

      expect(branches.length).toBeGreaterThanOrEqual(1);
      const mainBranch = branches.find((b) => b.name === "main" && !b.isRemote);
      expect(mainBranch).toBeDefined();
    });

    it("includes newly created branches", async () => {
      await client.createBranch(repoPath, "new-feature", "main");

      const branches = await client.listBranches(repoPath);

      const newBranch = branches.find((b) => b.name === "new-feature" && !b.isRemote);
      expect(newBranch).toBeDefined();
    });
  });

  describe("createBranch and deleteBranch", () => {
    it("creates a branch", async () => {
      await client.createBranch(repoPath, "test-branch", "main");

      const branches = await client.listBranches(repoPath);
      const created = branches.find((b) => b.name === "test-branch");
      expect(created).toBeDefined();
    });

    it("deletes a branch", async () => {
      await client.createBranch(repoPath, "to-delete", "main");
      await client.deleteBranch(repoPath, "to-delete");

      const branches = await client.listBranches(repoPath);
      const deleted = branches.find((b) => b.name === "to-delete");
      expect(deleted).toBeUndefined();
    });

    it("throws GitError when creating branch that already exists", async () => {
      await client.createBranch(repoPath, "duplicate", "main");

      await expect(client.createBranch(repoPath, "duplicate", "main")).rejects.toThrow(GitError);
    });

    it("throws GitError when deleting non-existent branch", async () => {
      await expect(client.deleteBranch(repoPath, "non-existent")).rejects.toThrow(GitError);
    });

    it("throws GitError when deleting currently checked out branch", async () => {
      // main is the current branch
      await expect(client.deleteBranch(repoPath, "main")).rejects.toThrow(GitError);
    });
  });

  describe("getCurrentBranch", () => {
    it("returns current branch name", async () => {
      const branch = await client.getCurrentBranch(repoPath);

      expect(branch).toBe("main");
    });

    it("returns null for detached HEAD", async () => {
      const detachedRepo = await createTestGitRepo({ detached: true });
      try {
        const branch = await client.getCurrentBranch(new Path(detachedRepo.path));
        expect(branch).toBeNull();
      } finally {
        await detachedRepo.cleanup();
      }
    });

    it("throws GitError for non-git directory", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(client.getCurrentBranch(new Path(tempDir.path))).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("getStatus", () => {
    it("returns clean status for clean repo", async () => {
      const status = await client.getStatus(repoPath);

      expect(status.isDirty).toBe(false);
      expect(status.modifiedCount).toBe(0);
      expect(status.stagedCount).toBe(0);
      expect(status.untrackedCount).toBe(0);
    });

    it("detects dirty state", async () => {
      const dirtyRepo = await createTestGitRepo({ dirty: true });
      try {
        const status = await client.getStatus(new Path(dirtyRepo.path));

        expect(status.isDirty).toBe(true);
        expect(status.modifiedCount + status.untrackedCount).toBeGreaterThan(0);
      } finally {
        await dirtyRepo.cleanup();
      }
    });

    it("counts untracked files", async () => {
      // Create an untracked file
      await fs.writeFile(nodePath.join(repoPath.toNative(), "untracked.txt"), "untracked content");

      const status = await client.getStatus(repoPath);

      expect(status.untrackedCount).toBe(1);
      expect(status.isDirty).toBe(true);
    });

    it("counts staged files", async () => {
      // Create and stage a file
      const filePath = nodePath.join(repoPath.toNative(), "staged.txt");
      await fs.writeFile(filePath, "staged content");

      // Use simple-git directly to stage the file
      const git = simpleGit(repoPath.toNative());
      await git.add("staged.txt");

      const status = await client.getStatus(repoPath);

      expect(status.stagedCount).toBe(1);
      expect(status.isDirty).toBe(true);
    });

    it("does not take optional index locks, unlike a plain git status", async () => {
      // Bump the working file's mtime clearly past the index's cached stat so git
      // wants to refresh the index. Optional-lock refresh rewrites .git/index;
      // GIT_OPTIONAL_LOCKS=0 suppresses it. Comparing the index bytes before/after
      // is a deterministic signal of whether the optional lock was taken.
      const future = new Date("2035-01-01T00:00:00Z");

      // Control (optional locks ON): a plain simple-git status rewrites the index.
      const controlRepo = await createTestGitRepo();
      try {
        const controlIndex = nodePath.join(controlRepo.path, ".git", "index");
        await fs.utimes(nodePath.join(controlRepo.path, "README.md"), future, future);
        const before = await fs.readFile(controlIndex);
        await simpleGit(controlRepo.path).status();
        expect((await fs.readFile(controlIndex)).equals(before)).toBe(false);
      } finally {
        await controlRepo.cleanup();
      }

      // Client (optional locks OFF): getStatus leaves .git/index untouched.
      const indexPath = nodePath.join(repoPath.toNative(), ".git", "index");
      await fs.utimes(nodePath.join(repoPath.toNative(), "README.md"), future, future);
      const before = await fs.readFile(indexPath);
      await client.getStatus(repoPath);
      expect((await fs.readFile(indexPath)).equals(before)).toBe(true);
    });
  });

  describe("fetch", () => {
    it("fetches new commits from remote", async () => {
      await withTempRepoWithRemote(async (path, remotePath) => {
        // Create commit in remote
        await createCommitInRemote(remotePath, "Remote commit");

        await client.fetch(new Path(path), "origin");

        // Verify remote ref is updated (origin/main has new commit)
        const git = simpleGit(path);
        const log = await git.log(["origin/main"]);
        expect(log.latest?.message).toBe("Remote commit");
      });
    });

    it("fetches with explicit remote name", async () => {
      await withTempRepoWithRemote(async (path) => {
        await expect(client.fetch(new Path(path), "origin")).resolves.not.toThrow();
      });
    });

    it("throws GitError when fetching from non-existent remote", async () => {
      await withTempRepoWithRemote(async (path) => {
        await expect(client.fetch(new Path(path), "nonexistent")).rejects.toThrow(GitError);
      });
    });

    it("prunes stale remote-tracking branches after fetch", async () => {
      await withTempRepoWithRemote(async (path, remotePath) => {
        // Create a branch in remote, fetch it, then delete from remote
        const tempClone = await createTempDir();
        try {
          const cloneGit = simpleGit(tempClone.path);
          await cloneGit.clone(remotePath, ".", ["--branch", "main"]);
          await cloneGit.addConfig("user.email", "test@test.com");
          await cloneGit.addConfig("user.name", "Test User");
          await cloneGit.checkoutLocalBranch("feature-to-delete");
          await fs.writeFile(nodePath.join(tempClone.path, "temp.txt"), "temp");
          await cloneGit.add("temp.txt");
          await cloneGit.commit("Temp commit");
          await cloneGit.push(["-u", "origin", "feature-to-delete"]);

          // Fetch in working repo to get the remote branch
          await client.fetch(new Path(path), "origin");

          // Verify remote-tracking branch exists
          let branches = await client.listBranches(new Path(path));
          const hasRemoteBranch = branches.some(
            (b) => b.name === "origin/feature-to-delete" && b.isRemote
          );
          expect(hasRemoteBranch).toBe(true);

          // Delete branch from remote
          await cloneGit.push(["origin", "--delete", "feature-to-delete"]);

          // Fetch with prune - should remove stale remote-tracking branch
          await client.fetch(new Path(path), "origin");

          // Verify remote-tracking branch is gone
          branches = await client.listBranches(new Path(path));
          const stillHasRemoteBranch = branches.some(
            (b) => b.name === "origin/feature-to-delete" && b.isRemote
          );
          expect(stillHasRemoteBranch).toBe(false);
        } finally {
          await tempClone.cleanup();
        }
      });
    });

    it("creates the remote HEAD symref from the remote's default branch", async () => {
      await withTempRepoWithRemote(async (path, remotePath) => {
        // init+push repos have no refs/remotes/origin/HEAD
        expect(await client.getDefaultBranch(new Path(path), "origin")).toBeNull();

        await simpleGit(remotePath).raw(["symbolic-ref", "HEAD", "refs/heads/main"]);
        await client.fetch(new Path(path), "origin");

        expect(await client.getDefaultBranch(new Path(path), "origin")).toBe("main");
      });
    });

    it("updates a stale remote HEAD symref after the remote default changes", async () => {
      await withTempRepoWithRemote(async (path, remotePath) => {
        const remoteGit = simpleGit(remotePath);
        await remoteGit.raw(["symbolic-ref", "HEAD", "refs/heads/main"]);
        await client.fetch(new Path(path), "origin");
        expect(await client.getDefaultBranch(new Path(path), "origin")).toBe("main");

        // Simulate a default-branch rename on the server
        await remoteGit.branch(["develop", "main"]);
        await remoteGit.raw(["symbolic-ref", "HEAD", "refs/heads/develop"]);
        await client.fetch(new Path(path), "origin");

        expect(await client.getDefaultBranch(new Path(path), "origin")).toBe("develop");
      });
    });

    it("does not throw when the remote HEAD cannot be determined", async () => {
      await withTempRepoWithRemote(async (path, remotePath) => {
        // Dangling HEAD on the server: set-head --auto fails, fetch must still succeed
        await simpleGit(remotePath).raw(["symbolic-ref", "HEAD", "refs/heads/nonexistent"]);

        await expect(client.fetch(new Path(path), "origin")).resolves.not.toThrow();
        expect(await client.getDefaultBranch(new Path(path), "origin")).toBeNull();
      });
    });
  });

  describe("getDefaultBranch", () => {
    it("returns the current branch via the repo HEAD symref", async () => {
      expect(await client.getDefaultBranch(repoPath)).toBe("main");
    });

    it("returns null for detached HEAD", async () => {
      const git = simpleGit(repoPath.toNative());
      const log = await git.log();
      await git.checkout(log.latest!.hash);

      expect(await client.getDefaultBranch(repoPath)).toBeNull();
    });

    it("returns null for a non-git directory", async () => {
      const tempDir = await createTempDir();
      try {
        expect(await client.getDefaultBranch(new Path(tempDir.path))).toBeNull();
      } finally {
        await tempDir.cleanup();
      }
    });

    it("reads the HEAD symref of a bare clone even when it dangles", async () => {
      const sourceRepo = await createTestGitRepo();
      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        await client.clone(sourceRepo.path, targetPath);

        // clone() deletes local branches, leaving HEAD dangling — but it still
        // names the default branch, and getCurrentBranch() can't read it
        expect(await client.getCurrentBranch(targetPath)).toBeNull();
        expect(await client.getDefaultBranch(targetPath)).toBe("main");
      } finally {
        await sourceRepo.cleanup();
        await targetDir.cleanup();
      }
    });
  });

  describe("listRemotes", () => {
    it("returns empty array for repo without remotes", async () => {
      const remotes = await client.listRemotes(repoPath);

      expect(remotes).toEqual([]);
    });

    it("returns configured remotes", async () => {
      await withTempRepoWithRemote(async (path) => {
        const remotes = await client.listRemotes(new Path(path));
        expect(remotes).toEqual(["origin"]);
      });
    });

    it("returns multiple remotes when configured", async () => {
      await withTempRepoWithRemote(async (path) => {
        // Add second remote
        const git = simpleGit(path);
        await git.addRemote("upstream", "../upstream.git");

        const remotes = await client.listRemotes(new Path(path));
        expect(remotes).toHaveLength(2);
        expect(remotes).toContain("origin");
        expect(remotes).toContain("upstream");
      });
    });
  });

  describe("getGitConfig", () => {
    it("returns all matching entries by regex (full keys) across branches", async () => {
      await client.setBranchConfig(repoPath, "main", "codehydra.base", "develop");
      await client.setBranchConfig(repoPath, "main", "codehydra.note", "WIP feature");

      const configs = await client.getGitConfig(repoPath, {
        regex: "^branch\\..*\\.codehydra\\.",
      });

      expect(Object.fromEntries(configs)).toEqual({
        "branch.main.codehydra.base": "develop",
        "branch.main.codehydra.note": "WIP feature",
      });
    });

    it("returns an empty map when no entries match", async () => {
      const configs = await client.getGitConfig(repoPath, {
        regex: "^branch\\..*\\.codehydra\\.",
      });

      expect(configs.size).toBe(0);
    });

    it("returns a single value by exact key", async () => {
      await client.setBranchConfig(repoPath, "main", "codehydra.base", "develop");

      const configs = await client.getGitConfig(repoPath, { key: "branch.main.codehydra.base" });

      expect(Object.fromEntries(configs)).toEqual({ "branch.main.codehydra.base": "develop" });
    });

    it("returns an empty map for an unset exact key", async () => {
      const configs = await client.getGitConfig(repoPath, {
        key: "branch.main.codehydra.nonexistent",
      });

      expect(configs.size).toBe(0);
    });

    it("handles values with spaces", async () => {
      await client.setBranchConfig(
        repoPath,
        "main",
        "codehydra.note",
        "Work in progress with spaces"
      );

      const configs = await client.getGitConfig(repoPath, { key: "branch.main.codehydra.note" });

      expect(configs.get("branch.main.codehydra.note")).toBe("Work in progress with spaces");
    });

    it("handles values with equals signs", async () => {
      await client.setBranchConfig(repoPath, "main", "codehydra.equation", "x=y+z");

      const configs = await client.getGitConfig(repoPath, {
        key: "branch.main.codehydra.equation",
      });

      expect(configs.get("branch.main.codehydra.equation")).toBe("x=y+z");
    });

    it("throws GitError outside a repository instead of reading the global config", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(
          client.getGitConfig(new Path(tempDir.path), { regex: "^branch\\." })
        ).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });

    it("only returns entries matching the regex", async () => {
      await client.setBranchConfig(repoPath, "main", "codehydra.base", "develop");
      await client.setBranchConfig(repoPath, "main", "other.key", "value");

      const configs = await client.getGitConfig(repoPath, {
        regex: "^branch\\..*\\.codehydra\\.",
      });

      expect(Object.fromEntries(configs)).toEqual({ "branch.main.codehydra.base": "develop" });
    });

    it("round-trips the external tag on a slash-named branch", async () => {
      // The adoption marker is the riskiest key shape CodeHydra writes: git reads
      // `branch.feature/login.codehydra.tags.external` as subsection
      // "feature/login.codehydra.tags" + variable "external", and the value is JSON
      // containing a `#` (git's comment character). Prove real git survives both, and
      // that parseBranchConfigs splits the branch back off correctly.
      const value = JSON.stringify({ color: "#8b949e" });
      await client.setBranchConfig(repoPath, "feature/login", "codehydra.tags.external", value);

      const configs = await client.getGitConfig(repoPath, {
        regex: "^branch\\..*\\.codehydra\\.",
      });

      expect(parseBranchConfigs(configs, "codehydra")).toEqual(
        new Map([["feature/login", { "tags.external": value }]])
      );
    });

    it("throws GitError for non-repo path", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(
          client.getGitConfig(new Path(tempDir.path), { regex: "^branch\\." })
        ).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("config writes", () => {
    it("allow the keys they write, so simple-git neither warns about nor blocks them", async () => {
      const unlisted: string[] = [];
      const onWarning = (warning: Error & { code?: string }): void => {
        if (warning.code === "SIMPLE_GIT_UNLISTED_CONFIG") unlisted.push(warning.message);
      };
      process.on("warning", onWarning);
      try {
        // simple-git warns once per key per process: keys no other test writes.
        await client.setBranchConfig(repoPath, "main", "codehydra.allowlisted", "v");
        await client.unsetBranchConfig(repoPath, "main", "codehydra.allowlisted");
        await client.setBranchConfig(repoPath, "main", "codehydra.section.key", "v");
        await client.removeConfigSection(repoPath, "branch.main.codehydra.section");
        // process.emitWarning delivers on a later tick.
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        process.off("warning", onWarning);
      }
      expect(unlisted).toEqual([]);
    });
  });

  describe("unsetBranchConfig", () => {
    it("removes a config key", async () => {
      // Set config first
      await client.setBranchConfig(repoPath, "main", "codehydra.note", "to be removed");
      const before = await readBranchConfig(client, repoPath, "main", "codehydra.note");
      expect(before).toBe("to be removed");

      // Unset it
      await client.unsetBranchConfig(repoPath, "main", "codehydra.note");

      // Verify it's gone
      const after = await readBranchConfig(client, repoPath, "main", "codehydra.note");
      expect(after).toBeNull();
    });

    it("does not throw for non-existent key", async () => {
      // Should handle gracefully
      await expect(
        client.unsetBranchConfig(repoPath, "main", "codehydra.nonexistent")
      ).resolves.not.toThrow();
    });

    it("throws GitError for non-repo path", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(
          client.unsetBranchConfig(new Path(tempDir.path), "main", "codehydra.note")
        ).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });

    it("reports git's own error, not 'Not a git repository', when git cannot read the repo", async () => {
      // A repository git refuses to read: its config does not parse.
      await fs.writeFile(nodePath.join(repoPath.toNative(), ".git", "config"), "[broken\n");

      await expect(client.unsetBranchConfig(repoPath, "main", "codehydra.note")).rejects.toThrow(
        GitError
      );
    });

    it("throws GitError outside a repository instead of touching the global config", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(
          client.unsetBranchConfig(new Path(tempDir.path), "main", "codehydra.note")
        ).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("removeConfigSection", () => {
    it("removes every key of the section and nothing else", async () => {
      await client.setBranchConfig(repoPath, "main", "codehydra.base", "main");
      await client.setBranchConfig(repoPath, "main", "codehydra.note", "WIP");
      await client.setBranchConfig(repoPath, "main", "codehydra.tags.new", "{}");

      await client.removeConfigSection(repoPath, "branch.main.codehydra");

      expect(await client.getGitConfig(repoPath, { regex: "codehydra" })).toEqual(
        new Map([["branch.main.codehydra.tags.new", "{}"]])
      );
    });

    it("throws GitError for a section that does not exist", async () => {
      await expect(client.removeConfigSection(repoPath, "branch.main.codehydra")).rejects.toThrow(
        GitError
      );
    });
  });

  describe("concurrent config writes", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // `git config` fails at once when another write holds .git/config.lock, and
    // a lock handoff retags two workspaces of one repository at the same time.
    // A real collision is too rare to wait for (the write takes under a
    // millisecond), so a wrapping `git` stretches each write and reports overlaps.
    it.skipIf(process.platform === "win32")(
      "never runs two config writes at the same time",
      async () => {
        const shim = await createTempDir();
        try {
          await writeGitShim(shim.path);
          vi.stubEnv("PATH", `${shim.path}${nodePath.delimiter}${process.env.PATH ?? ""}`);

          const keys = Array.from({ length: 4 }, (_, i) => `codehydra.k${i}`);
          await Promise.all([
            ...keys.map((key) => client.setBranchConfig(repoPath, "main", key, "v")),
            client.unsetBranchConfig(repoPath, "main", "codehydra.absent"),
            client.createBranch(repoPath, "shimmed", "main"),
          ]);
          await client.deleteBranch(repoPath, "shimmed");

          const writes = await fs.readFile(nodePath.join(shim.path, "writes"), "utf-8");
          expect(writes.trim().split("\n")).toHaveLength(keys.length + 3);
          const overlaps = await fs
            .readFile(nodePath.join(shim.path, "overlaps"), "utf-8")
            .catch(() => "");
          expect(overlaps, "config writes that ran while another was running").toBe("");

          const config = await client.getGitConfig(repoPath, {
            regex: "^branch\\.main\\.codehydra\\.",
          });
          expect([...config.keys()].sort()).toEqual(keys.map((key) => `branch.main.${key}`).sort());
        } finally {
          await shim.cleanup();
        }
      }
    );
  });

  describe("getGitConfig and setBranchConfig", () => {
    it("getGitConfig returns null for non-existent config", async () => {
      const value = await readBranchConfig(client, repoPath, "main", "nonexistent");

      expect(value).toBeNull();
    });

    it("setBranchConfig stores value retrievable by getGitConfig", async () => {
      await client.setBranchConfig(repoPath, "main", "base", "develop");

      const value = await readBranchConfig(client, repoPath, "main", "base");
      expect(value).toBe("develop");
    });

    it("config persists across client instances", async () => {
      await client.setBranchConfig(repoPath, "main", "base", "feature-branch");

      // Create a new client instance
      const newClient = new SimpleGitClient(SILENT_LOGGER);
      const value = await readBranchConfig(newClient, repoPath, "main", "base");
      expect(value).toBe("feature-branch");
    });

    it("config works with branch names containing slashes", async () => {
      // Create a branch with slashes
      await client.createBranch(repoPath, "feature/foo/bar", "main");

      await client.setBranchConfig(repoPath, "feature/foo/bar", "base", "main");

      const value = await readBranchConfig(client, repoPath, "feature/foo/bar", "base");
      expect(value).toBe("main");
    });

    it("setBranchConfig succeeds for non-existent branch", async () => {
      // Git allows setting config for non-existent branches
      // (config is just a key-value store)
      await expect(
        client.setBranchConfig(repoPath, "nonexistent-branch", "base", "main")
      ).resolves.not.toThrow();

      const value = await readBranchConfig(client, repoPath, "nonexistent-branch", "base");
      expect(value).toBe("main");
    });

    it("getGitConfig throws GitError for non-repo path", async () => {
      const tempDir = await createTempDir();
      try {
        await expect(
          client.getGitConfig(new Path(tempDir.path), { key: "branch.main.base" })
        ).rejects.toThrow(GitError);
      } finally {
        await tempDir.cleanup();
      }
    });
  });

  describe("resolveCommit and addDetachedWorktree", () => {
    it("resolves branches, tags and hashes in a bare clone, and checks a commit out", async () => {
      const head = (await simpleGit(repoPath.toNative()).revparse(["HEAD"])).trim();
      await simpleGit(repoPath.toNative()).addTag("v1");
      const targetDir = await createTempDir();
      const bare = new Path(targetDir.path, "cloned.git");

      try {
        await client.clone(repoPath.toString(), bare);

        expect(await client.resolveCommit(bare, "origin/HEAD")).toBe(head);
        expect(await client.resolveCommit(bare, "origin/main")).toBe(head);
        expect(await client.resolveCommit(bare, "v1")).toBe(head);
        expect(await client.resolveCommit(bare, head)).toBe(head);
        expect(await client.resolveCommit(bare, "origin/nope")).toBeNull();
        expect(await client.resolveCommit(bare, "--version")).toBeNull();

        const tree = new Path(targetDir.path, "trees", head);
        await client.addDetachedWorktree(bare, tree, head);

        expect(await client.getCurrentBranch(tree)).toBeNull();
        expect((await simpleGit(tree.toNative()).revparse(["HEAD"])).trim()).toBe(head);
      } finally {
        await targetDir.cleanup();
      }
    });

    it("throws GitError for a commit the repository does not have", async () => {
      const targetDir = await createTempDir();
      try {
        await expect(
          client.addDetachedWorktree(
            repoPath,
            new Path(targetDir.path, "tree"),
            "0123456789012345678901234567890123456789"
          )
        ).rejects.toThrow(GitError);
      } finally {
        await targetDir.cleanup();
      }
    });
  });

  describe("clone", () => {
    it("clones a bare repository from local path", async () => {
      // Create a temp dir with a source repo
      const sourceRepo = await createTestGitRepo();
      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        await client.clone(sourceRepo.path, targetPath);

        // Verify it's a bare repo by checking for typical bare repo structure
        const entries = await fs.readdir(targetPath.toNative());
        // Bare repos have HEAD, config, objects, refs at root (not in .git subdir)
        expect(entries).toContain("HEAD");
        expect(entries).toContain("config");
        expect(entries).toContain("objects");
        expect(entries).toContain("refs");
        // Should NOT have .git directory (that's for non-bare repos)
        expect(entries).not.toContain(".git");

        // Verify HEAD exists (bare repos have it at root)
        const headStat = await fs.stat(nodePath.join(targetPath.toNative(), "HEAD"));
        expect(headStat.isFile()).toBe(true);
      } finally {
        await sourceRepo.cleanup();
        await targetDir.cleanup();
      }
    });

    it("records the remote default branch as refs/remotes/origin/HEAD", async () => {
      const sourceRepo = await createTestGitRepo();
      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        await client.clone(sourceRepo.path, targetPath);

        expect(await client.getDefaultBranch(targetPath, "origin")).toBe("main");
      } finally {
        await sourceRepo.cleanup();
        await targetDir.cleanup();
      }
    });

    it("sets up remote-tracking branches and removes local branches", async () => {
      // Create a source repo with multiple branches
      const sourceRepo = await createTestGitRepo();
      const sourceGit = simpleGit(sourceRepo.path);
      await sourceGit.checkoutLocalBranch("feature-a");
      await sourceGit.checkout("main");
      await sourceGit.checkoutLocalBranch("feature-b");
      await sourceGit.checkout("main");

      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        await client.clone(sourceRepo.path, targetPath);

        // After clone, should have ONLY remote-tracking branches, no local branches
        const branches = await client.listBranches(targetPath);

        // Should have remote branches (origin/main, origin/feature-a, origin/feature-b)
        const remoteBranches = branches.filter((b) => b.isRemote);
        expect(remoteBranches.length).toBeGreaterThanOrEqual(3);
        expect(remoteBranches.some((b) => b.name === "origin/main")).toBe(true);
        expect(remoteBranches.some((b) => b.name === "origin/feature-a")).toBe(true);
        expect(remoteBranches.some((b) => b.name === "origin/feature-b")).toBe(true);

        // Should have NO local branches (all were deleted after clone)
        const localBranches = branches.filter((b) => !b.isRemote);
        expect(localBranches).toHaveLength(0);
      } finally {
        await sourceRepo.cleanup();
        await targetDir.cleanup();
      }
    });

    it("throws GitError for invalid URL", async () => {
      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        await expect(client.clone("not-a-valid-url-at-all", targetPath)).rejects.toThrow(GitError);
      } finally {
        await targetDir.cleanup();
      }
    });

    it("throws GitError when target already exists", async () => {
      const sourceRepo = await createTestGitRepo();
      const targetDir = await createTempDir();
      const targetPath = new Path(targetDir.path, "cloned.git");

      try {
        // Clone once - should succeed
        await client.clone(sourceRepo.path, targetPath);

        // Clone again to same target - should fail
        await expect(client.clone(sourceRepo.path, targetPath)).rejects.toThrow(GitError);
      } finally {
        await sourceRepo.cleanup();
        await targetDir.cleanup();
      }
    });
  });

  describe("bare repository config operations", () => {
    let bareRepoPath: Path;
    let sourceCleanup: () => Promise<void>;
    let targetCleanup: () => Promise<void>;

    beforeEach(async () => {
      const sourceRepo = await createTestGitRepo();
      const targetDir = await createTempDir();
      bareRepoPath = new Path(targetDir.path, "bare.git");
      await client.clone(sourceRepo.path, bareRepoPath);
      sourceCleanup = sourceRepo.cleanup;
      targetCleanup = targetDir.cleanup;
    });

    afterEach(async () => {
      await sourceCleanup();
      await targetCleanup();
    });

    it("getGitConfig exact key works on bare repository", async () => {
      await client.setBranchConfig(bareRepoPath, "test-branch", "codehydra.base", "main");

      const value = await readBranchConfig(client, bareRepoPath, "test-branch", "codehydra.base");

      expect(value).toBe("main");
    });

    it("getGitConfig regex works on bare repository", async () => {
      await client.setBranchConfig(bareRepoPath, "test-branch", "codehydra.base", "main");
      await client.setBranchConfig(bareRepoPath, "test-branch", "codehydra.note", "a note");

      const configs = await client.getGitConfig(bareRepoPath, {
        regex: "^branch\\..*\\.codehydra\\.",
      });

      expect(Object.fromEntries(configs)).toEqual({
        "branch.test-branch.codehydra.base": "main",
        "branch.test-branch.codehydra.note": "a note",
      });
    });

    it("unsetBranchConfig works on bare repository", async () => {
      await client.setBranchConfig(bareRepoPath, "test-branch", "codehydra.base", "main");
      await client.unsetBranchConfig(bareRepoPath, "test-branch", "codehydra.base");

      const value = await readBranchConfig(client, bareRepoPath, "test-branch", "codehydra.base");

      expect(value).toBeNull();
    });

    it("getGitConfig returns null for non-existent key on bare repo", async () => {
      const value = await readBranchConfig(
        client,
        bareRepoPath,
        "test-branch",
        "codehydra.nonexistent"
      );

      expect(value).toBeNull();
    });
  });

  /**
   * Git POSIX Path Output Verification
   *
   * This test verifies that git returns POSIX-style paths (forward slashes) even on Windows.
   * This is critical for the path normalization strategy:
   * - Git outputs: "C:/Users/..." (POSIX style)
   * - We can wrap directly with new Path() without conversion
   * - Avoids the current bug of converting to native then back to POSIX
   *
   * Note: On Unix, paths are already POSIX-style, so this test primarily matters for Windows CI.
   */
  describe("git POSIX path output format (raw git output)", () => {
    it("git worktree list --porcelain returns POSIX paths", async () => {
      // Test raw git output directly (bypass our client)
      const git = simpleGit(repoPath.toNative());
      const rawOutput = await git.raw(["worktree", "list", "--porcelain"]);

      // Parse worktree paths from raw output
      const lines = rawOutput.split("\n");
      const worktreePaths: string[] = [];
      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          worktreePaths.push(line.substring("worktree ".length));
        }
      }

      expect(worktreePaths.length).toBeGreaterThanOrEqual(1);

      for (const wtPath of worktreePaths) {
        // Git on all platforms returns forward slashes (POSIX format)
        // Even on Windows: "C:/Users/..." not "C:\Users\..."
        expect(wtPath).not.toContain("\\");
        // Path should be absolute
        expect(nodePath.isAbsolute(wtPath)).toBe(true);
        // Raw git output should be directly usable with Path class
        expect(() => new Path(wtPath)).not.toThrow();
      }
    });

    it("git rev-parse --show-toplevel returns POSIX path", async () => {
      // Test raw git output for repository root
      const git = simpleGit(repoPath.toNative());
      const rawOutput = await git.raw(["rev-parse", "--show-toplevel"]);
      const rootPath = rawOutput.trim();

      // Git returns POSIX format on all platforms
      expect(rootPath).not.toContain("\\");
      // Path should be absolute
      expect(nodePath.isAbsolute(rootPath)).toBe(true);
      // Should be directly usable with Path class
      expect(() => new Path(rootPath)).not.toThrow();
    });
  });

  /**
   * Long Path Handling (Windows MAX_PATH workaround)
   *
   * On Windows, paths exceeding 260 characters (MAX_PATH) can cause failures.
   * The client configures git with core.longpaths=true to handle this.
   * These tests verify git operations work with paths exceeding 260 characters.
   */
  describe("long path handling", () => {
    // Generate path segments that will exceed 260 characters when combined
    // Each segment is 25 characters, we use 12 segments = 300+ chars just for segments
    const longPathSegments = Array.from(
      { length: 12 },
      (_, i) => `deeply_nested_directory_${i.toString().padStart(2, "0")}`
    );

    it("handles paths exceeding 260 characters (Windows MAX_PATH)", async () => {
      // Create a deeply nested directory structure that exceeds MAX_PATH
      let currentPath = repoPath;

      for (const segment of longPathSegments) {
        currentPath = new Path(currentPath, segment);
      }

      // Verify the path exceeds 260 characters
      const fullPath = currentPath.toNative();
      expect(fullPath.length).toBeGreaterThan(260);

      // Create the directory structure
      await fs.mkdir(currentPath.toNative(), { recursive: true });

      // Create a file in the deeply nested directory
      const testFile = nodePath.join(currentPath.toNative(), "test-file.txt");
      await fs.writeFile(testFile, "test content for long path testing");

      // Git operations should work without errors despite long paths
      const status = await client.getStatus(repoPath);

      expect(status.isDirty).toBe(true);
      expect(status.untrackedCount).toBeGreaterThan(0);
    });
  });
});
