import type { RemoteError } from "@clawspine/adapter-protocol";

export class AdapterClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AdapterClientError";
  }
}

export class ConnectionError extends AdapterClientError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

export class NegotiationError extends AdapterClientError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NegotiationError";
  }
}

export class DisconnectedError extends AdapterClientError {
  constructor(message = "adapter connection closed") {
    super(message);
    this.name = "DisconnectedError";
  }
}

export class CallTimeoutError extends AdapterClientError {
  readonly requestId: string;

  constructor(requestId: string, timeoutMs: number) {
    super(`call ${requestId} timed out after ${timeoutMs}ms`);
    this.name = "CallTimeoutError";
    this.requestId = requestId;
  }
}

export class CallCancelledError extends AdapterClientError {
  readonly requestId: string;

  constructor(requestId: string, message = "call cancelled") {
    super(message);
    this.name = "CallCancelledError";
    this.requestId = requestId;
  }
}

export class RemoteCallError extends AdapterClientError {
  readonly requestId: string;
  readonly remote: RemoteError;

  constructor(requestId: string, remote: RemoteError) {
    super(`${remote.code}: ${remote.message}`);
    this.name = "RemoteCallError";
    this.requestId = requestId;
    this.remote = remote;
  }
}

export class MediaFetchError extends AdapterClientError {
  readonly requestId: string;
  readonly mediaId: string;

  constructor(requestId: string, mediaId: string, message: string) {
    super(message);
    this.name = "MediaFetchError";
    this.requestId = requestId;
    this.mediaId = mediaId;
  }
}
