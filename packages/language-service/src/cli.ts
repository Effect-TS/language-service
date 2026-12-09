#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Command } from "effect/cli"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import packageJson from "../package.json"
import { check } from "./cli/check"
import { codegen } from "./cli/codegen"
import { config } from "./cli/config"
import { diagnostics } from "./cli/diagnostics"
import { layerInfo } from "./cli/layerinfo"
import { overview } from "./cli/overview"
import { patch } from "./cli/patch"
import { quickfixes } from "./cli/quickfixes"
import { setup } from "./cli/setup"
import { unpatch } from "./cli/unpatch"
import { TypeScriptContext } from "./cli/utils"

const typeScriptLayer = TypeScriptContext.live(process.cwd())

const cliCommand = Command.make(
  "effect-language-service",
  {},
  () => Console.log("Please select a command or run --help.")
).pipe(Command.withSubcommands([
  {
    group: "Getting started",
    commands: [setup.pipe(Command.provide(typeScriptLayer)), config.pipe(Command.provide(typeScriptLayer))]
  },
  {
    group: "Diagnostics at compile-time",
    commands: [patch, unpatch, check]
  },
  {
    group: "Diagnostics",
    commands: [
      diagnostics.pipe(Command.provide(typeScriptLayer)),
      quickfixes.pipe(Command.provide(typeScriptLayer)),
      codegen.pipe(Command.provide(typeScriptLayer))
    ]
  },
  {
    group: "Project utilities",
    commands: [overview.pipe(Command.provide(typeScriptLayer)), layerInfo.pipe(Command.provide(typeScriptLayer))]
  }
]))

const main = Command.run(cliCommand, {
  version: packageJson.version
})

NodeRuntime.runMain(
  main.pipe(Effect.provide(NodeServices.layer)),
  { disableErrorReporting: false }
)
