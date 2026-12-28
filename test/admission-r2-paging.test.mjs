import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register } from "./support/admission/r2-paging.mjs";

register(openMemory, "memory");
register(openPgliteStore, "PGlite");
