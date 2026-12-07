/**
 * The child-process half of the output-tool contract: the schema handoff a spawned step is given, the
 * registration it performs from it, and the bridge wiring that produces the handoff in the first place.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { Type } from "typebox"
import { describe, expect, it, vi } from "vitest"
import { readSubmittedPayload, SUBMIT_QUESTIONS_TOOL, SUBMIT_RESULT_TOOL } from "../src/engine/output-tools.ts"
import { createPiAgentBridge, inheritedExtensionArgs } from "../src/host/pi-agent.ts"
import { latestSubmissionAfterCursor, type ModelRegistry } from "../src/host/pi-agent-messages.ts"
import {
	readStepOutputToolSpec,
	registerStepOutputTools,
	registerStepOutputToolsFromEnv,
	STEP_OUTPUT_TOOLS_ENV,
	writeStepOutputToolSpec,
} from "../src/host/step-output-tools.ts"
import { fakeSessionManager } from "./fake-session-manager.ts"
import { assistantLine, fakeSubagentSpawner, scriptedSubagent } from "./fake-subagent.ts"
import { agentRequest, tempSessionsDir } from "./helpers.ts"

const outputSchema = Type.Object({ grade: Type.String() })
const identity = { runId: "run-1", path: "grade", attempt: 1 }
const outputToolSpec = { outputSchema, identity }
const scratch = () => mkdtempSync(path.join(tmpdir(), "step-output-tools-"))

function fakePi() {
	const registerTool = vi.fn<(tool: ToolDefinition) => void>()
	return { pi: { registerTool, on: () => {} } as unknown as ExtensionAPI, registerTool }
}

// --- the handoff ----------------------------------------------------------

describe("the schema handoff a spawned step is given", () => {
	it("round-trips the step's schema through the file", () => {
		const dir = scratch()
		const file = writeStepOutputToolSpec(dir, "step", { ...outputToolSpec, asks: true })

		expect(readStepOutputToolSpec(file)).toEqual({ ...outputToolSpec, asks: true })
	})

	it("returns undefined rather than throwing on a missing or corrupt handoff", () => {
		const dir = scratch()
		const corrupt = path.join(dir, "corrupt.json")
		writeFileSync(corrupt, "{not json", "utf8")

		expect(readStepOutputToolSpec(path.join(dir, "absent.json"))).toBeUndefined()
		expect(readStepOutputToolSpec(corrupt)).toBeUndefined()
		// A handoff that parses but carries no schema is not a handoff.
		writeFileSync(corrupt, JSON.stringify({ asks: true }), "utf8")
		expect(readStepOutputToolSpec(corrupt)).toBeUndefined()
		// A schema without framework attribution cannot produce a safely correlated submission.
		writeFileSync(corrupt, JSON.stringify({ outputSchema }), "utf8")
		expect(readStepOutputToolSpec(corrupt)).toBeUndefined()
	})
})

// --- registration ---------------------------------------------------------

describe("registration inside a spawned step", () => {
	it("registers workflow_submit_result typed by the step's own schema", () => {
		const { pi, registerTool } = fakePi()
		registerStepOutputTools(pi, outputToolSpec)

		expect(registerTool).toHaveBeenCalledTimes(1)
		const tool = registerTool.mock.calls[0]?.[0]
		expect(tool?.name).toBe(SUBMIT_RESULT_TOOL)
		expect(tool?.parameters).toEqual(Type.Object({ result: outputSchema }))
	})

	it("offers workflow_submit_questions only to a step that can block", () => {
		const asking = fakePi()
		registerStepOutputTools(asking.pi, { ...outputToolSpec, asks: true })
		expect(asking.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
			SUBMIT_RESULT_TOOL,
			SUBMIT_QUESTIONS_TOOL,
		])

		const plain = fakePi()
		registerStepOutputTools(plain.pi, outputToolSpec)
		expect(plain.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([SUBMIT_RESULT_TOOL])
	})

	it("requests no visible PI rendering for either internal output tool", () => {
		const { pi, registerTool } = fakePi()
		registerStepOutputTools(pi, { ...outputToolSpec, asks: true })

		for (const [tool] of registerTool.mock.calls) {
			expect(tool.renderShell).toBe("self")
			const callComponent = tool.renderCall?.({}, {} as never, {} as never)
			const resultComponent = tool.renderResult?.(
				{ content: [], details: undefined },
				{ expanded: false, isPartial: false },
				{} as never,
				{} as never,
			)
			expect(callComponent?.render(80)).toEqual([])
			expect(resultComponent?.render(80)).toEqual([])
		}
	})

	it("terminates PI and persists each attributed submission in tool-result details", async () => {
		const { pi, registerTool } = fakePi()
		registerStepOutputTools(pi, { ...outputToolSpec, asks: true })
		const tools = new Map(registerTool.mock.calls.map(([tool]) => [tool.name, tool]))

		const result = { result: { grade: "A" } }
		await expect(
			tools.get(SUBMIT_RESULT_TOOL)?.execute("result-call", result, undefined, undefined, {} as never),
		).resolves.toMatchObject({
			content: [{ type: "text" }],
			details: { type: "kimchi-workflow-step-submission", kind: "result", ...identity, payload: result },
			terminate: true,
		})

		const questions = { questions: [{ key: "scope", header: "Scope", question: "Which scope?", kind: "text" }] }
		await expect(
			tools.get(SUBMIT_QUESTIONS_TOOL)?.execute("questions-call", questions, undefined, undefined, {} as never),
		).resolves.toMatchObject({
			content: [{ type: "text" }],
			details: { type: "kimchi-workflow-step-submission", kind: "questions", ...identity, payload: questions },
			terminate: true,
		})
	})

	it.each([
		{
			toolName: SUBMIT_RESULT_TOOL,
			args: { result: { grade: "A" } },
			decoded: { kind: "result", value: { grade: "A" } },
		},
		{
			toolName: SUBMIT_QUESTIONS_TOOL,
			args: { questions: [{ key: "scope", header: "Scope", question: "Which scope?", kind: "text" }] },
			decoded: {
				kind: "questions",
				value: { questions: [{ key: "scope", header: "Scope", question: "Which scope?", kind: "text" }] },
			},
		},
	])("round-trips $toolName through persisted details into the engine payload", async ({ toolName, args, decoded }) => {
		const { pi, registerTool } = fakePi()
		registerStepOutputTools(pi, { ...outputToolSpec, asks: true })
		const tool = registerTool.mock.calls.map(([tool]) => tool).find((tool) => tool.name === toolName)
		if (!tool) throw new Error(`test bug: ${toolName} was not registered`)
		const manager = fakeSessionManager()
		const cursor = manager.getLeafId()
		const result = await tool.execute("call-1", args, undefined, undefined, {} as never)
		// PI persists the handler's result, not the assistant's proposed call. Exercise the JSON
		// boundary too, so recovery cannot accidentally rely on shared object references.
		manager.appendMessage(
			JSON.parse(JSON.stringify({ role: "toolResult", toolCallId: "call-1", toolName, ...result, isError: false })),
		)
		const submitted = latestSubmissionAfterCursor(manager.getBranch(), cursor, identity)

		expect(submitted).toEqual({ tool: toolName, arguments: args })
		expect(readSubmittedPayload(submitted)).toEqual(decoded)
	})

	it("registers nothing in an ordinary session, which is not a step", () => {
		const { pi, registerTool } = fakePi()

		expect(registerStepOutputToolsFromEnv(pi, {})).toBe(false)
		expect(registerTool).not.toHaveBeenCalled()
	})

	it("still reports a step child when the handoff cannot be read, so it never becomes a workflow host", () => {
		const { pi, registerTool } = fakePi()
		const env = { [STEP_OUTPUT_TOOLS_ENV]: path.join(scratch(), "absent.json") }
		const errors = vi.spyOn(console, "error").mockImplementation(() => {})

		// The handoff NAMED this process as a step, so it is one. Returning false would let it register
		// `/workflow` and start a nested run inside the run it belongs to.
		expect(registerStepOutputToolsFromEnv(pi, env)).toBe(true)
		expect(registerTool).not.toHaveBeenCalled()
		expect(errors).toHaveBeenCalledWith(expect.stringContaining("missing or unreadable"))
		errors.mockRestore()
	})

	it("registers from the environment when this process IS a spawned step", () => {
		const { pi, registerTool } = fakePi()
		const file = writeStepOutputToolSpec(scratch(), "step", outputToolSpec)

		expect(registerStepOutputToolsFromEnv(pi, { [STEP_OUTPUT_TOOLS_ENV]: file })).toBe(true)
		expect(registerTool).toHaveBeenCalledTimes(1)
	})

	it("consumes the handoff, so a process the step itself launches does not inherit it", () => {
		const file = writeStepOutputToolSpec(scratch(), "step", outputToolSpec)
		const env = { [STEP_OUTPUT_TOOLS_ENV]: file }

		expect(registerStepOutputToolsFromEnv(fakePi().pi, env)).toBe(true)
		expect(env[STEP_OUTPUT_TOOLS_ENV]).toBeUndefined()

		// A descendant inheriting that environment is an ordinary session: tools stay off, /workflow stays on.
		const descendant = fakePi()
		expect(registerStepOutputToolsFromEnv(descendant.pi, env)).toBe(false)
		expect(descendant.registerTool).not.toHaveBeenCalled()
	})
})

describe("inheritedExtensionArgs", () => {
	it("normalises both spellings to the short form the child is spawned with", () => {
		expect(inheritedExtensionArgs(["node", "kimchi", "-e", "a", "--extension", "b", "--extension=c"])).toEqual([
			"-e",
			"a",
			"-e",
			"b",
			"-e",
			"c",
		])
	})

	it("forwards nothing when the parent named no extension", () => {
		expect(inheritedExtensionArgs(["node", "kimchi", "--model", "kimchi-dev/kimi-k2.7"])).toEqual([])
	})

	it("never consumes a following flag as an extension spec", () => {
		expect(inheritedExtensionArgs(["node", "kimchi", "-e"])).toEqual([])
	})
})

// --- the bridge produces the handoff --------------------------------------

describe("the background bridge hands the contract to the child", () => {
	const sessionsDir = tempSessionsDir()
	const noopPi = { on: () => {} } as unknown as ExtensionAPI
	const fixedResolver = (args: readonly string[]) => ({ command: "pi", args })
	const registry = { find: () => undefined } as unknown as ModelRegistry

	async function spawnStep(request: Parameters<typeof agentRequest>[0]) {
		const { spawn, calls } = scriptedSubagent([assistantLine("ok", 1), ""].join("\n"))
		const startAgent = createPiAgentBridge(noopPi, fixedResolver, spawn)(registry, sessionsDir)
		await startAgent(agentRequest(request)).sendAndAwaitEnd("go")
		return calls[0]
	}

	it("passes a handoff the child can read at the moment it starts", async () => {
		// Read from inside the spawn: the handoff is deleted once the child has had it, so asserting after
		// the run would only prove the cleanup ran.
		let seen: unknown
		const { spawn, calls } = fakeSubagentSpawner((child, call) => {
			const file = call.env?.[STEP_OUTPUT_TOOLS_ENV]
			seen = file ? readStepOutputToolSpec(file) : undefined
			child.write([assistantLine("ok", 1), ""].join("\n"))
			void child.exit(0)
		})
		const startAgent = createPiAgentBridge(noopPi, fixedResolver, spawn)(registry, sessionsDir)
		await startAgent(agentRequest({ stepName: "bg", background: true, outputSchema, asks: true })).sendAndAwaitEnd("go")

		expect(seen).toEqual({
			outputSchema,
			asks: true,
			identity: { runId: "workflow-test-1a2b3c4d", path: "bg", attempt: 1 },
		})
		expect(calls[0]?.env?.[STEP_OUTPUT_TOOLS_ENV]).toBeTruthy()
	})

	it("deletes the handoff once the child has started, leaving nothing beside the user's sessions", async () => {
		const call = await spawnStep({ stepName: "bg", background: true, outputSchema })

		const file = call?.env?.[STEP_OUTPUT_TOOLS_ENV] as string
		expect(file).toBeTruthy()
		expect(existsSync(file)).toBe(false)
	})

	it("gives concurrent items of one resumable step distinct handoffs", async () => {
		// `resumable` names ONE session file for every execution; two `.foreach` items sharing a handoff
		// would let writeFileSync's truncate hand a sibling an empty read.
		const first = await spawnStep({
			stepName: "worker",
			isolated: true,
			resumeKey: "worker",
			path: "items@0/worker",
			outputSchema,
		})
		const second = await spawnStep({
			stepName: "worker",
			isolated: true,
			resumeKey: "worker",
			path: "items@1/worker",
			outputSchema,
		})

		expect(first?.env?.[STEP_OUTPUT_TOOLS_ENV]).not.toBe(second?.env?.[STEP_OUTPUT_TOOLS_ENV])
	})

	it("passes only the worker permission posture and memory opt-out without an output contract", async () => {
		const call = await spawnStep({ stepName: "bg", background: true })

		expect(call?.env).toEqual({ KIMCHI_PERMISSIONS: "yolo", KIMCHI_MEMORY: "off" })
	})

	it("forwards the parent's own -e flags only when there are tools to register", async () => {
		const argv = [...process.argv]
		process.argv = ["node", "kimchi", "-e", "npm:@kimchi-dev/kimchi-workflows"]
		try {
			const withTools = await spawnStep({ stepName: "bg", background: true, outputSchema })
			expect(withTools?.args).toContain("npm:@kimchi-dev/kimchi-workflows")

			const withoutTools = await spawnStep({ stepName: "bg", background: true })
			expect(withoutTools?.args).not.toContain("npm:@kimchi-dev/kimchi-workflows")
		} finally {
			process.argv = argv
		}
	})

	it("keeps the parent's skill selection for background and isolated steps", async () => {
		const argv = process.argv
		const selection = ["--no-skills", "--skill", "/skills/first", "--skill", "/path with spaces/second"]
		process.argv = ["node", "pi", ...selection, "--system-prompt", "--skill", "prompt text"]
		try {
			for (const request of [{ background: true }, { isolated: true, outputSchema }]) {
				const call = await spawnStep({ stepName: "child", ...request })
				expect(call?.args.slice(call.args.indexOf("--no-skills"))).toEqual(selection)
			}
		} finally {
			process.argv = argv
		}
	})
})
