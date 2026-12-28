import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register } from "./support/admission/r2-access.mjs";

register(openMemory, "memory");
register(openPgliteStore, "PGlite");
