import { register } from "./support/admission/privacy.mjs";
import { openMemory, openPgliteStore } from "./support/admission/fixtures.mjs";

register(openMemory);
register(openPgliteStore);
