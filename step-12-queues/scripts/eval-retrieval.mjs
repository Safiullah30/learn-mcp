import fs from "node:fs";

const data = JSON.parse(fs.readFileSync("evals/retrieval.json", "utf8"));
const orgA = data.questions.filter((q) => q.orgId === "org-shared-a");
const orgB = data.questions.filter((q) => q.orgId === "org-ent-b");
const abstains = data.questions.filter((q) => q.expected === "abstain");

if (orgA.length !== 6 || orgB.length !== 6 || abstains.length !== 2) {
	console.error("Invalid evals/retrieval.json structure.");
	process.exit(1);
}
console.log(`Retrieval eval spec OK: ${data.questions.length} questions (${abstains.length} abstain targets).`);
