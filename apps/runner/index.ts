import { loadSkills } from "./catalog.js";
import { appName } from "@forge/contracts";
import { serve } from "./remote.js";

loadSkills();
const args = process.argv.slice(2);
if (!args.length) console.log(appName.parse("runner"));
else
	try {
		if (args.length !== 1 || args[0] !== "serve")
			throw Error("RUNNER_CONFIG_INVALID");
		await serve();
	} catch (error) {
		const code = error instanceof Error ? error.message : "";
		console.error(
			["RUNNER_CONFIG_INVALID", "INVALID_RUNNER", "STALE_SESSION"].includes(
				code,
			)
				? code
				: "RUNNER_UNAVAILABLE",
		);
		process.exitCode = 1;
	}
