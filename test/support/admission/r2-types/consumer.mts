import {
  discover, type AdmissionOperations, type AdmissionRecord, type AdmissionRecordType,
  type OperationReceipt, type RecordType, type RevisionRef, type StoreReader,
  type StoreTransaction, type WriteRequest,
} from "../../../../dist/persistence/index.js";

type Expected = RecordType | "admission-policy" | "archive-candidate" | "admission-assessment"
  | "admission-review" | "admission-decision" | "access-determination"
  | "admission-reassessment" | "core-archive-record" | "registry-archive-record";

declare const reader: StoreReader;
declare const expected: Expected;
declare const result: Awaited<ReturnType<AdmissionOperations["decide"]>>;

if (result.status === "succeeded") {
  const revision = result.receipt.revisions[0];
  if (revision.recordType === "admission-decision") revision.revisionId;
  const receipt: OperationReceipt = result.receipt;
  const ref: RevisionRef = receipt.revisions[0];
  const kind: Expected = ref.recordType;
  const allowed: typeof revision.recordType = expected;
}

const page = await discover(reader, { kind: "type", recordType: "admission-decision" });
for (const row of page.items) {
  if ("record" in row) {
    const allowed: typeof row.recordType = expected;
    const kind: Expected = row.recordType;
    if (row.recordType === "admission-decision") {
      const record: AdmissionRecord = row.record;
    }
  }
}

type Assert<T extends true> = T;
type AppendRow = Parameters<StoreTransaction["appendRevisions"]>[0][number];
type PublicApi = typeof import("../../../../dist/persistence/index.js");
type ClosedWrites = Assert<Extract<WriteRequest["records"][number]["recordType"], AdmissionRecordType> extends never ? true : false>;
type ClosedAppends = Assert<Extract<AppendRow["record"]["recordType"], AdmissionRecordType> extends never ? true : false>;
type PrivateHelper = Assert<"appendAdmissionRecords" extends keyof PublicApi ? false : true>;
type ClosedTags = Assert<Extract<AppendRow["recordType"], AdmissionRecordType> extends never ? true : false>;
