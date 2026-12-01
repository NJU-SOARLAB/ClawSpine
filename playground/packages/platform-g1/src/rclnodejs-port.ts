import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  RosPort,
  RosPublisher,
  RosQosProfile,
  RosSubscription,
  RosTopic,
} from "./ros-port.js";

interface NativePublisher {
  publish(message: unknown): void;
}

interface NativeSubscription {}

interface NativeNode {
  spin(timeout?: number): void;
  createPublisher(
    messageType: string,
    topicName: string,
    options: { qos: unknown },
  ): NativePublisher;
  createSubscription(
    messageType: string,
    topicName: string,
    options: { qos: unknown },
    listener: (message: unknown) => void,
  ): NativeSubscription;
  destroyPublisher(publisher: NativePublisher): void;
  destroySubscription(subscription: NativeSubscription): void;
  destroy(): void;
}

interface NativeQosConstructor {
  new(history: number, depth: number, reliability: number, durability: number): unknown;
  readonly HistoryPolicy: {
    readonly RMW_QOS_POLICY_HISTORY_KEEP_LAST: number;
  };
  readonly ReliabilityPolicy: {
    readonly RMW_QOS_POLICY_RELIABILITY_RELIABLE: number;
    readonly RMW_QOS_POLICY_RELIABILITY_BEST_EFFORT: number;
  };
  readonly DurabilityPolicy: {
    readonly RMW_QOS_POLICY_DURABILITY_VOLATILE: number;
    readonly RMW_QOS_POLICY_DURABILITY_TRANSIENT_LOCAL: number;
  };
}

interface RclnodejsApi {
  readonly Node: new(nodeName: string) => NativeNode;
  readonly QoS: NativeQosConstructor;
  init(): Promise<void>;
  shutdown(): void;
  removeSignalHandlers?(): void;
}

type RclnodejsModule = Partial<RclnodejsApi> & { readonly default?: RclnodejsApi };
type RclnodejsLoader = () => Promise<RclnodejsModule>;

export interface RclNodejsRosPortOptions {
  readonly nodeName?: string;
  readonly removeSignalHandlers?: boolean;
  /** Test seam; production resolves the optional peer dependency rclnodejs@2.1.1. */
  readonly loadModule?: RclnodejsLoader;
}

/**
 * Production ROS 2 transport backed by rclnodejs 2.1.1.
 *
 * The import remains lazy so native ROS binaries are not needed to typecheck or
 * unit-test this package. A production process must install rclnodejs@2.1.1 and
 * source its ROS 2 environment before calling start().
 */
export class RclNodejsRosPort implements RosPort {
  readonly #nodeName: string;
  readonly #loadModule: RclnodejsLoader;
  readonly #removeSignalHandlers: boolean;
  readonly #subscriptions = new Set<RosSubscription>();
  readonly #publishers = new Set<RosPublisher<unknown>>();
  #api: RclnodejsApi | undefined;
  #node: NativeNode | undefined;
  #closed = false;

