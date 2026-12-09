import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { Base64 } from "effect/encoding"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as ts from "typescript"

const PackageJsonSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String))
})

export class UnableToFindPackageJsonError extends Data.TaggedError("UnableToFindPackageError")<{
  packageJsonPath: string
  cause: unknown
}> {
  get message(): string {
    return `Unable to find and read typescript package.json at ${this.packageJsonPath}`
  }
}

export class MalformedPackageJsonError extends Data.TaggedError("MalformedPackageJsonError")<{
  packageJsonPath: string
  cause: unknown
}> {
  get message(): string {
    return `Malformed typescript package.json at ${this.packageJsonPath}`
  }
}

export class CorruptedPatchedSourceFileError extends Data.TaggedError("CorruptedPatchedSourceFileError")<{
  filePath: string
  cause: unknown
}> {
  get message(): string {
    return `Patched source file ${this.filePath} has corrupted patches`
  }
}

export class UnableToFindInstalledTypeScriptPackage extends Data.TaggedError("UnableToFindInstalledTypeScriptPackage")<{
  cause: unknown
}> {
  get message(): string {
    return `Unable to find an installed typescript package`
  }
}

export class TypeScriptFoundIsNot5Or6 extends Data.TaggedError("TypeScriptFoundIsNot5Or6")<{}> {
  get message(): string {
    return `@effect/language-service supports TypeScript 5.x and 6.x; for TypeScript 7.x and forward use @effect/tsgo or refer to side-by-side usage on https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0.`
  }
}

export type TypeScriptApi = typeof ts

/**
 * File input structure used across CLI commands
 */
export interface FileInput {
  readonly fileName: string // full absolute path to the file
  readonly text: string // file contents
}

/**
 * TypeScript API context for CLI operations
 */
export class TypeScriptContext extends Context.Service<TypeScriptContext, TypeScriptApi>()("TypeScriptContext") {
  static live = (cwd: string) =>
    Layer.effect(
      TypeScriptContext,
      Effect.gen(function*() {
        const tsModule = yield* Effect.try({
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          try: () => require(require.resolve("typescript", { paths: [cwd] })) as typeof ts,
          catch: (cause) => new UnableToFindInstalledTypeScriptPackage({ cause })
        }).pipe(
          Effect.catch(() =>
            Effect.try({
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              try: () => require("typescript") as typeof ts,
              catch: (cause) => new UnableToFindInstalledTypeScriptPackage({ cause })
            })
          )
        )

        const tsVersion = tsModule.versionMajorMinor || "N"

        if (!tsVersion.startsWith("5") && !tsVersion.startsWith("6")) {
          return yield* new TypeScriptFoundIsNot5Or6()
        }

        return tsModule
      })
    )
}

export const getPackageJsonData = Effect.fn("getPackageJsonData")(function*(packageDir: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const packageJsonPath = path.resolve(packageDir, "package.json")
  const packageJsonContent = yield* fs.readFileString(packageJsonPath).pipe(
    Effect.mapError((cause) => new UnableToFindPackageJsonError({ packageJsonPath, cause }))
  )
  const packageJsonData = yield* Schema.decodeEffect(Schema.fromJsonString(PackageJsonSchema))(packageJsonContent).pipe(
    Effect.mapError((cause) => new MalformedPackageJsonError({ packageJsonPath, cause }))
  )
  return { ...packageJsonData }
})

export const getModuleFilePath = Effect.fn("getModuleFilePath")(
  function*(dirPath: string, moduleName: "tsc" | "typescript") {
    const path = yield* Path.Path
    const filePath = path.resolve(dirPath, "lib", moduleName === "tsc" ? "_tsc.js" : "typescript.js")
    return filePath
  }
)

