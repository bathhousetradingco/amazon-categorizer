import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

function checkMigrationList(input, version = "202607250010"){
  return spawnSync(
    process.execPath,
    ["scripts/remote-migration-recorded.mjs", version],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      input,
    },
  );
}

test("remote migration detection accepts the Unicode table renderer", () => {
  const result = checkMigrationList(`
    LOCAL         │ REMOTE         │ TIME (UTC)
    202607250009  │ 202607250009   │ 2026-07-25
    202607250010  │ 202607250010   │ 2026-07-25
  `);
  assert.equal(result.status, 0, result.stderr);
});

test("remote migration detection accepts the ASCII table renderer", () => {
  const result = checkMigrationList(`
    LOCAL         | REMOTE         | TIME (UTC)
    202607250009  | 202607250009   | 2026-07-25
                   | 202607250010   | 2026-07-25
  `);
  assert.equal(result.status, 0, result.stderr);
});

test("local-only migration entries do not count as remotely applied", () => {
  const result = checkMigrationList(`
    LOCAL         │ REMOTE         │ TIME (UTC)
    202607250010  │                │ 2026-07-25
  `);
  assert.equal(result.status, 1, result.stderr);
});

test("migration matching is exact rather than substring-based", () => {
  const result = checkMigrationList(`
    LOCAL           | REMOTE           | TIME (UTC)
    20260725001099  | 20260725001099   | 2026-07-25
  `);
  assert.equal(result.status, 1, result.stderr);
});
