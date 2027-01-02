import type { IpcInvokeEvent, IpcMainRegistrar, MainIpcContext } from './types';

const GUARDED_REGISTRAR_TAG = Symbol('guardedIpcMainRegistrar');

type TaggedRegistrar = IpcMainRegistrar & {
  [GUARDED_REGISTRAR_TAG]?: boolean;
};

/**
 * 校验特权 IPC 请求的发送方 frame URL 必须来自受信任的应用渲染入口。
 * 拒绝缺失 senderFrame、已卸载 frame、子 frame 逃逸或非本应用来源的调用。
 */
export function assertTrustedIpcSender(
  event: IpcInvokeEvent | null | undefined,
  isAllowedUrl: (url: string) => boolean
): void {
  const senderFrame = event?.senderFrame;
  const mainFrame = event?.sender?.mainFrame;
  if (mainFrame && senderFrame !== mainFrame) {
    throw new Error('拒绝来自非顶层主帧的特权 IPC 调用。');
  }
  const frameUrl = senderFrame?.url;
  if (typeof frameUrl !== 'string' || !isAllowedUrl(frameUrl)) {
    throw new Error('拒绝来自非本应用页面的特权 IPC 调用。');
  }
}

/**
 * 返回受 senderGuard 保护的 ipcMain 注册器（幂等包装，避免重复叠加校验）。
 * 若上下文提供了 assertTrustedIpcSender，则每个经由该注册器挂载的 IPC 通道都会先验发送源。
 */
export function getGuardedIpcMain(ctx: Pick<MainIpcContext, 'ipcMain' | 'assertTrustedIpcSender'>): IpcMainRegistrar {
  const assertSender = ctx.assertTrustedIpcSender;
  if (!assertSender) {
    return ctx.ipcMain;
  }
  const raw = ctx.ipcMain as TaggedRegistrar;
  if (raw[GUARDED_REGISTRAR_TAG]) {
    return raw;
  }
  const wrapped: TaggedRegistrar = {
    [GUARDED_REGISTRAR_TAG]: true,
    handle: ((channel: string, listener: (event: IpcInvokeEvent, ...args: unknown[]) => unknown) => {
      return raw.handle(channel, (event: IpcInvokeEvent, ...args: unknown[]) => {
        assertSender(event);
        return listener(event, ...args);
      });
    }) as IpcMainRegistrar['handle'],
  };
  return wrapped;
}
