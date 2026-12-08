/**
 * 测试用 ESM loader 钩子：把 `node:path` 换成 win32 实现，让 fileguard 的路径判定
 * 能在 Linux/macOS 上按 Windows 语义执行。只被 fileguard-win32.test.mjs 的子进程按需加载，
 * 单独作为测试文件执行时只导出钩子，不做任何事。
 */
const SHIM_URL =
  'data:text/javascript,' +
  encodeURIComponent('const p = process.getBuiltinModule("node:path").win32; export default p;');

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'node:path') return { url: SHIM_URL, shortCircuit: true };
  return nextResolve(specifier, context);
}
