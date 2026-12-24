import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("CLI prints the installed package version", async () => {
  const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  for (const option of ["--version", "-v"]) {
    const result = spawnSync(process.execPath, [cliPath, option], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${metadata.version}\n`);
  }
});

test("CLI entry point prints concise errors for invalid command lines", async () => {
  const previousArgv = process.argv;
  const previousExitCode = process.exitCode;
  const previousWrite = process.stderr.write;
  let stderr = "";
  process.argv = [process.execPath, resolve(fileURLToPath(new URL("../dist/cli.js", import.meta.url))), "--invalid"];
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    await import("../dist/cli.js");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(stderr, /httpd: Unknown option: --invalid/);
    assert.match(stderr, /Run httpd --help for usage\./);
    assert.equal(process.exitCode, 1);
  } finally {
    process.argv = previousArgv;
    process.stderr.write = previousWrite;
    process.exitCode = previousExitCode;
  }
});

test("CLI entry point runs when invoked through a symlink", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "httpd-cli-"));
  try {
    const symlinkPath = join(directory, "httpd");
    const cliPath = resolve(fileURLToPath(new URL("../dist/cli.js", import.meta.url)));
    await symlink(cliPath, symlinkPath);

    const result = spawnSync(process.execPath, [symlinkPath, "--help"], { encoding: "utf8" });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
