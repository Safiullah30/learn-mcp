import fs from "node:fs";

const data = JSON.parse(fs.readFileSync("evals/retrieval.json", "utf8"));
console.log(`Loaded ${data.questions.length} retrieval eval questions (threshold=${data.threshold}).`);
console.log("Set DATABASE_URL and Workers AI credentials to persist embeddings to Neon.");
