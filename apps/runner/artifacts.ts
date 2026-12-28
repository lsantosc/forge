import type { ArtifactService, ArtifactRecord } from "@forge/artifacts";
import type { SandboxProvider, SandboxHandle } from "@forge/contracts";

export async function persistCheckpoint(
	sandbox: SandboxProvider,
	handle: SandboxHandle,
	artifacts: ArtifactService,
	identity: {
		organizationId: string;
		runId: string;
		stepId: string;
		key: string;
	},
): Promise<ArtifactRecord> {
	const checkpoint = await sandbox.checkpoint(handle);
	return artifacts.put({
		...identity,
		kind: "checkpoint",
		bytes: Buffer.from(JSON.stringify(checkpoint), "utf8"),
	});
}
