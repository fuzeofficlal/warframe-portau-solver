const { createHash } = require('node:crypto');
const { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const read = name => readFileSync(join(__dirname, name), 'utf8');
const hash = contents => `'sha256-${createHash('sha256').update(contents).digest('base64')}'`;
const css = read('style.css').replaceAll('\r\n', '\n');
const scriptFiles = ['model.js', 'solver.js', 'policy.js', 'worker-handler.js', 'app.js'];
const release = join(__dirname, 'rl', 'release');
const improvedPolicy = join(release, 'counterfactual', 'policy.json');
const policyPath = existsSync(improvedPolicy) ? improvedPolicy : join(release, 'policy.json');
const policyData = existsSync(policyPath) ? `const PORTAU_POLICY_DATA = ${readFileSync(policyPath, 'utf8')};\n` : '';
const script = (policyData + scriptFiles.map(read).join('\n')).replaceAll('\r\n', '\n');

const page = read('index.html');
let standalone = page;
standalone = standalone.replace(`script-src 'self' file:; style-src 'self' file:`, `script-src ${hash(script)}; style-src ${hash(css)}`);
standalone = standalone.replace('<link rel="stylesheet" href="style.css">', () => `<style>${css}</style>`);
for (const file of scriptFiles) {
  standalone = standalone.replace(`<script defer src="${file}"></script>`, '');
}
standalone = standalone.replace('</body>', () => `<script>${script}</script>\n</body>`);
writeFileSync(join(__dirname, 'portau.html'), standalone, 'utf8');

const extension = join(__dirname, 'portau-chrome');
mkdirSync(extension, { recursive: true });
for (const name of readdirSync(join(__dirname, 'extension'))) {
  copyFileSync(join(__dirname, 'extension', name), join(extension, name));
}
for (const name of ['style.css', ...scriptFiles]) {
  copyFileSync(join(__dirname, name), join(extension, name));
}
const extensionPage = page
  .replace("script-src 'self' file:; style-src 'self' file:; worker-src blob:", "script-src 'self'; style-src 'self'; worker-src 'self'")
  .replace('  <script defer src="model.js"></script>', '  <script defer src="policy-data.js"></script>\n  <script defer src="model.js"></script>');
writeFileSync(join(extension, 'portau.html'), extensionPage, 'utf8');
writeFileSync(join(extension, 'policy-data.js'), policyData, 'utf8');
