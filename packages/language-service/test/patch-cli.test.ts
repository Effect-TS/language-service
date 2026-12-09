import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as fs from "node:fs"
import * as path from "node:path"
import type * as ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findPatchPositions,
  findPatchPositionsFromSnippets,
  findPatchPositionsFullAst,
  UnableToFindPositionToPatchError
} from "../src/cli/patch"
import {
  applyTextChanges,
  CorruptedPatchedSourceFileError,
  extractAppliedEffectLspPatches,
  getUnpatchedSourceText,
  makeEffectLspPatchChange,
  omitBundlerSourceFileComment,
  TypeScriptContext
} from "../src/cli/utils"

const makeSyntheticTsBundle = (overrides?: {
  readonly reportRelationError?: string
  readonly markPrecedingCommentDirectiveLine?: string
  readonly checkSourceFileWorker?: string
  readonly emitFilesAndReportErrors?: string
}) =>
  [
    overrides?.reportRelationError ??
      `function reportRelationError(message, source2, target2) {\n  if (incompatibleStack) reportIncompatibleStack();\n}`,
    overrides?.markPrecedingCommentDirectiveLine ??
      `function markPrecedingCommentDirectiveLine(diagnostic, directives) {\n  const { file, start } = diagnostic;\n  return -1;\n}`,
    overrides?.checkSourceFileWorker ??
      `function checkSourceFileWorker(node) {\n  const links = getNodeLinks(node);\n  if (!(links.flags & 1)) {\n    if (skipTypeChecking(node, compilerOptions, host)) {\n      return;\n    }\n    checkGrammarSourceFile(node);\n    links.flags |= 1;\n  }\n}`,
    overrides?.emitFilesAndReportErrors ??
      `function emitFilesAndReportErrors(program) {\n  const emitResult = {};\n  const diagnostics = [];\n  return {\n    emitResult,\n    diagnostics\n  };\n}`
  ].join("\n\n")

