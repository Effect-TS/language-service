import { Effect, Runtime } from "effect"

export const forked = Effect.gen(function*() {
  const fiber = Effect.runFork(Effect.void)
  const callback = () => Effect.runFork(Effect.void)
  yield* Effect.void
  return { fiber, callback }
})

export const outside = () => Effect.runFork(Effect.void)
