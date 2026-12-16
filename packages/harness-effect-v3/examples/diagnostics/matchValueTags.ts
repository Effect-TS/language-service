import * as M from "effect/Match"

declare const event: { _tag: "A"; n: number } | { _tag: "B"; s: string }

export const simple = M.value(event).pipe(M.tagsExhaustive({
  A: (a) => String(a.n),
  B: (b) => b.s
}))

export const staged = M.value(event).pipe(
  M.tag("A", (a) => String(a.n)),
  M.tagsExhaustive({ B: (b) => b.s })
)

export const typed = M.value<typeof event>(event).pipe(M.tagsExhaustive({
  A: (a) => String(a.n),
  B: (b) => b.s
}))

export const unrelated = (M: {
  value: (n: number) => { pipe: (x: number) => number }
  tagsExhaustive: (x: number) => number
}) => M.value(1).pipe(M.tagsExhaustive(2))