  constructor(options: RclNodejsRosPortOptions = {}) {
    this.#nodeName = options.nodeName ?? "clawspine_platform_g1";
    this.#loadModule = options.loadModule ?? loadRclnodejs;
    this.#removeSignalHandlers = options.removeSignalHandlers ?? false;
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("RclNodejsRosPort is closed");
    if (this.#node !== undefined) return;
    const namespace = await this.#loadModule();
    const api = namespace.default ?? asApi(namespace);
    await api.init();
    if (this.#removeSignalHandlers) api.removeSignalHandlers?.();
    try {
      const node = new api.Node(this.#nodeName);
      node.spin();
      this.#api = api;
      this.#node = node;
    } catch (error) {
      api.shutdown();
      throw error;
    }
  }

  async subscribe<T>(
    topic: RosTopic<T>,
    listener: (message: T) => void,
  ): Promise<RosSubscription> {
    const node = this.#requireNode();
    const subscription = node.createSubscription(
      topic.type,
      topic.name,
      { qos: this.#nativeQos(topic.qos) },
      (message) => listener(message as T),
    );
    let active = true;
    const handle: RosSubscription = {
      close: () => {
        if (!active) return;
        active = false;
        this.#subscriptions.delete(handle);
        if (this.#node === node) node.destroySubscription(subscription);
      },
    };
    this.#subscriptions.add(handle);
    return handle;
  }

  async createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>> {
    const node = this.#requireNode();
    const publisher = node.createPublisher(
      topic.type,
      topic.name,
      { qos: this.#nativeQos(topic.qos) },
    );
    let active = true;
    const handle: RosPublisher<T> = {
      topic,
      publish: (message) => {
        if (!active) throw new Error(`ROS publisher '${topic.name}' is closed`);
        publisher.publish(message);
      },
      close: () => {
        if (!active) return;
        active = false;
        this.#publishers.delete(handle as RosPublisher<unknown>);
        if (this.#node === node) node.destroyPublisher(publisher);
      },
    };
    this.#publishers.add(handle as RosPublisher<unknown>);
    return handle;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const subscription of [...this.#subscriptions]) await subscription.close();
    for (const publisher of [...this.#publishers]) await publisher.close();
    this.#subscriptions.clear();
    this.#publishers.clear();
    const node = this.#node;
    const api = this.#api;
    this.#node = undefined;
    this.#api = undefined;
    node?.destroy();
    api?.shutdown();
  }

  #nativeQos(qos: RosQosProfile): unknown {
    const Qos = this.#requireApi().QoS;
    return new Qos(
      Qos.HistoryPolicy.RMW_QOS_POLICY_HISTORY_KEEP_LAST,
      qos.depth,
      qos.reliability === "best_effort"
        ? Qos.ReliabilityPolicy.RMW_QOS_POLICY_RELIABILITY_BEST_EFFORT
        : Qos.ReliabilityPolicy.RMW_QOS_POLICY_RELIABILITY_RELIABLE,
      qos.durability === "transient_local"
        ? Qos.DurabilityPolicy.RMW_QOS_POLICY_DURABILITY_TRANSIENT_LOCAL
        : Qos.DurabilityPolicy.RMW_QOS_POLICY_DURABILITY_VOLATILE,
    );
  }

  #requireNode(): NativeNode {
    if (this.#node === undefined) throw new Error("RclNodejsRosPort is not started");
    return this.#node;
  }

  #requireApi(): RclnodejsApi {
    if (this.#api === undefined) throw new Error("RclNodejsRosPort is not started");
    return this.#api;
  }
}

/** Resolve the native peer from this package, or an explicit trusted deployment profile. */
export function resolveRclnodejsEntry(
  anchor = process.env.CLAWSPINE_RCLNODEJS_RESOLVE_FROM,
): string {
  if (anchor !== undefined) {
    const invalid = "CLAWSPINE_RCLNODEJS_RESOLVE_FROM must be an absolute path to an existing package.json manifest";
    if (!isAbsolute(anchor) || basename(anchor) !== "package.json") throw new Error(invalid);
    try {
      if (!statSync(anchor).isFile()) throw new Error("manifest is not a file");
      const manifest: unknown = JSON.parse(readFileSync(anchor, "utf8"));
      if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
        throw new Error("manifest must be a JSON object");
      }
    } catch (error) {
      throw new Error(invalid, { cause: error });
    }
  }
  try {
    const require = createRequire(anchor ?? import.meta.url);
    const manifest = JSON.parse(readFileSync(require.resolve("rclnodejs/package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
    if (manifest.name !== "rclnodejs" || manifest.version !== "2.1.1") {
      throw new Error("resolved native peer must be exactly rclnodejs@2.1.1");
    }
    // Import the physical pnpm-store entry so its transitive native dependencies
    // resolve locally. The launcher need not alter resolution globally using
    // --preserve-symlinks, which breaks DSH's own platform-specific native addon.
    return realpathSync(require.resolve("rclnodejs"));
  } catch (error) {
    throw new Error(
      `Cannot resolve rclnodejs@2.1.1 from ${anchor === undefined ? "the platform package" : "CLAWSPINE_RCLNODEJS_RESOLVE_FROM profile"}; install that exact optional peer there`,
      { cause: error },
    );
  }
}

async function loadRclnodejs(): Promise<RclnodejsModule> {
  const physicalEntry = resolveRclnodejsEntry();
  try {
    return await import(pathToFileURL(physicalEntry).href) as RclnodejsModule;
  } catch (error) {
    throw new Error(
      "rclnodejs@2.1.1 is required for production ROS 2 operation; install it and source ROS 2",
      { cause: error },
    );
  }
}

function asApi(namespace: Partial<RclnodejsApi>): RclnodejsApi {
  if (
    namespace.Node === undefined ||
    namespace.QoS === undefined ||
    namespace.init === undefined ||
    namespace.shutdown === undefined
  ) {
    throw new TypeError("Loaded rclnodejs module does not expose the expected 2.1.1 API");
  }
  return namespace as RclnodejsApi;
}
