import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register } from "./support/admission/r2-reassess.mjs";

register(openMemory, "memory");
register(openPgliteStore, "PGlite");
