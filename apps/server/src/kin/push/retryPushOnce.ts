import * as Effect from "effect/Effect";

export const isRetryablePushServerError = (status: number) => status === 500 || status === 503;

// A second response is final; a retry and credential recovery cannot chain. A 429 is never retried.
export const retryPushOnce = <A extends { readonly status: number }>(
  attempt: Effect.Effect<A>,
  recover: (result: A) => Effect.Effect<A>,
) =>
  Effect.flatMap(attempt, (result) =>
    result.status === 0 || isRetryablePushServerError(result.status) ? attempt : recover(result),
  );
