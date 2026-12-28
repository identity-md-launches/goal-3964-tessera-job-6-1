import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";
import { register, registerMatching } from "./support/admission/r2-prose.mjs";

register(openMemory, "memory");
register(openPgliteStore, "PGlite");
registerMatching();
