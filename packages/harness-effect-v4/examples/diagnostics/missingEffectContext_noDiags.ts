import * as Context from "effect/Context"
import * as Effect from "effect/Effect"

export interface Abc extends Effect.Effect<never, never, never> {}

class Guard extends Context.Service<Guard, void>()("Guard") {}

export const scoped = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Guard>> =>
  Effect.scoped(work.pipe(Effect.provideService(Guard, undefined)))