describe("CLI patch utilities", () => {
  describe("applyTextChanges", () => {
    it("applies unsorted edits without mutating the input array", async () => {
      const source = "0123456789"
      const changes: Array<ts.TextChange> = [
        { span: { start: 6, length: 2 }, newText: "XY" },
        { span: { start: 1, length: 2 }, newText: "AB" }
      ]
      const snapshot = JSON.stringify(changes)
      const result = await Effect.runPromise(applyTextChanges(source, changes))
      expect(result).toBe("0AB345XY89")
      expect(JSON.stringify(changes)).toBe(snapshot)
    })

    it("preserves input order for multiple zero-length insertions at the same offset", async () => {
      const changes: Array<ts.TextChange> = [
        { span: { start: 5, length: 0 }, newText: " [first]" },
        { span: { start: 5, length: 0 }, newText: " [second]" }
      ]
      const result = await Effect.runPromise(applyTextChanges("hello world", changes))
      expect(result).toBe("hello [first] [second] world")
    })
  })

  describe("omitBundlerSourceFileComment", () => {
    it("strips bundler // src/ comment lines while preserving other code and line terminators", async () => {
      const input = [
        "// src/foo.ts",
        "    // src/bar.ts",
        "  // SRC/upper.ts",
        "const s = \"// src/in-string.ts\";",
        "// other comment",
        "// src/cr.ts\rvar ts = {};"
      ].join("\n")
      const result = await Effect.runPromise(omitBundlerSourceFileComment(input))
      expect(result).toBe(
        [
          "",
          "",
          "",
          "const s = \"// src/in-string.ts\";",
          "// other comment",
          "\rvar ts = {};"
        ].join("\n")
      )
    })
  })

  describe("extractAppliedEffectLspPatches and getUnpatchedSourceText", () => {
    it("round-trips insertions, replacements, and co-located patches cleanly", async () => {
      const original = "function f() {\n  const x = 1;\n  return { x };\n}\n"
      const c1 = await Effect.runPromise(makeEffectLspPatchChange(original, 14, 14, "a()\n", "\n", "0.87.5"))
      const c2 = await Effect.runPromise(makeEffectLspPatchChange(original, 14, 14, "b()\n", "\n", "0.87.5"))
      const xStart = original.indexOf(" x }")
      const c3 = await Effect.runPromise(
        makeEffectLspPatchChange(original, xStart, xStart + 2, "x: wrap(x)\n", " ", "0.87.5")
      )

      const patched = await Effect.runPromise(applyTextChanges(original, [c1, c2, c3]))
      const extracted = await Effect.runPromise(extractAppliedEffectLspPatches("test.js", patched))
      expect(extracted.patches.length).toBe(3)
      expect(extracted.patches.every((p) => p.version === "0.87.5")).toBe(true)

      const unpatched = await Effect.runPromise(getUnpatchedSourceText("test.js", patched))
      expect(unpatched).toBe(original)
    })

    it("fails with CorruptedPatchedSourceFileError on invalid metadata or out-of-bounds spans", async () => {
      for (
        const sample of [
          "/* @effect-lsp-patch bm90LWpzb24= */ foo()",
          "/* @effect-lsp-patch abc!def */ foo()"
        ]
      ) {
        const invalidExit = await Effect.runPromiseExit(extractAppliedEffectLspPatches("bad.js", sample))
        expect(Exit.isFailure(invalidExit)).toBe(true)
        if (Exit.isFailure(invalidExit)) {
          expect(invalidExit.cause.reasons[0]).toMatchObject({
            _tag: "Fail",
            error: expect.any(CorruptedPatchedSourceFileError)
          })
        }
      }

      const oobMeta = Buffer.from(
        JSON.stringify({
          version: "0.87.5",
          replacedText: "",
          insertedPrefixLength: 0,
          insertedTextLength: 99999
        }),
        "utf8"
      ).toString("base64")
      const oobExit = await Effect.runPromiseExit(
        extractAppliedEffectLspPatches("bad.js", `/* @effect-lsp-patch ${oobMeta} */ x`)
      )
      expect(Exit.isFailure(oobExit)).toBe(true)
      if (Exit.isFailure(oobExit)) {
        expect(oobExit.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: expect.any(CorruptedPatchedSourceFileError)
        })
      }
    })
  })

  describe("findPatchPositions", () => {
    it("matches full-file AST positions identically on installed typescript.js and _tsc.js", async () => {
      const tsDir = path.dirname(require.resolve("typescript/package.json"))
      const tsLayer = TypeScriptContext.live(process.cwd())

      await Effect.runPromise(
        Effect.gen(function*() {
          const tsApi = yield* TypeScriptContext
          for (const fileName of ["typescript.js", "_tsc.js"]) {
            const filePath = path.join(tsDir, "lib", fileName)
            const rawText = fs.readFileSync(filePath, "utf8")
            const unpatchedText = yield* getUnpatchedSourceText(filePath, rawText)

            const snippetResult = findPatchPositionsFromSnippets(tsApi, unpatchedText)
            expect(snippetResult).toBeDefined()

            const positions = yield* findPatchPositions(filePath, unpatchedText)
            const fullAst = findPatchPositionsFullAst(tsApi, filePath, unpatchedText)

            expect(snippetResult).toEqual(fullAst)
            expect(positions).toEqual({
              clearSourceFileEffectMetadataPosition: Option.getOrThrow(
                fullAst.insertClearSourceFileEffectMetadataPosition
              ).position,
              checkSourceFilePosition: Option.getOrThrow(fullAst.insertCheckSourceFilePosition).position,
              skipPrecedingCommentDirectivePosition: Option.getOrThrow(
                fullAst.insertSkipPrecedingCommentDirectivePosition
              ).position,
              appendMetadataRelationErrorPosition: Option.getOrThrow(
                fullAst.insertAppendMetadataRelationErrorPosition
              ),
              emitFilesAndReportErrorsDiagnosticsRange: Option.getOrThrow(
                fullAst.insertEmitFilesAndReportErrorsDiagnosticsRange
              )
            })
          }
        }).pipe(Effect.provide(tsLayer))
      )
    })

    it("falls back to full-file AST when a function header appears inside a string alongside the real declaration", async () => {
      const bundle = makeSyntheticTsBundle({
        reportRelationError:
          `const s = "function reportRelationError(a, b, c) { x(); }";\nfunction reportRelationError(message, src, tgt) {\n  if (incompatibleStack) reportIncompatibleStack();\n}`
      })
      const positions = await Effect.runPromise(
        findPatchPositions("fallback.js", bundle).pipe(Effect.provide(TypeScriptContext.live(process.cwd())))
      )
      expect(positions.appendMetadataRelationErrorPosition.sourceIdentifier).toBe("src")
      expect(positions.appendMetadataRelationErrorPosition.targetIdentifier).toBe("tgt")
    })

    it("fails with UnableToFindPositionToPatchError when a required function is missing", async () => {
      const incomplete = makeSyntheticTsBundle({
        emitFilesAndReportErrors: "function unrelated() { return {}; }"
      })
      const exit = await Effect.runPromiseExit(
        findPatchPositions("missing.js", incomplete).pipe(Effect.provide(TypeScriptContext.live(process.cwd())))
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: expect.any(UnableToFindPositionToPatchError)
        })
      }
    })
  })
})
