import { describe } from "node:test";
import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register } from "./support/admission/outcomes.mjs";

describe("admission outcomes (memory)", () => register(openMemory));
describe("admission outcomes (PGlite)", () => register(openPgliteStore));
