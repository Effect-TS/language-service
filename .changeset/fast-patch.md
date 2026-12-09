---
"@effect/language-service": patch
---

Speed up `effect-language-service patch`, `unpatch`, and `check` by avoiding full-file TypeScript AST parses, replacing repeated string slicing in `applyTextChanges` with single-pass chunk assembly, and deferring `TypeScriptContext` loading to commands that require it.
