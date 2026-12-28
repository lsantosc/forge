import { compileWorkflow, type WorkflowSnapshot } from "@forge/contracts";
import { loadSkills } from "./catalog.js";
export { loadSkills, sha } from "./catalog.js";

export function compileTlc(
	source: string,
	input: Pick<WorkflowSnapshot, "baseSha" | "policy">,
) {
	return compileWorkflow(source, input, () => {
		const catalog = loadSkills();
		return (id) => catalog.find((skill) => skill.id === id)?.sha256;
	});
}
