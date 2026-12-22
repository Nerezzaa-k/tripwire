const fs = require('fs');

const force = process.argv.includes('--force');
const old = fs.readFileSync('manifest.yml', 'utf8');
if (!force && old.includes('storage:app') && old.includes('tripwire-eval')) {
  console.log('manifest.yml is already configured. Pass --force to regenerate from manifest.template.yml.');
  process.exit(0);
}

const match = old.match(/ari:cloud:ecosystem::app\/[0-9a-f-]+/);
if (!match) {
  console.log('No app id found. Run this inside the folder made by "forge create".');
  process.exit(1);
}
const next = fs.readFileSync('manifest.template.yml', 'utf8').replace('APP_ID', match[0]);
fs.writeFileSync('manifest.yml', next);
console.log('manifest.yml is ready.');
