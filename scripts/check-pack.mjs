// Fails when `npm pack` would ship tests, env files, logs or anything but dist/, README and LICENSE,
// or when the files that main and types point at are missing. Run after `npm run build`.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const output = execSync("npm pack --dry-run --json --ignore-scripts", {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
});
const [{ files }] = JSON.parse(output);
const paths = files.map((f) => f.path);

const allowed = (p) => ["package.json", "README.md", "LICENSE"].includes(p) || p.startsWith("dist/");
const forbidden = (p) =>
  /(^|\/)(tests?|examples|fixtures|docs|\.github)\//.test(p) ||
  /\.(test|spec)\./.test(p) ||
  /(^|\/)\.env/.test(p) ||
  /\.(log|tsbuildinfo)$/.test(p);

const problems = [];
for (const p of paths) {
  if (!allowed(p) || forbidden(p)) problems.push(`unexpected file in the tarball: ${p}`);
}
for (const entry of [pkg.main, pkg.types]) {
  const wanted = entry.replace(/^\.\//, "");
  if (!paths.includes(wanted)) problems.push(`${wanted} (from package.json) is not in the tarball; did the build run?`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${pkg.name}@${pkg.version}: ${paths.length} files, nothing unexpected`);
