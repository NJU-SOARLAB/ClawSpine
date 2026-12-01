import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import {
  InMemoryMissionDomainStore,
  cloneJson,
  stableJson,
  type CreateMissionInput,
  type JsonObject,
  type JsonValue,
  type MissionDomainStore,
  type MissionListFilter,
  type MissionRecord,
  type RobotId,
  type RunId,
  type UpdateMissionInput,
} from "@clawspine/core";

const FORMAT = "clawspine-mission-journal";
const FORMAT_VERSION = 1;
const DEFAULT_COMPLETED_RETENTION = 1_000;
const DEFAULT_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;

export type MissionStorePersistenceErrorCode =
  | "INVALID_MISSION_STORE_CONFIG"
  | "MISSION_STORE_CORRUPT"
  | "MISSION_STORE_EXTERNAL_CONFLICT"
  | "MISSION_STORE_IO";

export class MissionStorePersistenceError extends Error {
  constructor(
    readonly code: MissionStorePersistenceErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message, options);
    this.name = "MissionStorePersistenceError";
  }
}

export interface AtomicJsonMissionStoreOptions {
  /** Absolute path to the authority snapshot. No file is written until mutation. */
  readonly path: string;
  readonly completedRetention?: number;
  readonly maxSnapshotBytes?: number;
  readonly now?: () => number;
}

interface CreateOperation {
  readonly kind: "create";
  readonly atMs: number;
  readonly input: CreateMissionInput;
}

interface UpdateOperation {
  readonly kind: "update";
  readonly atMs: number;
  readonly input: UpdateMissionInput;
}

type JournalOperation = CreateOperation | UpdateOperation;

interface LoadedJournal {
  readonly operations: readonly JournalOperation[];
  readonly rawToken: string | undefined;
}

/**
 * Synchronous mission authority backed by an atomic, checksummed operation snapshot.
 *
 * The operation journal is replayed through the domain store itself, so restart
 * preserves timestamps, revisions, original-create idempotency, transitions,
 * and bounded terminal retention without a second implementation of domain rules.
 */
export class AtomicJsonMissionStore implements MissionDomainStore {
  readonly #path: string;
  readonly #completedRetention: number;
  readonly #maxSnapshotBytes: number;
  readonly #now: () => number;
  #operations: readonly JournalOperation[];
  #store: InMemoryMissionDomainStore;
  #rawToken: string | undefined;
  #temporarySequence = 0;

