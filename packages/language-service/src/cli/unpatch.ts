import { Command, Flag } from "effect/cli"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { getModuleFilePath, getSourceFileText, getUnpatchedSourceText } from "./utils"

const LOCAL_TYPESCRIPT_DIR = "./node_modules/typescript"

const dirPath = Flag.Directory("dir").pipe(
  Flag.withDefault(LOCAL_TYPESCRIPT_DIR),
  Flag.withDescription("The directory of the typescript package to patch.")
)

const moduleNames = Flag.Literals("module", [
  "tsc",
  "typescript"
]).pipe(
  Flag.atLeast(0),
  Flag.withDescription("The name of the module to patch.")
)

export const unpatch = Command.make(
  "unpatch",
  { dirPath, moduleNames },
  Effect.fn("unpatch")(function*({ dirPath, moduleNames }) {
    const fs = yield* FileSystem.FileSystem

    const modulesToUnpatch = moduleNames.length === 0 ? ["typescript", "tsc"] as const : moduleNames
    for (const moduleName of modulesToUnpatch) {
      yield* Effect.logDebug(`Resolving ${moduleName}...`)
      const filePath = yield* getModuleFilePath(dirPath, moduleName)

      yield* Effect.logDebug(`Reading ${moduleName} from ${filePath}...`)
      const sourceText = yield* getSourceFileText(filePath)

      yield* Effect.logDebug(`Unpatching ${filePath}...`)
      const unpatchedText = yield* getUnpatchedSourceText(filePath, sourceText)

      if (unpatchedText !== sourceText) {
        yield* Effect.logDebug(`Writing ${filePath}...`)
        yield* fs.writeFileString(filePath, unpatchedText)
      }

      yield* Effect.logInfo(`${filePath} unpatched successfully.`)
    }
  })
).pipe(
  Command.withDescription("Unpatches the typescript package from the effect-language-service.")
)
