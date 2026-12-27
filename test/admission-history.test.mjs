import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register } from "./support/admission/history.mjs";

register(openMemory, "memory");
register(openPgliteStore, "PGlite");