  constructor(options: AtomicJsonMissionStoreOptions) {
    this.#path = normalizePath(options.path);
    this.#completedRetention = positiveInteger(
      options.completedRetention ?? DEFAULT_COMPLETED_RETENTION,
      "completedRetention",
    );
    this.#maxSnapshotBytes = positiveInteger(
      options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
      "maxSnapshotBytes",
    );
    this.#now = options.now ?? Date.now;

    const loaded = this.#load();
    this.#operations = loaded.operations;
    this.#rawToken = loaded.rawToken;
    this.#store = replayJournal(this.#operations, this.#completedRetention);
  }

  create(input: CreateMissionInput): MissionRecord {
    const before = this.#store.read(input.robotId, input.missionRunId);
    const operation: CreateOperation = {
      kind: "create",
      atMs: this.#checkedNow(),
      input: copyCreate(input),
    };
    const candidateOperations = Object.freeze([...this.#operations, operation]);
    const candidate = replayJournal(candidateOperations, this.#completedRetention);
    const result = candidate.read(input.robotId, input.missionRunId);
    if (result === undefined) throw new Error("mission create replay produced no record");
    if (before !== undefined && recordsEqual(before, result)) return before;
    this.#commit(candidateOperations, candidate);
    return result;
  }

  read(robotId: RobotId, missionRunId: RunId): MissionRecord | undefined {
    return this.#store.read(robotId, missionRunId);
  }

  list(filter: MissionListFilter = {}): readonly MissionRecord[] {
    return this.#store.list(filter);
  }

  update(input: UpdateMissionInput): MissionRecord {
    const before = this.#store.read(input.robotId, input.missionRunId);
    const operation: UpdateOperation = {
      kind: "update",
      atMs: this.#checkedNow(),
      input: copyUpdate(input),
    };
    const candidateOperations = Object.freeze([...this.#operations, operation]);
    const candidate = replayJournal(candidateOperations, this.#completedRetention);
    const result = candidate.read(input.robotId, input.missionRunId);
    if (result === undefined) throw new Error("mission update replay produced no record");
    if (before !== undefined && recordsEqual(before, result)) return before;
    this.#commit(candidateOperations, candidate);
    return result;
  }

  #checkedNow(): number {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new MissionStorePersistenceError(
        "INVALID_MISSION_STORE_CONFIG",
        "mission store clock must return a non-negative epoch millisecond",
      );
    }
    return value;
  }

  #load(): LoadedJournal {
    if (!existsSync(this.#path)) {
      return { operations: Object.freeze([]), rawToken: undefined };
    }
    try {
      const stat = lstatSync(this.#path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new MissionStorePersistenceError(
          "MISSION_STORE_CORRUPT",
          `mission store path must be a regular non-symlink file: ${this.#path}`,
        );
      }
      if (stat.size > this.#maxSnapshotBytes) {
        throw new MissionStorePersistenceError(
          "MISSION_STORE_CORRUPT",
          `mission store snapshot exceeds maxSnapshotBytes (${stat.size} > ${this.#maxSnapshotBytes})`,
        );
      }
      const raw = readFileSync(this.#path, "utf8");
      const operations = parseSnapshot(raw, this.#completedRetention);
      // Replay during construction is a semantic integrity check in addition to checksum validation.
      replayJournal(operations, this.#completedRetention);
      return { operations, rawToken: rawDigest(raw) };
    } catch (error) {
      if (error instanceof MissionStorePersistenceError) throw error;
      throw new MissionStorePersistenceError(
        "MISSION_STORE_CORRUPT",
        `cannot load mission store snapshot ${this.#path}`,
        { cause: error },
      );
    }
  }

  #commit(
    operations: readonly JournalOperation[],
    candidate: InMemoryMissionDomainStore,
  ): void {
    const compactedOperations = compactJournal(operations, candidate);
    const compactedStore = replayJournal(compactedOperations, this.#completedRetention);
    if (!recordListsEqual(candidate.list(), compactedStore.list())) {
      throw new MissionStorePersistenceError(
        "MISSION_STORE_IO",
        "mission journal compaction did not preserve authoritative state",
      );
    }
    const raw = encodeSnapshot(compactedOperations, this.#completedRetention);
    if (Buffer.byteLength(raw, "utf8") > this.#maxSnapshotBytes) {
      throw new MissionStorePersistenceError(
        "MISSION_STORE_IO",
        `mission store snapshot would exceed maxSnapshotBytes (${this.#maxSnapshotBytes})`,
      );
    }

    const parent = dirname(this.#path);
    try {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      this.#assertDiskUnchanged();
      const temporary = join(
        parent,
        `.${basename(this.#path)}.clawspine-${process.pid}-${++this.#temporarySequence}.tmp`,
      );
      let descriptor: number | undefined;
      let renamed = false;
      try {
        descriptor = openSync(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
          0o600,
        );
        writeFileSync(descriptor, raw, "utf8");
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = undefined;

        // Detect a competing writer that committed while this snapshot was being serialized.
        this.#assertDiskUnchanged();
        renameSync(temporary, this.#path);
        renamed = true;
        fsyncDirectory(parent);
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
        if (!renamed) {
          try {
            unlinkSync(temporary);
          } catch {
            // A missing temporary file needs no recovery. The authoritative file is untouched.
          }
        }
      }
    } catch (error) {
      if (error instanceof MissionStorePersistenceError) throw error;
      throw new MissionStorePersistenceError(
        "MISSION_STORE_IO",
        `cannot commit mission store snapshot ${this.#path}`,
        { cause: error },
      );
    }

    this.#operations = compactedOperations;
    this.#store = compactedStore;
    this.#rawToken = rawDigest(raw);
  }

  #assertDiskUnchanged(): void {
    if (!existsSync(this.#path)) {
      if (this.#rawToken !== undefined) {
        throw new MissionStorePersistenceError(
          "MISSION_STORE_EXTERNAL_CONFLICT",
          "mission store snapshot disappeared after it was loaded",
        );
      }
      return;
    }
    const stat = lstatSync(this.#path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new MissionStorePersistenceError(
        "MISSION_STORE_EXTERNAL_CONFLICT",
        "mission store snapshot was replaced by a non-regular file",
      );
    }
    const token = rawDigest(readFileSync(this.#path, "utf8"));
    if (this.#rawToken === undefined || token !== this.#rawToken) {
      throw new MissionStorePersistenceError(
        "MISSION_STORE_EXTERNAL_CONFLICT",
        "mission store snapshot changed since this process loaded it",
      );
    }
  }
}

function normalizePath(value: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new MissionStorePersistenceError(
      "INVALID_MISSION_STORE_CONFIG",
      "mission store path must be a non-empty absolute path",
    );
  }
  if (!isAbsolute(value)) {
    throw new MissionStorePersistenceError(
      "INVALID_MISSION_STORE_CONFIG",
      "mission store path must be absolute; relative paths depend on process cwd",
    );
  }
  const normalized = resolve(value);
  if (normalized === dirname(normalized)) {
    throw new MissionStorePersistenceError(
      "INVALID_MISSION_STORE_CONFIG",
      "mission store path must identify a file, not a filesystem root",
    );
  }
  return normalized;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new MissionStorePersistenceError(
      "INVALID_MISSION_STORE_CONFIG",
      `${label} must be a positive safe integer`,
    );
  }
  return value;
}

function replayJournal(
  operations: readonly JournalOperation[],
  completedRetention: number,
): InMemoryMissionDomainStore {
  let replayNow = 0;
  const store = new InMemoryMissionDomainStore({
    completedRetention,
    now: () => replayNow,
  });
  for (const operation of operations) {
    replayNow = operation.atMs;
    if (operation.kind === "create") store.create(operation.input);
    else store.update(operation.input);
  }
  return store;
}

function copyCreate(input: CreateMissionInput): CreateMissionInput {
  return Object.freeze({
    robotId: input.robotId,
    missionRunId: input.missionRunId,
    ...(input.state === undefined ? {} : { state: input.state }),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.payload === undefined ? {} : { payload: cloneJson(input.payload) }),
  });
}

function copyUpdate(input: UpdateMissionInput): UpdateMissionInput {
  return Object.freeze({
    robotId: input.robotId,
    missionRunId: input.missionRunId,
    expectedRevision: input.expectedRevision,
    ...(input.state === undefined ? {} : { state: input.state }),
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...(input.payload === undefined ? {} : { payload: cloneJson(input.payload) }),
  });
}

function encodeSnapshot(
  operations: readonly JournalOperation[],
  completedRetention: number,
): string {
  const body: JsonObject = {
    format: FORMAT,
    version: FORMAT_VERSION,
    completedRetention,
    operations: operations.map(operationToJson),
  };
  return `${JSON.stringify({
    ...body,
    checksum: bodyChecksum(body),
  }, null, 2)}\n`;
}

function parseSnapshot(raw: string, expectedRetention: number): readonly JournalOperation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new MissionStorePersistenceError(
      "MISSION_STORE_CORRUPT",
      "mission store snapshot is not valid JSON",
      { cause: error },
    );
  }
  const root = exactObject(parsed, [
    "format",
    "version",
    "completedRetention",
    "operations",
    "checksum",
  ], "snapshot");
  if (root.format !== FORMAT || root.version !== FORMAT_VERSION) {
    throw corrupt("mission store snapshot format/version is unsupported");
  }
  if (root.completedRetention !== expectedRetention) {
    throw corrupt(
      `snapshot completedRetention ${String(root.completedRetention)} does not match configured ${expectedRetention}`,
    );
  }
  if (!Array.isArray(root.operations)) throw corrupt("snapshot operations must be an array");
  if (typeof root.checksum !== "string" || !CHECKSUM_PATTERN.test(root.checksum)) {
    throw corrupt("snapshot checksum must be a lowercase sha256 digest");
  }
  const body: JsonObject = {
    format: FORMAT,
    version: FORMAT_VERSION,
    completedRetention: expectedRetention,
    operations: cloneJson(root.operations as JsonValue[]),
  };
  if (bodyChecksum(body) !== root.checksum) {
    throw corrupt("mission store snapshot checksum mismatch");
  }
  return Object.freeze(root.operations.map((value, index) => parseOperation(value, index)));
}

function parseOperation(value: unknown, index: number): JournalOperation {
  const operation = exactObject(value, ["kind", "atMs", "input"], `operations[${index}]`);
  if (!Number.isSafeInteger(operation.atMs) || (operation.atMs as number) < 0) {
    throw corrupt(`operations[${index}].atMs must be a non-negative safe integer`);
  }
  if (operation.kind === "create") {
    return Object.freeze({
      kind: "create",
      atMs: operation.atMs as number,
      input: parseCreateInput(operation.input, index),
    });
  }
  if (operation.kind === "update") {
    return Object.freeze({
      kind: "update",
      atMs: operation.atMs as number,
      input: parseUpdateInput(operation.input, index),
    });
  }
  throw corrupt(`operations[${index}].kind is unknown`);
}

function parseCreateInput(value: unknown, index: number): CreateMissionInput {
  const input = subsetObject(
    value,
    ["robotId", "missionRunId"],
    ["state", "summary", "payload"],
    `operations[${index}].input`,
  );
  return copyCreate(input as unknown as CreateMissionInput);
}

function parseUpdateInput(value: unknown, index: number): UpdateMissionInput {
  const input = subsetObject(
    value,
    ["robotId", "missionRunId", "expectedRevision"],
    ["state", "summary", "payload"],
    `operations[${index}].input`,
  );
  return copyUpdate(input as unknown as UpdateMissionInput);
}

function operationToJson(operation: JournalOperation): JsonObject {
  return {
    kind: operation.kind,
    atMs: operation.atMs,
    input: cloneJson(operation.input as unknown as JsonObject),
  };
}

function exactObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) throw corrupt(`${label} must be a plain object`);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw corrupt(`${label} has unexpected or missing fields`);
  }
  return value;
}

