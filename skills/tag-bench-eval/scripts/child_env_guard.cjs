// Preloaded only into the evaluator CLI. Model-generated builds/replayers must
// never inherit real API keys from the evaluator's own process environment.
const cp = require('node:child_process');
const {syncBuiltinESMExports} = require('node:module');
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = cp[name];
  cp[name] = function(...args) {
    let index = args.findIndex((x, i) => i > 0 && x && typeof x === 'object' && !Array.isArray(x));
    if (index < 0) {
      index = typeof args.at(-1) === 'function' ? args.length - 1 : args.length;
      args.splice(index, 0, {});
    }
    const options = {...args[index]};
    options.env = Object.fromEntries(Object.entries(options.env || process.env)
      .filter(([k]) => !/KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/i.test(k)));
    args[index] = options;
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();
