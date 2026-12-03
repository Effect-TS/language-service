// @effect-diagnostics *:off
// @effect-diagnostics matchValueTags:warning
import { Match } from "effect"

type Event = { readonly _tag: "Read"; readonly bytes: number } | { readonly _tag: "Close" }

export const size = (event: Event) => Match.value(event).pipe(Match.tagsExhaustive({
  Read: (read) => read.bytes,
  Close: () => 0
}))
