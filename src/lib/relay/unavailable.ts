/**
 * The typed refusal of the gasless relay where it is not on this network
 * (see src/app/api/relay/route.ts). One shape, so a client can
 * tell "not available here" from a transient failure by `code`, not by text.
 */

/** The `code` of the refusal. */
export const RELAY_UNAVAILABLE_CODE = "relay_unavailable_on_network";

/** 501 Not Implemented: the server does not support this function here. */
export const RELAY_UNAVAILABLE_STATUS = 501;

export interface RelayUnavailable {
  error: string;
  code: typeof RELAY_UNAVAILABLE_CODE;
  sponsored: false;
}

export function relayUnavailable(): RelayUnavailable {
  return {
    error: "the gasless relay is not on this network",
    code: RELAY_UNAVAILABLE_CODE,
    sponsored: false,
  };
}
