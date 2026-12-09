import { Command, Flag } from "effect/cli"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as ts from "typescript"
import {
  applyTextChanges,
  getEffectLspPatchUtils,
  getModuleFilePath,
  getPackageJsonData,
  getSourceFileText,
  getTypeScriptApisUtils,
  getUnpatchedSourceText,
  makeEffectLspPatchChange,
  type TypeScriptApi,
  TypeScriptContext,
  TypeScriptFoundIsNot5Or6
} from "./utils"

export class UnableToFindPositionToPatchError extends Data.TaggedError("UnableToFindPositionToPatchError")<{
  positionToFind: string
}> {
  get message(): string {
    return `Unable to find position to patch ${this.positionToFind}`
  }
}

export interface PatchPositions {
  readonly clearSourceFileEffectMetadataPosition: number
  readonly checkSourceFilePosition: number
  readonly skipPrecedingCommentDirectivePosition: number
  readonly appendMetadataRelationErrorPosition: {
    readonly position: number
    readonly sourceIdentifier: string
    readonly targetIdentifier: string
  }
  readonly emitFilesAndReportErrorsDiagnosticsRange: {
    readonly pos: number
    readonly end: number
  }
}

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

const force = Flag.Boolean("force").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Force patch even if already patched.")
)

const getPatchedMarker = (version: string) => {
  return `"use effect-lsp-patch-version ${version}";`
}

const TARGET_FUNCTIONS = [
  "checkSourceFileWorker",
  "markPrecedingCommentDirectiveLine",
  "reportRelationError",
  "emitFilesAndReportErrors"
] as const

const isIdentifierChar = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  (code >= 48 && code <= 57) ||
  code === 95 ||
  code === 36

const findSingleFunctionStart = (sourceText: string, functionName: string): number | undefined => {
  let found: number | undefined = undefined
  let searchPos = 0

  while (searchPos < sourceText.length) {
    const nameIdx = sourceText.indexOf(functionName, searchPos)
    if (nameIdx === -1) break
    searchPos = nameIdx + functionName.length

    if (nameIdx > 0 && isIdentifierChar(sourceText.charCodeAt(nameIdx - 1))) continue
    if (searchPos < sourceText.length && isIdentifierChar(sourceText.charCodeAt(searchPos))) continue

    let kwEnd = nameIdx
    while (kwEnd > 0 && /\s/.test(sourceText[kwEnd - 1]!)) kwEnd--
    const fnStart = kwEnd - 8
    if (
      fnStart < 0 ||
      !sourceText.startsWith("function", fnStart) ||
      (fnStart > 0 && isIdentifierChar(sourceText.charCodeAt(fnStart - 1)))
    ) {
      continue
    }

    if (found !== undefined) return undefined
    found = fnStart
  }

  if (found === undefined) return undefined

  // Confirm statement-boundary context before `function` (otherwise fall back to full-file AST)
  let prev = found
  while (prev > 0 && /\s/.test(sourceText[prev - 1]!)) prev--
  if (prev > 0) {
    const prevChar = sourceText[prev - 1]
    if (prevChar !== "}" && prevChar !== ";" && prevChar !== "{") return undefined
  }

  return found
}

const parseFunctionSnippet = (
  ts: TypeScriptApi,
  sourceText: string,
  functionName: string
): { readonly node: ts.FunctionDeclaration; readonly offset: number } | undefined => {
  const start = findSingleFunctionStart(sourceText, functionName)
  if (start === undefined) return undefined

  for (const windowSize of [16384, 65536]) {
    const end = Math.min(sourceText.length, start + windowSize)
    const slice = sourceText.slice(start, end)
    const sf = ts.createSourceFile("snippet.js", slice, ts.ScriptTarget.ES2022, true)
    const first = sf.statements[0]
    if (
      first &&
      ts.isFunctionDeclaration(first) &&
      first.name &&
      ts.isIdentifier(first.name) &&
      ts.idText(first.name) === functionName &&
      first.body &&
      (sf.statements.length > 1 || end === sourceText.length) &&
      slice[first.end - 1] === "}"
    ) {
      return { node: first, offset: start }
    }
    if (end === sourceText.length) break
  }

  return undefined
}