export const getTypeScriptApisUtils = Effect.fn("getTypeScriptApisFile")(
  function*(dirPath: string, unpatchedSourceText?: string) {
    let sourceText = unpatchedSourceText
    if (sourceText === undefined) {
      const filePath = yield* getModuleFilePath(dirPath, "typescript")
      const rawSourceText = yield* getSourceFileText(filePath)
      sourceText = yield* getUnpatchedSourceText(filePath, rawSourceText)
    }
    const bodyWithoutBundlerComment = yield* omitBundlerSourceFileComment(
      sourceText.split("\n").map((line) => `    ${line}`).join("\n")
    )
    const patchWithWrappingFunction = `
var _effectLspTypeScriptApis = undefined;
function effectLspTypeScriptApis(){
  if(!_effectLspTypeScriptApis){
    _effectLspTypeScriptApis = (function(module){\n${bodyWithoutBundlerComment}\nreturn ts\n})(effectLspTypeScriptApis);
  }
  return _effectLspTypeScriptApis;
}`
    return patchWithWrappingFunction
  }
)

export const getEffectLspPatchUtils = Effect.fn("getEffectLspPatchUtils")(function*() {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const effectLspPatchUtilsPath = path.resolve(__dirname, "effect-lsp-patch-utils.js")
  const effectLspPatchUtilsContent = yield* fs.readFileString(effectLspPatchUtilsPath)
  const bodyWithoutBundlerComment = yield* omitBundlerSourceFileComment(
    effectLspPatchUtilsContent.split("\n").map((line) => `    ${line}`).join("\n")
  )
  const patchWithWrappingFunction = `
var _effectLspPatchUtils = undefined;
function effectLspPatchUtils(){
  if(!_effectLspPatchUtils){
    _effectLspPatchUtils = (function(module){\n${bodyWithoutBundlerComment}\nreturn module\n})({});
  }
  return _effectLspPatchUtils.exports;
}`
  return patchWithWrappingFunction
})

const AppliedPatchMetadataStruct = Schema.Struct({
  version: Schema.String,
  replacedText: Schema.String,
  insertedPrefixLength: Schema.Int,
  insertedTextLength: Schema.Int
})

export type AppliedPatchMetadata = typeof AppliedPatchMetadataStruct.Type

/** Decode a base64-encoded JSON string into AppliedPatchMetadata */
const decodeAppliedPatchMetadata = (base64str: string): Effect.Effect<AppliedPatchMetadata, unknown> => {
  const decoded = Base64.decode(base64str)
  if (Result.isFailure(decoded)) {
    return Effect.fail(decoded.failure)
  }
  const jsonStr = new TextDecoder().decode(decoded.success)
  return Schema.decodeEffect(Schema.fromJsonString(AppliedPatchMetadataStruct))(jsonStr)
}

/** Encode AppliedPatchMetadata into a base64-encoded JSON string */
const encodeAppliedPatchMetadata = (metadata: AppliedPatchMetadata): Effect.Effect<string, Schema.SchemaError> =>
  Schema.encodeEffect(Schema.fromJsonString(AppliedPatchMetadataStruct))(metadata).pipe(
    Effect.map((jsonStr) => Base64.encode(jsonStr))
  )

export const makeEffectLspPatchChange = Effect.fn("makeEffectLspPatchChange")(
  function*(
    sourceText: string,
    pos: number,
    end: number,
    insertedText: string,
    insertedPrefix: string,
    version: string
  ) {
    const replacedText = sourceText.slice(pos, end)
    const metadata: AppliedPatchMetadata = {
      version,
      replacedText,
      insertedPrefixLength: insertedPrefix.length,
      insertedTextLength: insertedText.length
    }
    const encodedMetadata = yield* encodeAppliedPatchMetadata(metadata)
    const textChange: ts.TextChange = {
      span: { start: pos, length: end - pos },
      newText: insertedPrefix + "/* @effect-lsp-patch " + encodedMetadata + " */ " + insertedText
    }
    return textChange
  }
)

