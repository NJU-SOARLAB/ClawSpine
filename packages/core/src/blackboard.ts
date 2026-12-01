import {
  cloneJson,
  stableJson,
  type JsonObject,
  type JsonValue,
  type PrincipalId,
} from "./types.js";

export interface BlackboardAclEntry {
  /** A path grants access to itself and all of its descendants. */
  readonly read?: readonly string[];
  /** A path grants access to itself and all of its descendants. */
  readonly write?: readonly string[];
}

/** `*` can be used as a default principal and as a whole-board path. */
export type BlackboardAcl = Readonly<Record<PrincipalId | "*", BlackboardAclEntry>>;

export type BlackboardOperation =
  | { readonly type: "set"; readonly path: string; readonly value: JsonValue }
  | { readonly type: "delete"; readonly path: string };

export interface BlackboardChange {
  readonly revision: number;
  readonly principalId: PrincipalId;
  readonly timestampMs: number;
  readonly operations: readonly BlackboardOperation[];
}

export interface BlackboardCommit {
  readonly changed: boolean;
  readonly previousRevision: number;
  readonly revision: number;
  readonly change?: BlackboardChange;
}

export interface BlackboardSnapshot {
  readonly revision: number;
  readonly data: JsonObject;
}

export interface BlackboardDelta {
  readonly fromRevision: number;
  readonly toRevision: number;
  /** True when older changes no longer fit in the bounded change log. */
  readonly truncated: boolean;
  readonly changes: readonly BlackboardChange[];
}

export interface BlackboardOptions {
  readonly initial?: JsonObject;
  readonly acl?: BlackboardAcl;
  readonly changeLogCapacity?: number;
  readonly now?: () => number;
}

export class BlackboardAccessError extends Error {
  readonly principalId: PrincipalId;
  readonly operation: "read" | "write";
  readonly path: string;

  constructor(principalId: PrincipalId, operation: "read" | "write", path: string) {
    super(`Principal '${principalId}' cannot ${operation} blackboard path '${path}'`);
    this.name = "BlackboardAccessError";
    this.principalId = principalId;
    this.operation = operation;
    this.path = path;
  }
}

export class BlackboardRevisionConflictError extends Error {
  readonly expectedRevision: number;
  readonly actualRevision: number;

  constructor(expectedRevision: number, actualRevision: number) {
    super(
      `Blackboard revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
    );
    this.name = "BlackboardRevisionConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class BlackboardPathError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`Invalid blackboard path '${path}': ${reason}`);
    this.name = "BlackboardPathError";
    this.path = path;
  }
}

const FORBIDDEN_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Revisioned JSON blackboard with deny-by-default path ACLs.
 *
 * Multi-operation commits validate authorization and revision before applying
 * anything, so callers never observe a partially written command.
 */
export class Blackboard {
  readonly #acl: BlackboardAcl;
  readonly #changeLogCapacity: number;
  readonly #now: () => number;
  #data: JsonObject;
  #revision = 0;
  #changes: BlackboardChange[] = [];

  constructor(options: BlackboardOptions = {}) {
    const capacity = options.changeLogCapacity ?? 1_000;
    if (!Number.isSafeInteger(capacity) || capacity < 0) {
      throw new RangeError("changeLogCapacity must be a non-negative safe integer");
    }
    this.#acl = normalizeAcl(options.acl ?? {});
    this.#changeLogCapacity = capacity;
    this.#now = options.now ?? Date.now;
    const initial = options.initial ?? {};
    validateObjectKeys(initial);
    this.#data = cloneJson(initial);
  }

  get revision(): number {
    return this.#revision;
  }

  canRead(principalId: PrincipalId, path: string): boolean {
    validatePath(path);
    return this.#isAllowed(principalId, "read", path);
  }

  canWrite(principalId: PrincipalId, path: string): boolean {
    validatePath(path);
    return this.#isAllowed(principalId, "write", path);
  }

  read(principalId: PrincipalId, path: string): JsonValue | undefined {
    const segments = validatePath(path);
    this.#assertAllowed(principalId, "read", path);
    const value = getAtPath(this.#data, segments);
    return value === undefined ? undefined : cloneJson(value);
  }

  snapshot(principalId: PrincipalId): BlackboardSnapshot {
    const visible: JsonObject = {};
    for (const [path, value] of flattenLeaves(this.#data)) {
      if (this.#isAllowed(principalId, "read", path)) {
        setAtPath(visible, validatePath(path), cloneJson(value));
      }
    }
    return { revision: this.#revision, data: visible };
  }

  commit(
    principalId: PrincipalId,
    operations: readonly BlackboardOperation[],
    expectedRevision?: number,
  ): BlackboardCommit {
    const validated = operations.map((operation) => ({
      operation,
      segments: validatePath(operation.path),
    }));
    for (const { operation } of validated) {
      this.#assertAllowed(principalId, "write", operation.path);
    }
    if (expectedRevision !== undefined && expectedRevision !== this.#revision) {
      throw new BlackboardRevisionConflictError(expectedRevision, this.#revision);
    }

    const previousRevision = this.#revision;
    const next = cloneJson(this.#data);
    for (const { operation, segments } of validated) {
      if (operation.type === "set") {
        setAtPath(next, segments, cloneJson(operation.value));
      } else {
        deleteAtPath(next, segments);
      }
    }

    if (stableJson(next) === stableJson(this.#data)) {
      return { changed: false, previousRevision, revision: previousRevision };
    }

    this.#data = next;
    this.#revision += 1;
    const change: BlackboardChange = {
      revision: this.#revision,
      principalId,
      timestampMs: this.#now(),
      operations: operations.map(cloneOperation),
    };
    if (this.#changeLogCapacity > 0) {
      this.#changes.push(change);
      if (this.#changes.length > this.#changeLogCapacity) {
        this.#changes.splice(0, this.#changes.length - this.#changeLogCapacity);
      }
    }
    return {
      changed: true,
      previousRevision,
      revision: this.#revision,
      change: cloneChange(change),
    };
  }

  changesSince(principalId: PrincipalId, revision: number): BlackboardDelta {
    if (!Number.isSafeInteger(revision) || revision < 0 || revision > this.#revision) {
      throw new RangeError(`revision must be between 0 and ${this.#revision}`);
    }
    const earliestAvailable = this.#changes[0]?.revision ?? this.#revision + 1;
    const truncated = revision < this.#revision && revision < earliestAvailable - 1;
    const changes: BlackboardChange[] = [];
    for (const change of this.#changes) {
      if (change.revision <= revision) {
        continue;
      }
      const operations = change.operations.filter((operation) =>
        this.#isAllowed(principalId, "read", operation.path),
      );
      if (operations.length > 0) {
        changes.push({
          revision: change.revision,
          principalId: change.principalId,
          timestampMs: change.timestampMs,
          operations: operations.map(cloneOperation),
        });
      }
    }
    return {
      fromRevision: revision,
      toRevision: this.#revision,
      truncated,
      changes,
    };
  }

  #assertAllowed(
    principalId: PrincipalId,
    operation: "read" | "write",
    path: string,
  ): void {
    if (!this.#isAllowed(principalId, operation, path)) {
      throw new BlackboardAccessError(principalId, operation, path);
    }
  }