const collectPatchPositionsFromEntries = (
  ts: TypeScriptApi,
  initialEntries: ReadonlyArray<{ readonly node: ts.Node; readonly offset: number }>
) => {
  let insertClearSourceFileEffectMetadataPosition: Option.Option<{ position: number }> = Option.none()
  let insertCheckSourceFilePosition: Option.Option<{ position: number }> = Option.none()
  let insertSkipPrecedingCommentDirectivePosition: Option.Option<{ position: number }> = Option.none()
  let insertAppendMetadataRelationErrorPosition: Option.Option<
    { position: number; sourceIdentifier: string; targetIdentifier: string }
  > = Option.none()
  let insertEmitFilesAndReportErrorsDiagnosticsRange: Option.Option<{ pos: number; end: number }> = Option.none()

  const queue: Array<{ readonly node: ts.Node; readonly offset: number }> = initialEntries.slice()
  for (let i = 0; i < queue.length; i++) {
    const { node, offset } = queue[i]!

    if (ts.isExpressionStatement(node)) {
      const expression = node.expression
      if (ts.isCallExpression(expression)) {
        const identifier = expression.expression
        if (
          ts.isIdentifier(identifier) && ts.idText(identifier) === "checkGrammarSourceFile" &&
          ts.isBlock(node.parent) && node.parent.statements.length > 0
        ) {
          const block = node.parent
          const parentFunctionDeclaration = ts.findAncestor(node, ts.isFunctionDeclaration)
          if (
            parentFunctionDeclaration && parentFunctionDeclaration.name &&
            ts.isIdentifier(parentFunctionDeclaration.name) &&
            ts.idText(parentFunctionDeclaration.name) === "checkSourceFileWorker"
          ) {
            // should be inside the function declaration
            insertClearSourceFileEffectMetadataPosition = Option.some({ position: offset + node.pos })
            insertCheckSourceFilePosition = Option.some({
              position: offset + block.statements[block.statements.length - 1].end
            })
          }
        }
      }
    } else if (ts.isFunctionDeclaration(node)) {
      if (
        node.name && ts.isIdentifier(node.name) && ts.idText(node.name) === "markPrecedingCommentDirectiveLine" &&
        node.body && node.body.statements.length > 0
      ) {
        insertSkipPrecedingCommentDirectivePosition = Option.some({ position: offset + node.body.statements[0].pos })
      }

      if (
        node.name && ts.isIdentifier(node.name) && ts.idText(node.name) === "reportRelationError" &&
        node.body && node.body.statements.length > 0 && node.parameters.length >= 3
      ) {
        const sourceIdentifier =
          node.parameters[1] && ts.isParameter(node.parameters[1]) && ts.isIdentifier(node.parameters[1].name)
            ? ts.idText(node.parameters[1].name)
            : undefined
        const targetIdentifier =
          node.parameters[2] && ts.isParameter(node.parameters[2]) && ts.isIdentifier(node.parameters[2].name)
            ? ts.idText(node.parameters[2].name)
            : undefined
        if (sourceIdentifier && targetIdentifier) {
          insertAppendMetadataRelationErrorPosition = Option.some({
            position: offset + node.body.statements[0].pos,
            sourceIdentifier,
            targetIdentifier
          })
        }
      }
    } else if (ts.isReturnStatement(node)) {
      const parentBlock = node.parent
      if (parentBlock && ts.isBlock(parentBlock)) {
        const parentFunctionDeclaration = parentBlock.parent
        if (
          parentFunctionDeclaration &&
          ts.isFunctionDeclaration(parentFunctionDeclaration) && parentFunctionDeclaration.name &&
          ts.isIdentifier(parentFunctionDeclaration.name) &&
          ts.idText(parentFunctionDeclaration.name) === "emitFilesAndReportErrors"
        ) {
          if (node.expression && ts.isObjectLiteralExpression(node.expression)) {
            const properties = node.expression.properties
            for (const property of properties) {
              if (
                property && ts.isShorthandPropertyAssignment(property) && property.name &&
                ts.isIdentifier(property.name) && ts.idText(property.name) === "diagnostics"
              ) {
                insertEmitFilesAndReportErrorsDiagnosticsRange = Option.some({
                  pos: offset + property.pos,
                  end: offset + property.end
                })
              }
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => {
      queue.push({ node: child, offset })
      return undefined
    })
  }

  return {
    insertClearSourceFileEffectMetadataPosition,
    insertCheckSourceFilePosition,
    insertSkipPrecedingCommentDirectivePosition,
    insertAppendMetadataRelationErrorPosition,
    insertEmitFilesAndReportErrorsDiagnosticsRange
  }
}

export const findPatchPositionsFullAst = (
  ts: TypeScriptApi,
  filePath: string,
  sourceText: string
) => {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true)
  const nodesToCheck: Array<{ readonly node: ts.Node; readonly offset: number }> = []

  function findNodeAtPositionIncludingTrivia(position: number) {
    function find(node: ts.Node): ts.Node | undefined {
      if (position >= node.pos && position < node.end) {
        return ts.forEachChild(node, find) || node
      }
      return undefined
    }
    return find(sourceFile)
  }

  function pushFunctionDeclarationNode(text: string) {
    const regex = new RegExp(text, "ig")
    let pushed = false
    let match
    while ((match = regex.exec(sourceFile.text)) !== null) {
      const node = findNodeAtPositionIncludingTrivia(match.index)
      if (node) {
        const functionDeclaration = ts.findAncestor(node, ts.isFunctionDeclaration)
        nodesToCheck.push({ node: functionDeclaration || node, offset: 0 })
        pushed = true
      }
    }
    return pushed
  }

  let requiresFullScan = false
  for (const name of TARGET_FUNCTIONS) {
    if (!pushFunctionDeclarationNode(name)) requiresFullScan = true
  }
  const entries = requiresFullScan ? [{ node: sourceFile, offset: 0 }] : nodesToCheck

  return collectPatchPositionsFromEntries(ts, entries)
}

export const findPatchPositionsFromSnippets = (
  ts: TypeScriptApi,
  sourceText: string
) => {
  const snippetEntries: Array<{ readonly node: ts.Node; readonly offset: number }> = []
  for (const name of TARGET_FUNCTIONS) {
    const snippet = parseFunctionSnippet(ts, sourceText, name)
    if (!snippet) return undefined
    snippetEntries.push(snippet)
  }
  const found = collectPatchPositionsFromEntries(ts, snippetEntries)
  if (
    Option.isNone(found.insertClearSourceFileEffectMetadataPosition) ||
    Option.isNone(found.insertCheckSourceFilePosition) ||
    Option.isNone(found.insertAppendMetadataRelationErrorPosition) ||
    Option.isNone(found.insertSkipPrecedingCommentDirectivePosition) ||
    Option.isNone(found.insertEmitFilesAndReportErrorsDiagnosticsRange)
  ) {
    return undefined
  }
  return found
}

export const findPatchPositions = Effect.fn("findPatchPositions")(
  function*(filePath: string, sourceText: string) {
    const ts = yield* TypeScriptContext

    let found = findPatchPositionsFromSnippets(ts, sourceText)
    if (!found) {
      yield* Effect.logDebug(`Snippet parse fell back to full-file AST for ${filePath}.`)
      found = findPatchPositionsFullAst(ts, filePath, sourceText)
    }

    if (Option.isNone(found.insertClearSourceFileEffectMetadataPosition)) {
      return yield* new UnableToFindPositionToPatchError({ positionToFind: "clearSourceFileEffectMetadata" })
    }
    if (Option.isNone(found.insertCheckSourceFilePosition)) {
      return yield* new UnableToFindPositionToPatchError({ positionToFind: "checkSourceFileWorker" })
    }
    if (Option.isNone(found.insertAppendMetadataRelationErrorPosition)) {
      return yield* new UnableToFindPositionToPatchError({ positionToFind: "appendMetadataRelationError" })
    }
    if (Option.isNone(found.insertSkipPrecedingCommentDirectivePosition)) {
      return yield* new UnableToFindPositionToPatchError({ positionToFind: "skip preceding comment directive" })
    }
    if (Option.isNone(found.insertEmitFilesAndReportErrorsDiagnosticsRange)) {
      return yield* new UnableToFindPositionToPatchError({ positionToFind: "extractDiagnosticsForExitStatus" })
    }

    return {
      clearSourceFileEffectMetadataPosition: found.insertClearSourceFileEffectMetadataPosition.value.position,
      checkSourceFilePosition: found.insertCheckSourceFilePosition.value.position,
      skipPrecedingCommentDirectivePosition: found.insertSkipPrecedingCommentDirectivePosition.value.position,
      appendMetadataRelationErrorPosition: found.insertAppendMetadataRelationErrorPosition.value,
      emitFilesAndReportErrorsDiagnosticsRange: found.insertEmitFilesAndReportErrorsDiagnosticsRange.value
    } satisfies PatchPositions
  }
)

const getPatchesForModule = Effect.fn("getPatchesForModule")(
  function*(
    moduleName: "tsc" | "typescript",
    dirPath: string,
    version: string,
    filePath: string,
    sourceText: string,
    unpatchedTypeScriptText?: string
  ) {
    const positions = yield* findPatchPositions(filePath, sourceText)
    const patches: Array<ts.TextChange> = []

    // insert the clearSourceFileMetadata call
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.clearSourceFileEffectMetadataPosition,
        positions.clearSourceFileEffectMetadataPosition,
        `effectLspPatchUtils().clearSourceFileEffectMetadata(node)\n`,
        "\n",
        version
      )
    )

    // insert the checkSourceFile call
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.checkSourceFilePosition,
        positions.checkSourceFilePosition,
        `effectLspPatchUtils().checkSourceFileWorker(${
          moduleName === "typescript" ? "module.exports" : "effectLspTypeScriptApis()"
        }, host, node, compilerOptions, diagnostics.add, "${moduleName}")\n`,
        "\n",
        version
      )
    )

    // insert the appendMetadataRelationError call
    const { sourceIdentifier, targetIdentifier } = positions.appendMetadataRelationErrorPosition
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.appendMetadataRelationErrorPosition.position,
        positions.appendMetadataRelationErrorPosition.position,
        `effectLspPatchUtils().appendMetadataRelationError(${
          moduleName === "typescript" ? "module.exports" : "effectLspTypeScriptApis()"
        }, errorNode, ${sourceIdentifier}, ${targetIdentifier})\n`,
        "\n",
        version
      )
    )

    // insert the skip preceding comment directive
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.skipPrecedingCommentDirectivePosition,
        positions.skipPrecedingCommentDirectivePosition,
        "if(diagnostic && diagnostic.source === \"effect\"){ return -1; }\n",
        "\n",
        version
      )
    )

    // insert the extractDiagnosticsForExitStatus call
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.emitFilesAndReportErrorsDiagnosticsRange.pos,
        positions.emitFilesAndReportErrorsDiagnosticsRange.end,
        `diagnostics: effectLspPatchUtils().extractDiagnosticsForExitStatus(${
          moduleName === "typescript" ? "module.exports" : "effectLspTypeScriptApis()"
        }, program, diagnostics, "${moduleName}")\n`,
        " ",
        version
      )
    )

    // NOTE: we add fake file markers so that ts-patch is fine with it's concept of
    // "source" sectors
    let eofPos = sourceText.lastIndexOf("// src/") - 1
    if (eofPos < 0) eofPos = sourceText.length
    if (moduleName !== "typescript") {
      patches.push(
        yield* makeEffectLspPatchChange(
          sourceText,
          eofPos,
          eofPos,
          yield* getTypeScriptApisUtils(dirPath, unpatchedTypeScriptText),
          "\n\n// src/@effect/language-service/effect-lsp-patch-utils.ts\n",
          version
        )
      )
    }
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        eofPos,
        eofPos,
        yield* getEffectLspPatchUtils(),
        "\n\n// src/@effect/language-service/embedded-typescript-copy.ts\n",
        version
      )
    )

    // append a comment with the current version of the effect language service patch applied
    patches.push(
      yield* makeEffectLspPatchChange(
        sourceText,
        positions.checkSourceFilePosition,
        positions.checkSourceFilePosition,
        getPatchedMarker(version) + "\n",
        "\n",
        version
      )
    )

    return patches
  }
)