function subsetObject(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) throw corrupt(`${label} must be a plain object`);
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key))
    || Object.keys(value).some((key) => !allowed.has(key))) {
    throw corrupt(`${label} has unexpected or missing fields`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function bodyChecksum(body: JsonObject): string {
  return createHash("sha256").update(stableJson(body)).digest("hex");
}

function rawDigest(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function recordsEqual(left: MissionRecord, right: MissionRecord): boolean {
  return stableJson(left as unknown as JsonObject) === stableJson(right as unknown as JsonObject);
}

function recordListsEqual(
  left: readonly MissionRecord[],
  right: readonly MissionRecord[],
): boolean {
  return stableJson(left as unknown as JsonValue) === stableJson(right as unknown as JsonValue);
}

/**
 * Drop operation epochs whose records have already left bounded domain
 * retention. For a reused robot/run key, only the most recent create matching
 * the current record's creation timestamp and its following updates survive.
 * Replaying the compacted result is checked before it becomes authoritative.
 */
function compactJournal(
  operations: readonly JournalOperation[],
  store: MissionDomainStore,
): readonly JournalOperation[] {
  const records = store.list();
  if (records.length === 0) return Object.freeze([]);
  const recordByKey = new Map(records.map((record) => [
    missionOperationKey(record.robotId, record.missionRunId),
    record,
  ]));
  const startByKey = new Map<string, number>();
  for (let index = operations.length - 1; index >= 0; index -= 1) {
    const operation = operations[index];
    if (operation === undefined || operation.kind !== "create") continue;
    const key = missionOperationKey(operation.input.robotId, operation.input.missionRunId);
    const record = recordByKey.get(key);
    if (record === undefined || startByKey.has(key)) continue;
    if (operation.atMs === record.createdAtMs) startByKey.set(key, index);
  }
  if (startByKey.size !== recordByKey.size) {
    throw new MissionStorePersistenceError(
      "MISSION_STORE_IO",
      "mission journal is missing the current record's create operation",
    );
  }
  return Object.freeze(operations.filter((operation, index) => {
    const key = missionOperationKey(operation.input.robotId, operation.input.missionRunId);
    const start = startByKey.get(key);
    return start !== undefined && index >= start;
  }));
}

function missionOperationKey(robotId: string, missionRunId: string): string {
  return `${robotId.length}:${robotId}${missionRunId}`;
}

function corrupt(message: string): MissionStorePersistenceError {
  return new MissionStorePersistenceError("MISSION_STORE_CORRUPT", message);
}

function fsyncDirectory(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
