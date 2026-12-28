import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("public admission receipts and discovery compile against emitted declarations", () => {
  const result = spawnSync(process.execPath, [
    "node_modules/typescript/bin/tsc", "--ignoreConfig", "--noEmit", "--strict",
    "--target", "ES2024", "--module", "NodeNext", "--moduleResolution", "NodeNext",
    "--types", "node", "--pretty", "false", "test/support/admission/r2-types/consumer.mts",
  ], { cwd: new URL("../", import.meta.url), encoding: "utf8" });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
