import {
  BaseAPI,
  Configuration,
  FetchError,
  ResponseError,
} from "../generated/runtime.js";
import type {
  ConfigurationParameters,
  RequestOpts,
} from "../generated/runtime.js";

export interface PrivateOpenApiTransportAdapter {
  send(request: RequestOpts): Promise<Response>;
}

class PrivateOpenApiTransport extends BaseAPI {
  send(request: RequestOpts): Promise<Response> {
    return this.request(request);
  }
}

export function createPrivateOpenApiTransport(
  configuration: ConfigurationParameters,
): PrivateOpenApiTransportAdapter {
  return new PrivateOpenApiTransport(new Configuration(configuration));
}

export function isOpenApiResponseError(error: unknown): error is ResponseError {
  return error instanceof ResponseError;
}

/**
 * The generated runtime wraps every rejected fetch in its own FetchError, which
 * would hide the RevKeenTimeoutError or RevKeenError our transport threw.
 */
export function unwrapFetchError(error: unknown): unknown {
  return error instanceof FetchError ? error.cause : error;
}
