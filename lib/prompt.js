const readline = require('readline');
function ask(prompt, hidden) {
  if (!process.stdin.isTTY) { console.error('Run this in an interactive terminal.'); process.exit(1); }
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.on('SIGINT', () => { console.log(''); process.exit(130); });
    rl.question(prompt, a => { rl.close(); if (hidden) console.log(''); resolve(a); });
    if (hidden) rl._writeToOutput = () => {}; // do not echo secrets
  });
}
module.exports = { ask };
