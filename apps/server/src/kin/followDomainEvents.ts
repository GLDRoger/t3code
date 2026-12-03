import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

export const reconnect =
  (name: string, schedule?: Schedule.Schedule<unknown>) =>
  <A, E, R>(watch: Effect.Effect<A, E, R>) =>
    Effect.retry(watch, {
      schedule: schedule ?? Schedule.min([Schedule.exponential(1_000), Schedule.spaced(30_000)]),
      while: () => Effect.as(Effect.logWarning(`Kin ${name}: reconnecting stream.`), true),
    });
