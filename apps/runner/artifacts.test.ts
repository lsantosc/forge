import { expect, test } from "bun:test";
import { persistCheckpoint } from "./artifacts.js";
import type { ArtifactInput, ArtifactService } from "@forge/artifacts";
import type { SandboxHandle, SandboxProvider } from "@forge/contracts";

test("LSAC36 C3 passed", async () => {
	const checkpoint = {
		baseSha: "a".repeat(40),
		headSha: "b".repeat(40),
		branch: null,
		dirty: true,
	};
	let stored: ArtifactInput | undefined;
	const sandbox = {
		checkpoint: async () => checkpoint,
	} as unknown as SandboxProvider;
	const artifacts = {
		put: async (input: ArtifactInput) => {
			stored = input;
			return {
				id: "artifact-id",
				sha256: "a".repeat(64),
				size:
					input.bytes instanceof Uint8Array ? input.bytes.byteLength : 0,
			};
		},
	} as unknown as ArtifactService;
	await persistCheckpoint(sandbox, {} as SandboxHandle, artifacts, {
		organizationId: "organization-id",
		runId: "run-id",
		stepId: "step-id",
		key: "checkpoint",
	});
	expect(stored?.kind).toBe("checkpoint");
	expect(stored?.key).toBe("checkpoint");
	expect(JSON.parse(stored?.bytes.toString() ?? "{}")).toEqual(checkpoint);
	expect(
		Object.keys(JSON.parse(stored?.bytes.toString() ?? "{}")).sort(),
	).toEqual(["baseSha", "branch", "dirty", "headSha"]);
});
