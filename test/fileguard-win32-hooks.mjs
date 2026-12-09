/**
 * 测试用 ESM loader 钩子：把 `node:path` 换成 win32 实现，让 fileguard 的路径判定
 * 能在 Linux/macOS 上按 Windows 语义执行。只被 fileguard-win32.test.mjs 的子进程按需加载，
 * 单独作为测试文件执行时只导出钩子，不做任何事。
 *
 * 置 FG_WIN32_FS=1 时再接管 `node:fs`：所有 Windows 形状的路径都视为存在。路径判定要先
 * canonicalize 才给出 allowed，而 Linux 上没有 `J:\`，真实 fs 会让每次判定都变成「无法规范化」；
 * 这个假 fs 让 allowed 判定在模拟里也是真的。
 */
const SHIM_URL =
  'data:text/javascript,' +
  encodeURIComponent('const p = process.getBuiltinModule("node:path").win32; export default p;');

const SHIM_FS_URL =
  'data:text/javascript,' +
  encodeURIComponent(`
const entry = () => ({ isDirectory: () => true, isFile: () => true, isSymbolicLink: () => false, size: 16 });
export default {
  lstatSync: () => entry(),
  statSync: () => entry(),
  realpathSync: (p) => String(p),
  readFileSync: () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  },
};
`);

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'node:path') return { url: SHIM_URL, shortCircuit: true };
  if (specifier === 'node:fs' && process.env.FG_WIN32_FS === '1') return { url: SHIM_FS_URL, shortCircuit: true };
  return nextResolve(specifier, context);
}