  #isAllowed(
    principalId: PrincipalId,
    operation: "read" | "write",
    path: string,
  ): boolean {
    const entries = [this.#acl["*"], this.#acl[principalId]];
    return entries.some((entry) =>
      entry?.[operation]?.some(
        (allowedPath) => allowedPath === "*" || pathIsWithin(path, allowedPath),
      ),
    );
  }
}

function validatePath(path: string): string[] {
  if (path.length === 0) {
    throw new BlackboardPathError(path, "path cannot be empty");
  }
  const segments = path.split(".");
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new BlackboardPathError(path, "segments cannot be empty");
    }
    if (FORBIDDEN_SEGMENTS.has(segment)) {
      throw new BlackboardPathError(path, `segment '${segment}' is not permitted`);
    }
  }
  return segments;
}

function normalizeAcl(acl: BlackboardAcl): BlackboardAcl {
  const output: Record<string, BlackboardAclEntry> = {};
  for (const [principalId, entry] of Object.entries(acl)) {
    const normalizePaths = (paths: readonly string[] | undefined): readonly string[] | undefined => {
      if (paths === undefined) {
        return undefined;
      }
      for (const path of paths) {
        if (path !== "*") {
          validatePath(path);
        }
      }
      return Object.freeze([...new Set(paths)]);
    };
    const read = normalizePaths(entry.read);
    const write = normalizePaths(entry.write);
    Object.defineProperty(output, principalId, {
      value: Object.freeze({
        ...(read === undefined ? {} : { read }),
        ...(write === undefined ? {} : { write }),
      }),
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return Object.freeze(output);
}

function validateObjectKeys(value: JsonValue, parentPath = ""): void {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const path = parentPath.length === 0 ? key : `${parentPath}.${key}`;
    if (key.includes(".")) {
      throw new BlackboardPathError(path, "object keys cannot contain '.'");
    }
    validatePath(path);
    validateObjectKeys(child, path);
  }
}

function pathIsWithin(path: string, allowedPath: string): boolean {
  validatePath(allowedPath);
  return path === allowedPath || path.startsWith(`${allowedPath}.`);
}

function getAtPath(root: JsonObject, segments: readonly string[]): JsonValue | undefined {
  let current: JsonValue = root;
  for (const segment of segments) {
    if (
      current === null ||
      Array.isArray(current) ||
      typeof current !== "object" ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return undefined;
    }
    current = current[segment]!;
  }
  return current;
}

function setAtPath(root: JsonObject, segments: readonly string[], value: JsonValue): void {
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]!;
    const existing = current[segment];
    if (existing === null || Array.isArray(existing) || typeof existing !== "object") {
      const child: JsonObject = {};
      current[segment] = child;
      current = child;
    } else {
      current = existing;
    }
  }
  current[segments.at(-1)!] = value;
}

function deleteAtPath(root: JsonObject, segments: readonly string[]): void {
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const next = current[segments[index]!];
    if (next === null || Array.isArray(next) || typeof next !== "object") {
      return;
    }
    current = next;
  }
  delete current[segments.at(-1)!];
}

function flattenLeaves(root: JsonObject): Array<readonly [string, JsonValue]> {
  const output: Array<readonly [string, JsonValue]> = [];
  const visit = (value: JsonValue, path: string): void => {
    if (
      value !== null &&
      !Array.isArray(value) &&
      typeof value === "object" &&
      Object.keys(value).length > 0
    ) {
      for (const [key, child] of Object.entries(value)) {
        visit(child, path.length === 0 ? key : `${path}.${key}`);
      }
      return;
    }
    if (path.length > 0) {
      output.push([path, value]);
    }
  };
  visit(root, "");
  return output;
}

function cloneOperation(operation: BlackboardOperation): BlackboardOperation {
  return operation.type === "set"
    ? { type: "set", path: operation.path, value: cloneJson(operation.value) }
    : { type: "delete", path: operation.path };
}

function cloneChange(change: BlackboardChange): BlackboardChange {
  return {
    revision: change.revision,
    principalId: change.principalId,
    timestampMs: change.timestampMs,
    operations: change.operations.map(cloneOperation),
  };
}
