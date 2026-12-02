import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile, cp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CHECK = `
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
const names = [...basicCatalog.functions.values()].map((fn) => fn.name);
const components = [...basicCatalog.components.keys()];
if (basicCatalog.id !== 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json') {
  throw new Error('unexpected catalog id ' + basicCatalog.id);
}
if (!names.includes('openUrl')) throw new Error('openUrl missing from basic functions: ' + names.join(','));
for (const name of ['Card','Column','Row','Text','TextField','ChoicePicker','CheckBox','Button','Divider']) {
  if (!components.includes(name)) throw new Error('missing component ' + name);
}
console.log('catalog', basicCatalog.id);
console.log('functions', names.join(','));
`;

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`));
    });
  });
}

const here = dirname(fileURLToPath(import.meta.url));
const vendorDir = join(here, '..', 'vendor');
const bundlePath = join(vendorDir, 'a2ui.iife.js');
const licensePath = join(vendorDir, 'THIRD_PARTY_LICENSES.txt');

await mkdir(vendorDir, { recursive: true });
const { mkdtemp } = await import('node:fs/promises');
const dir = await mkdtemp(join(tmpdir(), 'enso-genui-a2ui-'));
try {
  await cp(join(here, 'package.json'), join(dir, 'package.json'));
  await cp(join(here, 'package-lock.json'), join(dir, 'package-lock.json'));
  await cp(join(here, 'entry.js'), join(dir, 'entry.js'));
  await run('npm', ['ci', '--ignore-scripts'], dir);
  await run('node', ['--input-type=module', '-e', CHECK], dir);

  const esbuild = (await import(pathToFileURL(join(dir, 'node_modules/esbuild/lib/main.js')).href)).default;
  await esbuild.build({
    absWorkingDir: dir,
    entryPoints: ['entry.js'],
    bundle: true,
    format: 'iife',
    globalName: 'EnsoA2UI',
    minify: true,
    target: ['es2020'],
    legalComments: 'external',
    outfile: bundlePath,
    define: { 'process.env.NODE_ENV': '"production"' },
    alias: {
      '@a2ui/lit': join(dir, 'node_modules/@a2ui/lit/src/surface/a2ui-surface.js'),
    },
  });

  let js = await readFile(bundlePath, 'utf8');
  const openCall = 'window.open(r.href,"_blank","noopener,noreferrer")';
  if (!js.includes(openCall)) {
    throw new Error('openUrl call site not found; the bundle still contains a callable window.open');
  }
  js = js.replaceAll(openCall, 'void 0');
  if (js.includes('window.open(')) throw new Error('window.open( remains in the bundle');
  js = js.replaceAll('</script', '<\\/script').replaceAll('</style', '<\\/style');
  await writeFile(bundlePath, js);
  const legal = await readFile(`${bundlePath}.LEGAL.txt`, 'utf8');
  await rm(`${bundlePath}.LEGAL.txt`);
  await writeFile(licensePath, legal);
  const size = (await stat(bundlePath)).size;
  process.stdout.write(`wrote ${bundlePath} (${size} bytes) global EnsoA2UI\n`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
