import { describe } from "node:test";
import { register } from "./support/admission/atomicity.mjs";
import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";

for (const [name, open] of [["memory", openMemory], ["PGlite", openPgliteStore]]) {
  describe(`admission atomicity (${name})`, { concurrency: false }, () => register(open));
}
