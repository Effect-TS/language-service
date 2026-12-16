import {Effect, Context} from "effect"

class ServiceA extends Context.Service<ServiceA>()("ServiceA", {
  make: Effect.succeed({ a: 1 })
}) {}

declare const effectWithServices: Effect.Effect<number, never, ServiceA>

// @ts-expect-error
export const conciseBody: () => Effect.Effect<number> = () => effectWithServices

// Even when the generic part is allowed, a separate concrete service is not.
export const missingConcrete = <R>(work: Effect.Effect<number, never, Exclude<R, ServiceA> | ServiceA>): Effect.Effect<number, never, Exclude<R, ServiceA>> =>
  // @ts-expect-error
  work

namespace Shadowed {
  type Exclude<T, U> = T extends U ? ServiceA : T
  export const missing = <R>(work: Effect.Effect<number, never, Exclude<R, string>>): Effect.Effect<number, never, R> =>
    // @ts-expect-error
    work
}
