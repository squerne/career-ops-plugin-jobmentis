// A minimal test runner. career-ops' plugin audit allows only some node: builtins in a
// plugin's tree, and node:test is not one of them, so the tests use node:assert and this.
// `node --test` runs each test file as its own process and reads its exit code.

let failed = 0;

/**
 * Run one test now and report it. Use with top-level await: `await test('name', async () => {})`.
 * @param {string} name @param {() => unknown | Promise<unknown>} fn
 */
export async function test(name, fn) {
  try {
    await fn();
    console.log(`  pass  ${name}`);
  } catch (err) {
    failed++;
    process.exitCode = 1;
    console.log(`  FAIL  ${name}`);
    console.log(String(/** @type {any} */ (err)?.stack || err).split('\n').map((l) => `        ${l}`).join('\n'));
  }
}

export function failures() {
  return failed;
}
