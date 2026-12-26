// Copied into an isolated consumer, next to its installed tarball.
const assert = require("node:assert/strict");
const paths = require("./paths.json");

module.exports = async function smoke(imports) {
  for (const [path, symbol] of Object.entries(paths)) {
    const first = imports ? imports[path] : require(path);
    const second = imports ? require(path) : await import(path);
    assert.deepEqual(Object.keys(first).sort(), Object.keys(second).sort(), path);
    if (symbol) assert.equal(typeof first[symbol], "function", path);
    if (path === "@vein-dev/sdk") {
      assert.equal(first.Inngest, second.Inngest);
      assert.equal(first.StepError, second.StepError);
    }
    if (path.endsWith("/fastify")) assert.equal(typeof first.default, "function");
  }
};