export const extractAppliedEffectLspPatches = Effect.fn("extractAppliedEffectLspPatches")(
  function*(filePath: string, sourceText: string) {
    const patches: Array<AppliedPatchMetadata> = []
    const revertChanges: Array<ts.TextChange> = []
    if (!sourceText.includes("/* @effect-lsp-patch ")) {
      return { patches, revertChanges }
    }

    const regex = /\/\* @effect-lsp-patch ([^*\r\n]+) \*\//g
    let match: RegExpExecArray | null
    let lastEnd = 0
    while ((match = regex.exec(sourceText)) !== null) {
      const commentStart = match.index
      const commentEnd = commentStart + match[0].length
      const metadata = yield* decodeAppliedPatchMetadata(match[1]!).pipe(
        Effect.mapError((cause) => new CorruptedPatchedSourceFileError({ filePath, cause }))
      )
      const start = commentStart - metadata.insertedPrefixLength
      const length = metadata.insertedPrefixLength + metadata.insertedTextLength + 1 +
        (commentEnd - commentStart)
      const end = start + length
      if (
        metadata.insertedPrefixLength < 0 ||
        metadata.insertedTextLength < 0 ||
        start < lastEnd ||
        end > sourceText.length
      ) {
        return yield* new CorruptedPatchedSourceFileError({
          filePath,
          cause: new Error("Invalid or overlapping @effect-lsp-patch metadata span")
        })
      }
      patches.push(metadata)
      revertChanges.push({
        span: { start, length },
        newText: metadata.replacedText
      })
      lastEnd = end
      regex.lastIndex = end
    }
    return { patches, revertChanges }
  }
)

export const applyTextChanges = Effect.fn("applyTextChanges")(
  function*(sourceText: string, patches: ReadonlyArray<ts.TextChange>) {
    if (patches.length === 0) return sourceText
    const changes = patches.slice().sort((a, b) => a.span.start - b.span.start)
    const chunks: Array<string> = []
    let cursor = 0
    for (const change of changes) {
      if (change.span.start > cursor) {
        chunks.push(sourceText.slice(cursor, change.span.start))
      }
      chunks.push(change.newText)
      cursor = Math.max(cursor, change.span.start + change.span.length)
    }
    if (cursor < sourceText.length) {
      chunks.push(sourceText.slice(cursor))
    }
    return chunks.join("")
  }
)

export const getSourceFileText = Effect.fn("getSourceFileText")(function*(filePath: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(filePath)
})

export const getUnpatchedSourceText = Effect.fn("getUnpatchedSourceText")(
  function*(filePath: string, sourceText: string) {
    const { revertChanges } = yield* extractAppliedEffectLspPatches(filePath, sourceText)
    if (revertChanges.length === 0) return sourceText
    return yield* applyTextChanges(sourceText, revertChanges)
  }
)

const BUNDLER_SOURCE_FILE_COMMENT_REGEX =
  /^[^\S\r\n\u2028\u2029]*\/\/[^\S\r\n\u2028\u2029]*src\/[^\r\n\u2028\u2029]*/gmi

export const omitBundlerSourceFileComment = Effect.fn("omitBundlerSourceFileComment")(
  function*(originalSourceText: string) {
    return originalSourceText.replace(BUNDLER_SOURCE_FILE_COMMENT_REGEX, "")
  }
)

export const extractEffectLspOptions = (compilerOptions: ts.CompilerOptions) => {
  return (Predicate.hasProperty(compilerOptions, "plugins") && Array.isArray(compilerOptions.plugins)
    ? compilerOptions.plugins
    : []).find((_) => Predicate.hasProperty(_, "name") && _.name === "@effect/language-service")
}

export const getFileNamesInTsConfig = Effect.fn("getFileNamesInTsConfig")(function*(tsconfigPath: string) {
  const path = yield* Path.Path
  const tsInstance = yield* TypeScriptContext
  const filesToCheck = new Set<string>()
  let tsconfigToHandle = [tsconfigPath]
  while (tsconfigToHandle.length > 0) {
    const tsconfigPath = tsconfigToHandle.shift()!
    const tsconfigAbsolutePath = path.resolve(tsconfigPath)
    const configFile = tsInstance.readConfigFile(tsconfigAbsolutePath, tsInstance.sys.readFile)
    if (configFile.error) {
      if (!tsconfigAbsolutePath.endsWith("tsconfig.json")) {
        tsconfigToHandle = [...tsconfigToHandle, path.resolve(tsconfigPath, "tsconfig.json")]
      }
      continue
    }
    const parsedConfig = tsInstance.parseJsonConfigFileContent(
      configFile.config,
      tsInstance.sys,
      path.dirname(tsconfigAbsolutePath)
    )
    tsconfigToHandle = [...tsconfigToHandle, ...parsedConfig.projectReferences?.map((_) => _.path) ?? []]
    parsedConfig.fileNames.forEach((_) => filesToCheck.add(_))
  }
  return filesToCheck
})
