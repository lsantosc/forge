import { loadSkills } from "./catalog.js";
import { appName } from "@forge/contracts";

loadSkills();
console.log(appName.parse("runner"));
