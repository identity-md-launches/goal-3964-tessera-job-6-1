/**
 * PostgreSQL storage of private admission evidence (../admission-private.ts).
 *
 * The table is made by its own migration track inside the first writer transaction
 * that records evidence, under the writer lock, and commits or rolls back with the
 * decision. No statement of the public store or of intake reads it.
 */
import { PersistenceError } from "../contracts.js";
import type { AdmissionEvidenceRows, IntakeBackend } from "../intake-state.js";
import { ADMISSION_PRIVATE_MIGRATIONS, applyPrivateSchema, privateSchemaState } from "./migrations.js";
import { integrity, type Session } from "./sql.js";

type Run = <T>(body: (session: Session) => Promise<T>) => Promise<T>;

const HISTORY = "tessera_admission_private_migrations";

const rowsOf = (session: Session): AdmissionEvidenceRows => ({
  async evidence(decisionRevisionId) {
    const [row] = await session.query<{ canonical: string }>(
      "SELECT canonical FROM tessera_admission_evidence WHERE decision_revision_id = $1", [decisionRevisionId]);
    return row === undefined ? null : row.canonical;
  },
  async putEvidence(decisionRevisionId, text) {
    await session.query("INSERT INTO tessera_admission_evidence (decision_revision_id, canonical) VALUES ($1, $2)",
      [decisionRevisionId, text]);
  },
});

/** What a lookup sees before any decision recorded evidence. */
const ABSENT: AdmissionEvidenceRows = {
  evidence: async () => null,
  putEvidence: async () => { throw new PersistenceError("integrity", "private admission storage is missing"); },
};

/** One per open store; `bind` once per transaction. With `migrate` false the tables are never created. */
export function createPostgresAdmissionEvidence(migrate: boolean): { bind(run: Run): IntakeBackend["admission"] } {
  /** The track was seen complete by a transaction that did not apply it itself; tables are never dropped. */
  let ready = false;
  return {
    bind(run) {
      let rows: AdmissionEvidenceRows | undefined;
      return (write, fn) => run(async (session) => {
        if (rows === undefined && !ready) {
          const { present, pending } = await privateSchemaState(session, ADMISSION_PRIVATE_MIGRATIONS, HISTORY);
          if (pending === undefined) {
            ready = true;
          } else if (!write && !present) {
            return fn(ABSENT);
          } else if (!write || !migrate) {
            throw integrity(`private admission migration ${pending.version} has not been applied`);
          } else {
            await applyPrivateSchema(session, ADMISSION_PRIVATE_MIGRATIONS, HISTORY);
          }
        }
        return fn(rows ??= rowsOf(session));
      });
    },
  };
}
