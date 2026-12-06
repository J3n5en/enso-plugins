import type { EnsoCallContext, EnsoHostApi, EnsoMain, PluginEventName } from 'enso-plugin';

export interface TestingEnso extends EnsoMain {
  session: EnsoMain['session'] & {
    focusSubagent: EnsoHostApi['session.focusSubagent'];
    openChildRun: EnsoHostApi['session.openChildRun'];
  };
}

export interface TestingCall {
  api: string;
  args: unknown[];
}

export interface TestingLog {
  level: 'error';
  args: unknown[];
}

export interface FireOptions {
  timeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface Mounted {
  enso: TestingEnso;
  calls: TestingCall[];
  /** 夹具记下的宿主日志。没权限的 session.onTurnEnd 记成 error。 */
  logs: TestingLog[];
  tool(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  command(id: string, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  fire(
    event: PluginEventName | string,
    data: unknown,
    ctx?: Partial<EnsoCallContext>,
    opts?: FireOptions
  ): Promise<unknown>;
  schedule(id: string): Promise<unknown>;
  method(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  exported(name: string, args: unknown, ctx?: Partial<EnsoCallContext>): Promise<unknown>;
  turnEnd(sessionId: string): Promise<void>;
}

export interface MountOptions {
  /** 清单对象。有它就不读磁盘。 */
  manifest?: object;
  /** 含 enso-plugin.json 的目录。可以是路径、file: 字符串或 URL 对象。缺省是 enso-testing.mjs 所在目录。 */
  dir?: string | URL;
  config?: Record<string, unknown>;
  /** 按公开名字覆盖宿主调用的返回值，例如 host['ui.status.update']。 */
  host?: { [api: string]: any };
  pluginId?: string;
  dataDir?: string;
}

export function mountMain(
  activate: (enso: TestingEnso) => unknown,
  options?: MountOptions
): Promise<Mounted>;

export function fire(
  mounts: readonly Mounted[],
  event: string,
  data: unknown,
  ctx?: Partial<EnsoCallContext>,
  opts?: FireOptions
): Promise<unknown>;
