import type ts from "typescript"
import * as LSP from "../core/LSP.js"
import * as Nano from "../core/Nano.js"
import * as TypeCheckerApi from "../core/TypeCheckerApi.js"
import * as TypeParser from "../core/TypeParser.js"
import * as TypeScriptApi from "../core/TypeScriptApi.js"

export const matchValueTags = LSP.createDiagnostic({
  name: "matchValueTags",
  code: 77,
  description: "Suggests Match.valueTags for an exhaustive tag match on a value",
  group: "style",
  severity: "suggestion",
  fixable: true,
  supportedEffect: ["v3", "v4"],
  apply: Nano.fn("matchValueTags.apply")(function*(sourceFile, report) {
    const ts = yield* Nano.service(TypeScriptApi.TypeScriptApi)
    const checker = yield* Nano.service(TypeCheckerApi.TypeCheckerApi)
    const parser = yield* Nano.service(TypeParser.TypeParser)
    const nodes: Array<ts.Node> = [sourceFile]
    while (nodes.length > 0) {
      const node = nodes.pop()!
      ts.forEachChild(node, (child) => {
        nodes.push(child)
      })
      if (
        !ts.isCallExpression(node) || node.arguments.length !== 1 || node.typeArguments ||
        !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "pipe"
      ) continue
      const start = node.expression.expression
      const end = node.arguments[0]
      if (
        !ts.isCallExpression(start) || start.typeArguments || start.arguments.length !== 1 ||
        !ts.isPropertyAccessExpression(start.expression) || start.expression.name.text !== "value" ||
        !ts.isCallExpression(end) || end.typeArguments || end.arguments.length !== 1 ||
        ts.isSpreadElement(start.arguments[0]) || ts.isSpreadElement(end.arguments[0])
      ) continue
      const namespace = start.expression.expression
      if (!ts.isIdentifier(namespace)) continue
      const module = yield* Nano.orUndefined(
        parser.isNodeReferenceToPackageModuleApi("effect", "value")(start.expression)
      )
      if (
        !module ||
        module !==
          (yield* Nano.orUndefined(
            parser.isNodeReferenceToPackageModuleApi("effect", "tagsExhaustive")(end.expression)
          ))
      ) continue
      const symbol = checker.getSymbolAtLocation(namespace)
      if (
        !symbol || !(symbol.flags & ts.SymbolFlags.Alias) ||
        checker.getAliasedSymbol(symbol) !== checker.getSymbolAtLocation(module)
      ) continue
      // Early v3 releases only support the curried valueTags(fields)(input).
      const valueTags = checker.getPropertyOfType(checker.getTypeAtLocation(namespace), "valueTags")
      if (
        !valueTags || !checker.getTypeOfSymbolAtLocation(valueTags, namespace).getCallSignatures().some(
          (signature) => signature.parameters.length === 2
        )
      ) continue
      report({
        location: node,
        messageText: "Use `Match.valueTags` to match a value exhaustively by tag in one call.",
        fixes: [{
          fixName: "matchValueTags_fix",
          description: "Replace with Match.valueTags",
          apply: Nano.gen(function*() {
            const tracker = yield* Nano.service(TypeScriptApi.ChangeTracker)
            tracker.replaceNode(
              sourceFile,
              node,
              ts.factory.createCallExpression(
                ts.factory.createPropertyAccessExpression(namespace, "valueTags"),
                undefined,
                [start.arguments[0], end.arguments[0]]
              )
            )
          })
        }]
      })
    }
  })
})