export const printRememberDeleteTsbuildinfo = Effect.fn("printRememberDeleteTsbuildinfo")(function*() {
  yield* Effect.logInfo(
    `If your project uses incremental builds, delete the .tsbuildinfo files and perform a full build.`
  )
})

export const printRememberPrepareScript = Effect.fn("printRememberPrepareScript")(function*() {
  const packageJson = yield* getPackageJsonData(".")
  if (packageJson.scripts && "prepare" in packageJson.scripts) {
    const prepareScript = packageJson.scripts.prepare
    if (prepareScript.toLocaleLowerCase().includes("effect-language-service")) return
  }
  yield* Effect.logInfo(
    `No prepare script found in package.json; to make the patch persistent across package installations and updates, add the following to your package.json scripts:
  "scripts": {
          "prepare": "effect-language-service patch"
  }`
  )
}, Effect.ignore)

export const patch = Command.make(
  "patch",
  { dirPath, moduleNames, force },
  Effect.fn("patch")(function*({ dirPath, force, moduleNames }) {
    const fs = yield* FileSystem.FileSystem

    // read my data
    const { version: effectLspVersion } = yield* getPackageJsonData(__dirname)

    // search for typescript
    yield* Effect.logDebug(`Searching for typescript in ${dirPath}...`)
    const { version: typescriptVersion } = yield* getPackageJsonData(dirPath)
    yield* Effect.logDebug(`Found typescript version ${typescriptVersion}!`)

    // confirm that's 5 or 6
    if (!typescriptVersion.startsWith("5") && !typescriptVersion.startsWith("6")) {
      yield* Effect.logError(
        "@effect/language-service supports only typescript 5 or 6, for 7 support look into @effect/tsgo."
      )
      return yield* new TypeScriptFoundIsNot5Or6()
    }

    const patchedMarker = getPatchedMarker(effectLspVersion)
    const modulesToPatch = moduleNames.length === 0 ? ["typescript", "tsc"] as const : moduleNames

    let tsApi: TypeScriptApi | undefined = undefined
    let unpatchedTypeScriptText: string | undefined = undefined

    for (const moduleName of modulesToPatch) {
      // get the unpatched source file
      yield* Effect.logDebug(`Searching ${moduleName}...`)
      const filePath = yield* getModuleFilePath(dirPath, moduleName)

      yield* Effect.logDebug(`Reading ${moduleName} from ${filePath}...`)
      const sourceText = yield* getSourceFileText(filePath)

      // skip if already patched
      yield* Effect.logDebug(
        `Checking if ${filePath} is already patched with marker ${patchedMarker}...`
      )
      if (!force && sourceText.includes(patchedMarker)) {
        yield* Effect.logInfo(`${filePath} is already patched with version ${effectLspVersion}, skipped.`)
        continue
      }

      if (tsApi === undefined) {
        tsApi = yield* Effect.gen(function*() {
          return yield* TypeScriptContext
        }).pipe(Effect.provide(TypeScriptContext.live(process.cwd())))
      }

      // strip existing patches before computing new ones
      yield* Effect.logDebug(`Unpatching ${moduleName}...`)
      const unpatchedText = yield* getUnpatchedSourceText(filePath, sourceText)
      if (moduleName === "typescript") {
        unpatchedTypeScriptText = unpatchedText
      }

      // construct the patches to apply
      yield* Effect.logDebug(`Collecting patches for ${moduleName}...`)
      const patches = yield* getPatchesForModule(
        moduleName,
        dirPath,
        effectLspVersion,
        filePath,
        unpatchedText,
        unpatchedTypeScriptText
      ).pipe(Effect.provideService(TypeScriptContext, tsApi))

      // then apply the patches
      const newSourceText = yield* applyTextChanges(unpatchedText, patches)
      yield* fs.writeFileString(filePath, newSourceText)
      yield* Effect.logInfo(`${filePath} patched successfully.`)
    }

    // remember
    yield* printRememberDeleteTsbuildinfo()
    yield* printRememberPrepareScript()
  })
).pipe(
  Command.withDescription(
    "Patches the typescript package with the effect-language-service, so that effect diagnostics are available at build time with tsc."
  )
)
