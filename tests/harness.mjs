let passed = 0, failed = 0;
export async function test(name, fn) {
  try { await fn(); passed++; console.log("  PASS  " + name); }
  catch (e) { failed++; console.log("  FAIL  " + name + "\n        " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join("\n        ") : e)); }
}
export function done() { console.log("\n" + passed + " passed, " + failed + " failed"); process.exit(failed ? 1 : 0); }
