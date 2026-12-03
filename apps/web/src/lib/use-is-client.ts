import { useSyncExternalStore } from "react";

/** Nothing to subscribe to: the snapshot only differs between the server and the client. */
const subscribeNever = () => () => {};

/**
 * False on the server and in the hydration render, true after: for values
 * that only exist in the browser (the visitor's locale and timezone).
 */
export function useIsClient(): boolean {
  return useSyncExternalStore(subscribeNever, () => true, () => false);
}
