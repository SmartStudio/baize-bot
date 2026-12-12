import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, type Mock, type MockInstance, vi } from "vitest";
import type { ComputerId } from "@baize/shared";

process.setMaxListeners(30);

const sockets: FakeSocket[] = [];
const children: FakeChild[] = [];
const reapedProfiles = vi.hoisted((): string[] => []);
const electronState = vi.hoisted(() => ({ packaged: false, ready: false, openAtLogin: false }));
const ipcHandlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
const autoUpdater = vi.hoisted(() => ({
  on: vi.fn(),
  setFeedURL: vi.fn(),
  checkForUpdates: vi.fn(),
  quitAndInstall: vi.fn(),
}));
const appOn = vi.hoisted(() => vi.fn());
const appFocus = vi.hoisted(() => vi.fn());
const appExit = vi.hoisted(() => vi.fn());
const appQuit = vi.hoisted(() => vi.fn());
const registeredShortcuts = vi.hoisted(() => new Map<string, () => void>());
const shortcutRegister = vi.hoisted(() =>
  vi.fn((accelerator: string, callback: () => void) => {
    registeredShortcuts.set(accelerator, callback);
    return true;
  }),
);
const shortcutUnregisterAll = vi.hoisted(() =>
  vi.fn(() => {
    registeredShortcuts.clear();
  }),
);
const authCompleted = vi.hoisted(() => vi.fn());
const reapGate = vi.hoisted(() => ({ current: null as Promise<void> | null }));
const showMessageBox = vi.hoisted(() => vi.fn());
const dockBadges = vi.hoisted((): string[] => []);
const notifications = vi.hoisted(() => ({
  supported: false,
  shown: [] as Array<{ title: string; body: string; clicks: Array<() => void> }>,
}));
type FakeWindow = Record<string, unknown> & {
  destroyed: boolean;
  on: MockInstance;
  show: MockInstance;
  hide: MockInstance;
};
// 真窗口销毁后再调用会抛这条错，假窗口照样抛，才能抓住使用已销毁对象的缺陷。
function liveCall<T = undefined>(window: { destroyed: boolean }, value?: T): T {
  if (window.destroyed) throw new Error("Object has been destroyed");
  return value as T;
}
const windows = vi.hoisted((): FakeWindow[] => []);
const trays = vi.hoisted((): Array<{ on: MockInstance; setTitle: MockInstance; setToolTip: MockInstance }> => []);
const fsState = vi.hoisted(() => ({ credentials: null as string | null, writeError: null as Error | null }));
const fsWrites = vi.hoisted((): string[] => []);
const fetchState = vi.hoisted(() => ({
  meOk: false,
  meGate: null as Promise<void> | null,
  ownerId: "user-1",
  localComputer: null as Promise<unknown> | null,
  urls: [] as string[],
  pendingByBot: [] as number[],
  localResponses: [] as unknown[],
  localRequests: [] as Array<RequestInit | undefined>,
}));
// 比任何系统的 pid_max 都大，真发出信号也落不到别人的进程上。
const FAKE_PID_BASE = 2 ** 30;

class FakeSocket extends EventEmitter {
  static readonly OPEN = 1;
  readonly readyState = FakeSocket.OPEN;
  readonly close = vi.fn(() => this.emit("close"));

  constructor() {
    super();
    sockets.push(this);
  }
}

class FakeChild extends EventEmitter {
  readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(pid: number) {
    super();
    this.pid = pid;
    children.push(this);
  }
}

const fakeWindow = (): object => {
  let url = "";
  const window: FakeWindow = {
    destroyed: false,
    webContents: {
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => liveCall(window, url)),
      send: vi.fn(() => liveCall(window)),
    },
    once: vi.fn(),
    on: vi.fn(),
    isDestroyed: () => window.destroyed,
    loadURL: vi.fn(async (next: string) => {
      url = next;
    }),
    show: vi.fn(() => liveCall(window)),
    hide: vi.fn(() => liveCall(window)),
    focus: vi.fn(() => liveCall(window)),
    isVisible: vi.fn(() => liveCall(window, false)),
    isFocused: vi.fn(() => liveCall(window, true)),
    isMinimized: vi.fn(() => liveCall(window, false)),
    restore: vi.fn(() => liveCall(window)),
    getSize: vi.fn(() => liveCall(window, [390, 560])),
    setPosition: vi.fn(() => liveCall(window)),
  };
  windows.push(window);
  return window;
};

vi.mock("electron", () => {
  return {
    app: {
      get isPackaged() {
        return electronState.packaged;
      },
      whenReady: () => (electronState.ready ? Promise.resolve() : new Promise<void>(() => undefined)),
      on: appOn,
      getPath: () => "/tmp/baize-desktop-test",
      getVersion: () => "0.1.0",
      getAppPath: () => "/tmp/baize-desktop-test/app",
      getLoginItemSettings: () => ({ openAtLogin: electronState.openAtLogin }),
      setLoginItemSettings: vi.fn(({ openAtLogin }: { openAtLogin: boolean }) => {
        electronState.openAtLogin = openAtLogin;
      }),
      setAboutPanelOptions: vi.fn(),
      focus: appFocus,
      exit: appExit,
      quit: appQuit,
      dock: {
        setIcon: vi.fn(),
        setBadge: (text: string) => dockBadges.push(text),
      },
    },
    autoUpdater,
    BrowserWindow: vi.fn(fakeWindow),
    dialog: { showErrorBox: vi.fn(), showMessageBox },
    globalShortcut: {
      register: shortcutRegister,
      unregisterAll: shortcutUnregisterAll,
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
        ipcHandlers.set(channel, handler),
    },
    Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn() },
    nativeImage: {
      createFromDataURL: vi.fn(() => ({ setTemplateImage: vi.fn() })),
      createFromPath: vi.fn(() => ({ isEmpty: () => true })),
    },
    Notification: Object.assign(
      vi.fn((options: { title: string; body: string }) => {
        const notice = { ...options, clicks: [] as Array<() => void> };
        return {
          on: (event: string, listener: () => void) => {
            if (event === "click") notice.clicks.push(listener);
          },
          show: () => notifications.shown.push(notice),
        };
      }),
      { isSupported: () => notifications.supported },
    ),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (text: string) => Buffer.from(text),
      decryptString: (data: Buffer) => data.toString(),
    },
    session: {
      defaultSession: {
        webRequest: { onCompleted: authCompleted },
        cookies: { get: vi.fn(async () => []) },
        fetch: vi.fn(async (url: string, init?: RequestInit) => {
          fetchState.urls.push(url);
          if (url.endsWith("/api/me")) {
            await fetchState.meGate;
            return {
              ok: fetchState.meOk,
              json: async () => ({
                user: {
                  id: fetchState.ownerId,
                  name: "用户",
                  email: "user@baize.dev",
                  createdAt: "2026-10-14T00:00:00.000Z",
                },
              }),
            };
          }
          if (url.endsWith("/api/bots")) {
            return {
              ok: true,
              json: async () => ({
                items: fetchState.pendingByBot.map((pendingApprovals, index) => ({
                  bot: {
                    id: `bot-${index}`,
                    ownerId: fetchState.ownerId,
                    role: "member",
                    name: `小服${index}`,
                    hue: "sky",
                    shape: "cloud",
                    runState: "running",
                    createdAt: "2026-10-14T00:00:00.000Z",
                  },
                  groupId: `group-${index}`,
                  lastMessage: null,
                  pendingApprovals,
                  pendingHandoffs: 0,
                })),
              }),
            };
          }
          if (url.endsWith("/api/groups")) return { ok: true, json: async () => ({ items: [] }) };
          if (url.endsWith("/api/computers/local")) {
            fetchState.localRequests.push(init);
            if (fetchState.localResponses.length > 0) return fetchState.localResponses.shift();
            if (fetchState.localComputer !== null) return fetchState.localComputer;
          }
          return { ok: false };
        }),
      },
    },
    Tray: vi.fn(() => {
      const tray = {
        setToolTip: vi.fn(),
        setTitle: vi.fn(),
        getBounds: () => ({ x: 0, y: 0, width: 20, height: 20 }),
        on: vi.fn(),
      };
      trays.push(tray);
      return tray;
    }),
  };
});

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    readFile: async (path: string) => {
      if (path.endsWith("computer-credentials.json") && fsState.credentials !== null) return fsState.credentials;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    writeFile: async (path: string, value: string) => {
      fsWrites.push(path);
      if (fsState.writeError !== null) throw fsState.writeError;
      if (path.endsWith("computer-credentials.json")) fsState.credentials = value;
    },
    unlink: vi.fn(async () => {
      fsState.credentials = null;
    }),
  };
});
vi.mock("../src/proxy.js", () => ({ startUiServer: async () => ({ origin: "http://127.0.0.1:1" }) }));
vi.mock("ws", () => ({ default: FakeSocket }));
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    spawn: vi.fn(() => new FakeChild(FAKE_PID_BASE + children.length)),
    spawnSync: vi.fn(() => ({ stdout: "", stderr: "", status: 0 })),
  };
});

vi.mock("@baize/computer-agent/chrome-process", async () => {
  const actual = await vi.importActual<typeof import("@baize/computer-agent/chrome-process")>(
    "@baize/computer-agent/chrome-process",
  );
  return {
    ...actual,
    reapProfileChromes: async (profileDir: string) => {
      reapedProfiles.push(profileDir);
      await reapGate.current;
      return [];
    },
  };
});

async function loadMain(): Promise<typeof import("../src/main.js")> {
  vi.resetModules();
  sockets.length = 0;
  children.length = 0;
  reapedProfiles.length = 0;
  windows.length = 0;
  trays.length = 0;
  fsWrites.length = 0;
  fetchState.urls.length = 0;
  dockBadges.length = 0;
  notifications.shown.length = 0;
  registeredShortcuts.clear();
  shortcutRegister.mockImplementation((accelerator: string, callback: () => void) => {
    registeredShortcuts.set(accelerator, callback);
    return true;
  });
  shortcutUnregisterAll.mockImplementation(() => {
    registeredShortcuts.clear();
  });
  ipcHandlers.clear();
  return import("../src/main.js");
}

const credentials = { computerId: "computer-1" as ComputerId, token: "token-1" };

const agentChromeProfile = "/tmp/baize-desktop-test/bots/chrome-profile";

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const fakeEvent = (): { preventDefault: MockInstance } => ({ preventDefault: vi.fn() });

const confirmNotice = (groupId: string | null) => ({
  type: "notify",
  notice: { kind: "confirm", text: "批准小服发送邮件", groupId, at: "2026-10-14T00:00:00.000Z" },
});

async function reconnectFromMenu(): Promise<void> {
  const { Menu } = await import("electron");
  const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
  const submenu = template?.[0]?.submenu as import("electron").MenuItemConstructorOptions[];
  const item = submenu.find((entry) => entry.label === "在这台 Mac 上连接…");
  expect(submenu.find((entry) => entry.label === "这台 Mac 没有连上")?.enabled).toBe(false);
  expect(item?.enabled).toBe(true);
  item?.click?.({} as never, undefined, {} as never);
}

async function openAtLoginMenuItem(): Promise<import("electron").MenuItemConstructorOptions | undefined> {
  const { Menu } = await import("electron");
  const template = vi.mocked(Menu.buildFromTemplate).mock.calls.at(-1)?.[0];
  const submenu = template?.[0]?.submenu as import("electron").MenuItemConstructorOptions[];
  return submenu.find((entry) => entry.label === "开机时启动白泽");
}

describe("桌面主进程代理流程", () => {
  let kill: MockInstance<typeof process.kill>;

  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    fsState.credentials = null;
    fsState.writeError = null;
    reapGate.current = null;
    fetchState.meOk = false;
    fetchState.meGate = null;
    fetchState.ownerId = "user-1";
    fetchState.localComputer = null;
    fetchState.localResponses.length = 0;
    fetchState.localRequests.length = 0;
    fetchState.pendingByBot = [];
    notifications.supported = false;
    showMessageBox.mockReset().mockResolvedValue({ response: 1 });
    kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  });

  afterEach(() => {
    kill.mockRestore();
  });

  it("第二次 connectPush 建立后，旧连接关闭不再安排重连", async () => {
    const main = await loadMain();
    const session = { cookies: { get: vi.fn(async () => []) } };

    main.connectPush(session as never, "http://127.0.0.1:3001");
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    main.connectPush(session as never, "http://127.0.0.1:3001");
    await vi.waitFor(() => expect(sockets).toHaveLength(2));

    sockets[0]?.emit("close");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(sockets).toHaveLength(2);
  }, 5_000);

  it("旧代理 stopping 时 startAgent 仍启动替换代理", async () => {
    const main = await loadMain();

    const initial = main.startAgent(credentials, 1_000);
    const initialRejected = expect(initial).rejects.toBeInstanceOf(main.AgentReplacedError);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const stopping = main.stopAgent();
    await vi.waitFor(() => expect(children[0]?.stdin.writableEnded).toBe(true));

    const replacement = main.startAgent(credentials, 1_000);
    try {
      expect(children).toHaveLength(2);
      children[1]?.stdout.write('{"type":"online"}\n');
      await expect(replacement).resolves.toBeUndefined();
    } finally {
      children[0]?.emit("exit", 0, null);
      await initialRejected;
      await stopping;
      if (children[1] !== undefined) {
        const ending = main.stopAgent();
        children[1].emit("exit", 0, null);
        await ending;
      }
    }
  }, 5_000);

  it("旧代理还在停机时又换了新代理，停止新代理也要等旧代理停完", async () => {
    const main = await loadMain();
    const first = main.startAgent(credentials, 1_000);
    const firstRejected = expect(first).rejects.toBeInstanceOf(main.AgentReplacedError);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const stoppingOld = main.stopAgent();
    await vi.waitFor(() => expect(children[0]?.stdin.writableEnded).toBe(true));
    const replacement = main.startAgent(credentials, 1_000);
    children[1]?.stdout.write('{"type":"online"}\n');
    await replacement;

    let ended = false;
    const ending = main.stopAgent().then(() => {
      ended = true;
    });
    children[1]?.emit("exit", 0, null);
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(ended, "旧代理的停机还没完成").toBe(false);

    children[0]?.emit("exit", 0, null);
    await ending;
    await stoppingOld;
    await firstRejected;
    expect(ended).toBe(true);
  }, 5_000);

  it("startAgent 超时杀掉 child、回到 none，并允许下一次重新启动", async () => {
    vi.useFakeTimers();
    const main = await loadMain();

    const first = main.startAgent(credentials, 45_000);
    const firstRejected = expect(first).rejects.toThrow("45 秒");
    await vi.advanceTimersByTimeAsync(45_000);
    await firstRejected;
    expect(children).toHaveLength(1);
    expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGKILL");
    await vi.waitFor(() => expect(reapedProfiles, "超时强杀后按 profile 收助理 Chrome").toEqual([agentChromeProfile]));

    const second = main.startAgent(credentials, 45_000);
    expect(children).toHaveLength(2);
    children[1]?.stdout.write('{"type":"online"}\n');
    await expect(second).resolves.toBeUndefined();

    const ending = main.stopAgent();
    children[1]?.emit("exit", 0, null);
    await ending;
  });

  it("代理不理 SIGINT 时强杀整组，再按 profile 收助理 Chrome", async () => {
    vi.useFakeTimers();
    const main = await loadMain();
    const started = main.startAgent(credentials, 45_000);
    children[0]?.stdout.write('{"type":"online"}\n');
    await started;

    const stopping = main.stopAgent();
    await vi.advanceTimersByTimeAsync(2_000);
    await stopping;

    expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT");
    expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGKILL");
    expect(reapedProfiles).toEqual([agentChromeProfile]);
  });

  describe("登录与顶号", () => {
    let signalListeners: ReadonlyMap<"SIGINT" | "SIGTERM", readonly NodeJS.SignalsListener[]>;
    beforeEach(() => {
      signalListeners = new Map((["SIGINT", "SIGTERM"] as const).map((signal) => [signal, process.listeners(signal)]));
    });
    const saveLocalCredentials = (ownerId: string | undefined = "user-1"): void => {
      fsState.credentials = JSON.stringify({
        ...(ownerId === "legacy" ? {} : { ownerId }),
        computerId: credentials.computerId,
        encryptedToken: Buffer.from(credentials.token).toString("base64"),
      });
    };
    const success = () => ({ ok: true, status: 200, json: async () => credentials });
    const conflictText = "这个账号已经在另一台 Mac 上用过，继续会让那台退出";
    const conflict = () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: conflictText,
        computer: {
          id: credentials.computerId,
          ownerId: "user-1",
          kind: "local",
          host: "另一台 Mac",
          status: "online",
          idleSince: null,
          lastSeenAt: "2026-10-14T00:00:00.000Z",
          dispatchable: true,
        },
      }),
    });
    const boot = async () => {
      electronState.ready = true;
      const main = await loadMain();
      await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
      return main;
    };
    const login = async (statusCode = 200): Promise<void> => {
      const call = authCompleted.mock.calls[0];
      if (call === undefined) throw new Error("没有安装登录钩子");
      fetchState.meOk = true;
      (call[1] as (details: { statusCode: number }) => void)({ statusCode });
    };
    const emitOnline = async (index = 0): Promise<void> => {
      await vi.waitFor(() => expect(children).toHaveLength(index + 1));
      children[index]?.stdout.write('{"type":"online"}\n');
      await new Promise((resolve) => setImmediate(resolve));
    };
    afterEach(() => {
      electronState.ready = false;
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of process.listeners(signal)) {
          if (!signalListeners.get(signal)?.includes(listener)) process.removeListener(signal, listener);
        }
      }
    });

    it.each(["starting", "online"])("本地有凭据且代理 %s，重新登录不配对也不停机", async (state) => {
      saveLocalCredentials();
      await boot();
      await vi.waitFor(() => expect(children).toHaveLength(1));
      if (state === "online") await emitOnline();
      await login();
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toEqual([]);
      expect(children).toHaveLength(1);
      expect(kill).not.toHaveBeenCalled();
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
      children[0]?.emit("exit", 0, null);
    });

    it("本地有凭据但代理已退出，登录直接用原 token 启动", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      children[0]?.emit("exit", 0, null);
      await login();
      await emitOnline(1);
      expect(fetchState.localRequests).toEqual([]);
      expect(fsWrites).toEqual([]);
      expect(children[1]?.stdin.read()?.toString()).toContain('"token":"token-1"');
    });

    it.each(["user-2", "legacy"])("登录账号与凭据 %s 不匹配时先停旧代理再配对并绑定当前账号", async (owner) => {
      saveLocalCredentials(owner === "legacy" ? "legacy" : "user-1");
      await boot();
      await emitOnline();
      fetchState.ownerId = owner === "legacy" ? "user-1" : "user-2";
      fetchState.localResponses.push(success());
      await login();
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-FAKE_PID_BASE, "SIGINT"));
      expect(fetchState.localRequests, "账号不匹配必须先停旧代理").toEqual([]);
      children[0]?.emit("exit", 0, null);
      await emitOnline(1);
      expect(fetchState.localRequests).toHaveLength(1);
      expect(JSON.parse(fsState.credentials ?? "null")).toMatchObject({ ownerId: fetchState.ownerId });
      await login();
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests, "同账号再次登录复用新凭据").toHaveLength(1);
      children[1]?.emit("exit", 0, null);
    });

    it("409 用服务端文案确认，继续只重发一次带确认的请求并启动", async () => {
      fetchState.localResponses.push(conflict(), success());
      showMessageBox.mockResolvedValue({ response: 0 });
      await boot();
      await login();
      await emitOnline();
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ message: conflictText, buttons: ["在这台 Mac 上继续", "取消"] }),
      );
      expect(fetchState.localRequests).toHaveLength(2);
      expect(fetchState.localRequests[0]?.body).toBeUndefined();
      expect(JSON.parse(String(fetchState.localRequests[1]?.body))).toEqual({ confirmDisplace: true });
      expect(fsState.credentials).not.toBeNull();
    });

    it("409 取消不启动、不保存，菜单可再次配对", async () => {
      fetchState.localResponses.push(conflict());
      await boot();
      await login();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(0);
      expect(fsWrites).toEqual([]);
      expect(windows[0]?.destroyed).toBe(false);
      fetchState.localResponses.push(success());
      await reconnectFromMenu();
      await emitOnline();
      expect(fetchState.localRequests).toHaveLength(2);
    });

    it("配对请求和 409 确认之前都不停旧代理，取消后原代理仍运行", async () => {
      const pending = deferred<unknown>();
      fetchState.localComputer = pending.promise;
      const main = await boot();
      const running = main.startAgent(credentials);
      await emitOnline();
      await running;
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(1));
      expect(kill).not.toHaveBeenCalled();
      pending.resolve(conflict());
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      expect(kill).not.toHaveBeenCalled();
      expect(children).toHaveLength(1);
    });

    it("确认拿到新凭据后才停旧代理，停好才启动替换代理", async () => {
      const answer = deferred<{ response: number }>();
      const token = deferred<unknown>();
      fetchState.localResponses.push(conflict(), token.promise);
      showMessageBox.mockReturnValue(answer.promise);
      const main = await boot();
      const running = main.startAgent(credentials);
      await emitOnline();
      await running;
      await login();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      expect(kill).not.toHaveBeenCalled();
      answer.resolve({ response: 0 });
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      expect(kill).not.toHaveBeenCalled();
      token.resolve(success());
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-FAKE_PID_BASE, "SIGINT"));
      expect(fsState.credentials).not.toBeNull();
      expect(children).toHaveLength(1);
      children[0]?.emit("exit", 0, null);
      await emitOnline(1);
    });

    it("displaced 只提示一次、凭据作废，知道了后不自动配对或重启", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      children[0]?.stdout.write('诊断日志\n{"type":"dis');
      children[0]?.stdout.write('placed"}\n{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          message: "这个账号已在另一台 Mac 上连接，本机已停止",
          buttons: ["在这台 Mac 上重新连接", "知道了"],
        }),
      );
      expect(fsState.credentials).toBeNull();
      expect(fetchState.localRequests).toEqual([]);
      expect(children).toHaveLength(1);
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
      fetchState.localResponses.push(conflict());
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(1));
      expect(fetchState.localRequests[0]?.body, "旧 token 不再被复用").toBeUndefined();
    });

    it("尚未 online 就 displaced，只显示顶号提示，重新连接直接确认配对", async () => {
      saveLocalCredentials();
      fetchState.meOk = true;
      showMessageBox.mockResolvedValue({ response: 0 });
      fetchState.localResponses.push(success());
      await boot();
      await vi.waitFor(() => expect(children).toHaveLength(1));
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await emitOnline(1);
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(fetchState.localRequests).toHaveLength(1);
      expect(JSON.parse(String(fetchState.localRequests[0]?.body))).toEqual({ confirmDisplace: true });
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("删除凭据失败时写失效标记、照常提示，重启不复用旧 token", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      const fs = await import("node:fs/promises");
      vi.mocked(fs.unlink).mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      expect(showMessageBox.mock.calls[0]?.[1]).toMatchObject({ message: "这个账号已在另一台 Mac 上连接，本机已停止" });
      expect(fsState.credentials).toBe(JSON.stringify({ invalidated: true }) + "\n");
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
      fetchState.meOk = false;
      await boot();
      expect(children, "重启不得拿旧 token 拉起代理").toHaveLength(0);
    });

    it("含旧 token 的失效标记优先于凭据，启动不解密或启动代理", async () => {
      saveLocalCredentials();
      fsState.credentials = JSON.stringify({ ...JSON.parse(fsState.credentials ?? "{}"), invalidated: true });
      await boot();
      expect(children).toHaveLength(0);
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("删除和覆盖都失败仍提示，登录等待删除结束且不能复用失效凭据", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      const deletion = deferred<void>();
      const fs = await import("node:fs/promises");
      vi.mocked(fs.unlink).mockImplementationOnce(async () => {
        await deletion.promise;
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      });
      fsState.writeError = new Error("EROFS");
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      fetchState.localResponses.push(conflict());
      await login();
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toHaveLength(0);
      expect(children).toHaveLength(1);
      deletion.resolve();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(1));
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      expect(
        showMessageBox.mock.calls.some((call) => call[1]?.message === "这个账号已在另一台 Mac 上连接，本机已停止"),
      ).toBe(true);
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("旧顶号提示未答时重新登录已上线，再点重新连接不自顶号", async () => {
      saveLocalCredentials();
      const answer = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(answer.promise).mockResolvedValueOnce({ response: 0 });
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      fetchState.localResponses.push(conflict(), success());
      await login();
      await emitOnline(1);
      answer.resolve({ response: 0 });
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toHaveLength(2);
      expect(children).toHaveLength(2);
      expect(
        showMessageBox.mock.calls.filter((call) => call[1]?.message === "这个账号已在另一台 Mac 上连接，本机已停止"),
      ).toHaveLength(1);
      children[1]?.emit("exit", 0, null);
    });

    it("会话过期时点重新连接，不发配对请求并提示先登录", async () => {
      saveLocalCredentials();
      const answer = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(answer.promise);
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        answer.resolve({ response: 0 });
        await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
        expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({ message: "请先登录白泽，再在这台 Mac 上连接" });
        expect(fetchState.localRequests).toEqual([]);
        expect(children).toHaveLength(1);
        expect(log).toHaveBeenCalledWith("agent-reconnect-login-required\n");
        expect(log.mock.calls.map(([line]) => String(line)).join("")).not.toContain(credentials.token);
        expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it("菜单「在这台 Mac 上连接…」遇到会话过期，提示一次先登录且不发配对请求", async () => {
      await boot();
      await reconnectFromMenu();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setImmediate(resolve));
      expect(showMessageBox.mock.calls[0]?.[1]).toMatchObject({ message: "请先登录白泽，再在这台 Mac 上连接" });
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(fetchState.localRequests).toEqual([]);
      expect(children).toHaveLength(0);
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("会话检查在途时应用开始退出，菜单连接不再弹登录提示", async () => {
      const gate = deferred<void>();
      await boot();
      fetchState.meGate = gate.promise;
      await reconnectFromMenu();
      await vi.waitFor(() =>
        expect(fetchState.urls.filter((url) => url.endsWith("/api/me")).length).toBeGreaterThan(0),
      );
      const beforeQuit = appOn.mock.calls.find(([name]) => name === "before-quit")?.[1] as (event: unknown) => void;
      beforeQuit(fakeEvent());
      gate.resolve();
      for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(fetchState.localRequests).toEqual([]);
    });

    it("登录提示框没关时，随后的登录照常配对，不排在提示框后面", async () => {
      const notice = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(notice.promise);
      fetchState.localResponses.push(success());
      await boot();
      await reconnectFromMenu();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(1));
      await emitOnline();
      expect(children).toHaveLength(1);
      notice.resolve({ response: 0 });
      children[0]?.emit("exit", 0, null);
    });

    it("登录钩子遇到会话过期，保持不配对、不提示", async () => {
      await boot();
      const call = authCompleted.mock.calls[0];
      if (call === undefined) throw new Error("没有安装登录钩子");
      (call[1] as (details: { statusCode: number }) => void)({ statusCode: 200 });
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toEqual([]);
      expect(showMessageBox).not.toHaveBeenCalled();
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("第一次配对回 500，期间两次登录排队后重发 POST 并上线，只显示一次错误", async () => {
      const first = deferred<unknown>();
      fetchState.localResponses.push(first.promise, success());
      await boot();
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(1));
      await login();
      await login();
      first.resolve({ ok: false, status: 500 });
      await emitOnline();
      await vi.waitFor(() => expect(fetchState.urls.filter((url) => url.endsWith("/api/me"))).toHaveLength(4));
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toHaveLength(2);
      expect(fsState.credentials).not.toBeNull();
      expect(children).toHaveLength(1);
      const { dialog } = await import("electron");
      expect(dialog.showErrorBox).toHaveBeenCalledTimes(1);
      expect(dialog.showErrorBox).toHaveBeenCalledWith("电脑代理启动失败", "申请电脑 token 失败（500）");
      children[0]?.emit("exit", 0, null);
    });

    it.each(["token", "computerId"])("盘上 %s 与在线代理不同，旧提示重新连接必须配对", async (field) => {
      saveLocalCredentials();
      const answer = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(answer.promise);
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      fetchState.localResponses.push(success());
      await login();
      await emitOnline(1);
      const disk = JSON.parse(fsState.credentials ?? "null");
      fsState.credentials = JSON.stringify({
        ...disk,
        ...(field === "token"
          ? { encryptedToken: Buffer.from("token-on-disk").toString("base64") }
          : { computerId: "computer-on-disk" }),
      });
      fetchState.localResponses.push(success());
      answer.resolve({ response: 0 });
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      expect(JSON.parse(String(fetchState.localRequests[1]?.body))).toEqual({ confirmDisplace: true });
      await vi.waitFor(() => expect(children[1]?.stdin.writableEnded).toBe(true));
      children[1]?.emit("exit", 0, null);
      await emitOnline(2);
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      children[2]?.emit("exit", 0, null);
    });

    it("代理 child 已换但凭据登记仍指向旧 child，重新连接必须配对", async () => {
      saveLocalCredentials();
      const answer = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(answer.promise);
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      fetchState.localResponses.push(success());
      await login();
      await emitOnline(1);
      const agent = await import("../src/agent-state.js");
      const current = vi.spyOn(agent, "isCurrentAgent");
      children[1]?.stdout.write('{"type":"online"}\n');
      const state = current.mock.calls.at(-1)?.[0];
      current.mockRestore();
      if (state?.status !== "online") throw new Error("没有拿到在线代理状态");
      const replacement = new FakeChild(FAKE_PID_BASE + children.length);
      // 正常启动同步登记新 child；先注入旧登记，再触发重新连接，查询函数保持真实实现。
      Object.assign(state, { child: replacement });
      fetchState.localResponses.push(success());
      answer.resolve({ response: 0 });
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      expect(JSON.parse(String(fetchState.localRequests[1]?.body))).toEqual({ confirmDisplace: true });
      await vi.waitFor(() => expect(replacement.stdin.writableEnded).toBe(true));
      replacement.emit("exit", 0, null);
      children[1]?.emit("exit", 0, null);
      await emitOnline(3);
      expect(kill).toHaveBeenCalledWith(-replacement.pid, "SIGINT");
      children[3]?.emit("exit", 0, null);
    });

    it("配对在途时重新连接保留确认意图，取消后再按确认配对", async () => {
      saveLocalCredentials();
      const displaced = deferred<{ response: number }>();
      const cancel = deferred<{ response: number }>();
      showMessageBox.mockReturnValueOnce(displaced.promise).mockReturnValueOnce(cancel.promise);
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      fetchState.localResponses.push(conflict(), success());
      await login();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      displaced.resolve({ response: 0 });
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toHaveLength(1);
      cancel.resolve({ response: 1 });
      await emitOnline(1);
      expect(fetchState.localRequests).toHaveLength(2);
      expect(JSON.parse(String(fetchState.localRequests[1]?.body))).toEqual({ confirmDisplace: true });
      children[1]?.emit("exit", 0, null);
    });

    it("确认换 token 后存盘失败，随后 displaced 提示凭据保存失败", async () => {
      const main = await boot();
      const started = main.startAgent(credentials);
      await emitOnline();
      await started;
      fetchState.localResponses.push(conflict(), success());
      showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 });
      fsState.writeError = new Error("ENOSPC");
      await login();
      const { dialog } = await import("electron");
      await vi.waitFor(() => expect(dialog.showErrorBox).toHaveBeenCalledTimes(1));
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({ message: "凭据保存失败，请重新登录" });
      expect(showMessageBox.mock.calls[1]?.[1]?.message).not.toContain("另一台 Mac");
    });

    it.each(["saved", "save-failed"])("确认请求返回之前旧代理 displaced，等待 %s 结果再处理", async (result) => {
      const main = await boot();
      const started = main.startAgent(credentials);
      await emitOnline();
      await started;
      const token = deferred<unknown>();
      fetchState.localResponses.push(conflict(), token.promise);
      showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 });
      if (result === "save-failed") fsState.writeError = new Error("ENOSPC");
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await new Promise((resolve) => setImmediate(resolve));
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      token.resolve(success());
      if (result === "saved") {
        await emitOnline(1);
        expect(showMessageBox).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fsState.credentials ?? "null")).toMatchObject({ ownerId: "user-1" });
        children[1]?.emit("exit", 0, null);
      } else {
        await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
        expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({ message: "凭据保存失败，请重新登录" });
        expect(children).toHaveLength(1);
      }
    });

    it("本机换 token 完成后新 child 被另一台 Mac 顶号，删除凭据并显示另一台 Mac", async () => {
      const main = await boot();
      const started = main.startAgent(credentials);
      await emitOnline();
      await started;
      const token = deferred<unknown>();
      fetchState.localResponses.push(conflict(), token.promise);
      showMessageBox.mockResolvedValueOnce({ response: 0 });
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      token.resolve(success());
      await emitOnline(1);
      expect(fsState.credentials).not.toBeNull();
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      children[1]?.stdout.write('{"type":"displaced"}\n');
      children[1]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      expect(fsState.credentials).toBeNull();
      expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({ message: "这个账号已在另一台 Mac 上连接，本机已停止" });
      expect(fetchState.localRequests).toHaveLength(2);
      expect(children).toHaveLength(2);
    });

    it("displaced 先到、确认响应随后 500，删除凭据并提示本机重新连接出错，错误框保留", async () => {
      const main = await boot();
      const started = main.startAgent(credentials);
      await emitOnline();
      await started;
      const token = deferred<unknown>();
      fetchState.localResponses.push(conflict(), token.promise);
      showMessageBox.mockResolvedValueOnce({ response: 0 });
      const answer = deferred<{ response: number }>();
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      saveLocalCredentials();
      showMessageBox.mockReturnValueOnce(answer.promise);
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      await new Promise((resolve) => setImmediate(resolve));
      expect(showMessageBox).toHaveBeenCalledTimes(1);
      expect(fsState.credentials).not.toBeNull();
      token.resolve({ ok: false, status: 500 });
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      expect(fsState.credentials).toBeNull();
      expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({
        message: "这台 Mac 重新连接时出错，本机已停止，请再点一次「在这台 Mac 上重新连接」",
      });
      const { dialog } = await import("electron");
      await vi.waitFor(() => expect(dialog.showErrorBox).toHaveBeenCalledTimes(1));
      expect(dialog.showErrorBox).toHaveBeenCalledWith("电脑代理启动失败", "申请电脑 token 失败（500）");
      answer.resolve({ response: 1 });
    });

    it("本机换 token 保存失败且删除覆盖都失败，当前进程重新登录不能复用旧凭据", async () => {
      const main = await boot();
      const started = main.startAgent(credentials);
      await emitOnline();
      await started;
      const token = deferred<unknown>();
      fetchState.localResponses.push(conflict(), token.promise);
      showMessageBox.mockResolvedValueOnce({ response: 0 });
      await login();
      await vi.waitFor(() => expect(fetchState.localRequests).toHaveLength(2));
      saveLocalCredentials();
      const stale = fsState.credentials;
      const fs = await import("node:fs/promises");
      vi.mocked(fs.unlink).mockRejectedValueOnce(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      fsState.writeError = new Error("EROFS");
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      token.resolve(success());
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(2));
      const { dialog } = await import("electron");
      await vi.waitFor(() => expect(dialog.showErrorBox).toHaveBeenCalledTimes(1));
      expect(showMessageBox.mock.calls[1]?.[1]).toMatchObject({ message: "凭据保存失败，请重新登录" });
      expect(fsState.credentials).toBe(stale);
      expect(fsWrites.filter((path) => path.endsWith("computer-credentials.json"))).toHaveLength(2);
      fsState.writeError = null;
      fetchState.localResponses.push({
        ok: true,
        status: 200,
        json: async () => ({ ...credentials, token: "token-2" }),
      });
      await login();
      await emitOnline(1);
      expect(fetchState.localRequests).toHaveLength(3);
      expect(fetchState.localRequests[2]?.body).toBeUndefined();
      expect(JSON.parse(fsState.credentials ?? "null")).toMatchObject({
        encryptedToken: Buffer.from("token-2").toString("base64"),
      });
      expect(children[1]?.stdin.read()?.toString()).toContain('"token":"token-2"');
      children[1]?.emit("exit", 0, null);
    });

    it("displaced 后重新配对成功，代理退出再登录复用新 token", async () => {
      saveLocalCredentials();
      fetchState.localResponses.push({
        ok: true,
        status: 200,
        json: async () => ({ ...credentials, token: "token-2" }),
      });
      showMessageBox.mockResolvedValue({ response: 0 });
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[0]?.emit("exit", 0, null);
      fetchState.meOk = true;
      await emitOnline(1);
      children[1]?.emit("exit", 0, null);
      await login();
      await emitOnline(2);
      expect(fetchState.localRequests).toHaveLength(1);
      expect(children[2]?.stdin.read()?.toString()).toContain('"token":"token-2"');
      children[2]?.emit("exit", 0, null);
    });

    it("displaced 后子进程不自行退出，桌面发送 SIGINT 并超时强停", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"displaced"}\n');
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-FAKE_PID_BASE, "SIGINT"));
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1), { timeout: 4_000 });
      expect(kill).toHaveBeenCalledWith(-FAKE_PID_BASE, "SIGKILL");
      expect(children[0]?.stdin.writableEnded).toBe(true);
      expect(reapedProfiles).toEqual([agentChromeProfile]);
      children[0]?.emit("exit", 0, null);
    });

    it("upgrade_required 提示更新、保留凭据，不自动配对或重启", async () => {
      saveLocalCredentials();
      await boot();
      await emitOnline();
      children[0]?.stdout.write('{"type":"upgrade_required"}\n');
      children[0]?.emit("exit", 0, null);
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      expect(showMessageBox).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ message: "这台 Mac 上的白泽版本太旧，控制面不再接受它连接，请更新白泽" }),
      );
      expect(fsState.credentials).not.toBeNull();
      expect(fetchState.localRequests).toEqual([]);
      expect(children).toHaveLength(1);
      expect((await import("electron")).dialog.showErrorBox).not.toHaveBeenCalled();
    });

    it("旧代理的迟到 displaced 和未知状态不影响当前代理或凭据", async () => {
      saveLocalCredentials();
      const main = await boot();
      await emitOnline();
      const stopping = main.stopAgent();
      const replacement = main.startAgent(credentials);
      await emitOnline(1);
      await replacement;
      children[0]?.stdout.write('{"type":"displaced"}\n');
      children[1]?.stdout.write('{"type":"unknown"}\n');
      children[0]?.emit("exit", 0, null);
      await stopping;
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(fsState.credentials).not.toBeNull();
    });

    it("退出时确认框返回继续，不再重发配对或启动代理", async () => {
      const answer = deferred<{ response: number }>();
      showMessageBox.mockReturnValue(answer.promise);
      fetchState.localResponses.push(conflict(), success());
      const main = await boot();
      await login();
      await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
      const quit = appOn.mock.calls.find(([name]) => name === "before-quit")?.[1] as (
        event: ReturnType<typeof fakeEvent>,
      ) => void;
      quit(fakeEvent());
      answer.resolve({ response: 0 });
      await vi.waitFor(() => expect(appExit).toHaveBeenCalled());
      await expect(main.startAgent(credentials)).rejects.toBeInstanceOf(main.AgentReplacedError);
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchState.localRequests).toHaveLength(1);
      expect(children).toHaveLength(0);
    });
  });

  describe("角标与通知", () => {
    let signalListeners: ReadonlyMap<"SIGINT" | "SIGTERM", readonly NodeJS.SignalsListener[]>;
    beforeEach(() => {
      signalListeners = new Map((["SIGINT", "SIGTERM"] as const).map((signal) => [signal, process.listeners(signal)]));
      fsState.credentials = JSON.stringify({
        ownerId: "user-1",
        computerId: credentials.computerId,
        encryptedToken: Buffer.from(credentials.token).toString("base64"),
      });
    });
    afterEach(() => {
      electronState.ready = false;
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of process.listeners(signal)) {
          if (!signalListeners.get(signal)?.includes(listener)) process.removeListener(signal, listener);
        }
      }
    });
    const boot = async (): Promise<void> => {
      electronState.ready = true;
      await loadMain();
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
    };
    const push = (message: unknown): void => {
      sockets.at(-1)?.emit("message", JSON.stringify(message));
    };
    const approvalUpdated = {
      type: "approval_updated",
      approval: {
        id: "approval-1",
        runId: "run-1",
        botId: "bot-0",
        groupId: "group-0",
        action: "shell",
        target: null,
        view: { kind: "bash", command: "pwd" },
        status: "approved",
        decidedAt: "2026-10-14T00:00:00.000Z",
        deadlineAt: null,
        grantId: null,
      },
    };
    const clickNotice = async (groupId: string | null): Promise<void> => {
      notifications.supported = true;
      push(confirmNotice(groupId));
      expect(notifications.shown.map((notice) => notice.title)).toEqual(["白泽要你确认"]);
      for (const click of notifications.shown[0]?.clicks ?? []) click();
      await new Promise((resolve) => setImmediate(resolve));
    };
    const mainWindowAt = (index: number) => windows[index]!;
    const trayTitle = () => trays[0]?.setTitle.mock.calls.at(-1)?.[0];

    it("Dock 角标和托盘数字一起跟着等你确认的数走，清零时角标清空", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      try {
        fetchState.pendingByBot = [2, 1];
        await boot();
        await vi.waitFor(() => expect(dockBadges).toEqual(["3"]));
        expect(trayTitle()).toBe("3");

        fetchState.pendingByBot = [0, 0];
        push(approvalUpdated);
        await vi.waitFor(() => expect(dockBadges).toEqual(["3", ""]));
        expect(trayTitle()).toBe("");
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("不是 macOS 时不碰 Dock 角标，托盘照常显示数字", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      try {
        fetchState.pendingByBot = [2];
        await boot();
        await vi.waitFor(() => expect(trayTitle()).toBe("2"));
        expect(dockBadges).toEqual([]);
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("点通知把主窗口叫到前台并打开通知所在的群", async () => {
      await boot();
      const window = mainWindowAt(0);
      await clickNotice("group-7");

      expect(window.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:1/g/group-7");
      expect(window.show).toHaveBeenCalled();
      expect(window.focus).toHaveBeenCalled();
      expect(windows[1]?.show, "通知不再只弹菜单栏").not.toHaveBeenCalled();
    });

    it("主窗口已经停在通知所在的群，点通知只叫到前台，不重载丢草稿", async () => {
      await boot();
      const window = mainWindowAt(0);
      const loadURL = window["loadURL"] as Mock<(url: string) => Promise<void>>;
      await loadURL("http://127.0.0.1:1/g/group-7/");
      loadURL.mockClear();
      await clickNotice("group-7");

      expect(loadURL, "同一个群不整页重载").not.toHaveBeenCalled();
      expect(window.show).toHaveBeenCalled();
      expect(window.focus).toHaveBeenCalled();
    });

    it("主窗口最小化时点通知先还原", async () => {
      await boot();
      const window = mainWindowAt(0);
      vi.mocked(window["isMinimized"] as MockInstance).mockReturnValue(true);
      await clickNotice("group-7");

      expect(window["restore"]).toHaveBeenCalled();
      expect(window.focus).toHaveBeenCalled();
    });

    it("主窗口已经关了，点通知新建主窗口直接打开那个群", async () => {
      await boot();
      const closed = mainWindowAt(0);
      const onClosed = closed.on.mock.calls.find((args) => args[0] === "closed")?.[1] as () => void;
      closed.destroyed = true;
      onClosed();
      await clickNotice("group-7");

      expect(windows).toHaveLength(3);
      expect(mainWindowAt(2).loadURL).toHaveBeenCalledWith("http://127.0.0.1:1/g/group-7");
    });

    it("不属于哪个群的通知只把主窗口叫到前台，不换页", async () => {
      await boot();
      const window = mainWindowAt(0);
      await clickNotice(null);

      expect(window.loadURL).toHaveBeenCalledTimes(1);
      expect(window.show).toHaveBeenCalled();
      expect(window.focus).toHaveBeenCalled();
    });
  });

  describe("开机启动的桥", () => {
    const fromPage = { senderFrame: { url: "http://127.0.0.1:1/settings" } };
    const boot = async (packaged: boolean): Promise<void> => {
      electronState.packaged = packaged;
      electronState.ready = true;
      Object.defineProperty(process, "resourcesPath", {
        value: "/tmp/baize-desktop-test/resources",
        configurable: true,
      });
      await loadMain();
      await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
    };
    const invoke = (channel: string, event: unknown, ...args: unknown[]) => {
      const handler = ipcHandlers.get(channel);
      if (handler === undefined) throw new Error(`没有注册 ${channel}`);
      return handler(event, ...args);
    };
    const sentToMainWindow = () => (windows[0]!.webContents as { send: MockInstance }).send.mock.calls;

    afterEach(() => {
      Reflect.deleteProperty(process, "resourcesPath");
      electronState.packaged = false;
      electronState.ready = false;
      electronState.openAtLogin = false;
    });

    it("设置页打开开机启动，写进系统、菜单勾上，主窗口收到新值", async () => {
      await boot(true);
      expect(invoke("baize:open-at-login:get", fromPage)).toBe("off");

      expect(invoke("baize:open-at-login:set", fromPage, "on")).toBe("on");
      const { app } = await import("electron");
      expect(app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true });
      expect((await openAtLoginMenuItem())?.checked).toBe(true);
      expect(sentToMainWindow()).toEqual([["baize:open-at-login:changed", "on"]]);
    });

    it("菜单里取消勾选，主窗口收到关掉的值", async () => {
      electronState.openAtLogin = true;
      await boot(true);
      const item = await openAtLoginMenuItem();
      expect(item?.checked).toBe(true);

      item?.click?.({ checked: false } as never, undefined, {} as never);
      expect(invoke("baize:open-at-login:get", fromPage)).toBe("off");
      expect((await openAtLoginMenuItem())?.checked).toBe(false);
      expect(sentToMainWindow()).toEqual([["baize:open-at-login:changed", "off"]]);
    });

    it("没打包的开发版报不支持，设置页写不进系统", async () => {
      await boot(false);
      expect(invoke("baize:open-at-login:get", fromPage)).toBe("unsupported");
      expect(invoke("baize:open-at-login:set", fromPage, "on")).toBe("unsupported");
      const { app } = await import("electron");
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });

    it("别的源上的页面和不是开关的值都被拒绝", async () => {
      await boot(true);
      const foreign = { senderFrame: { url: "https://example.com/" } };
      expect(() => invoke("baize:open-at-login:get", foreign)).toThrow("只接受白泽页面的请求");
      expect(() => invoke("baize:open-at-login:set", foreign, "on")).toThrow("只接受白泽页面的请求");
      expect(() => invoke("baize:open-at-login:set", fromPage, true)).toThrow("开机启动只能开或关");
      const { app } = await import("electron");
      expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    });
  });

  describe("启动时检查更新", () => {
    const startMain = async (packaged: boolean): Promise<void> => {
      electronState.packaged = packaged;
      electronState.ready = true;
      Object.defineProperty(process, "resourcesPath", {
        value: "/tmp/baize-desktop-test/resources",
        configurable: true,
      });
      await loadMain();
      await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("activate", expect.any(Function)));
    };

    afterEach(() => {
      Reflect.deleteProperty(process, "resourcesPath");
      electronState.packaged = false;
      electronState.ready = false;
    });

    it("打包态设置 feed 并检查一次", async () => {
      await startMain(true);

      expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({
        url: `http://localhost:3001/desktop/darwin-${process.arch}/releases.json`,
        serverType: "json",
      });
      expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    });

    it("非打包态不设置 feed 也不检查", async () => {
      await startMain(false);

      expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    });
  });

  describe("更新重启", () => {
    type Handler = (...args: unknown[]) => unknown;
    const handlerOf = (spy: MockInstance, name: string): Handler => {
      const call = spy.mock.calls.find((args) => args[0] === name);
      if (call === undefined) throw new Error(`没有注册 ${name}`);
      return call[1] as Handler;
    };
    const menubarClose = (): Handler => handlerOf(windows[1]!.on, "close");
    const downloaded = (): void => {
      handlerOf(autoUpdater.on, "update-downloaded")({}, "", "0.2.0");
    };

    beforeEach(() => {
      electronState.packaged = true;
      electronState.ready = true;
      Object.defineProperty(process, "resourcesPath", {
        value: "/tmp/baize-desktop-test/resources",
        configurable: true,
      });
      showMessageBox.mockResolvedValue({ response: 0 });
      autoUpdater.quitAndInstall.mockReset();
    });

    afterEach(() => {
      Reflect.deleteProperty(process, "resourcesPath");
      electronState.packaged = false;
      electronState.ready = false;
    });

    const boot = async (): Promise<void> => {
      await loadMain();
      await vi.waitFor(() => expect(autoUpdater.checkForUpdates).toHaveBeenCalled());
      await vi.waitFor(() => expect(windows).toHaveLength(2));
    };

    it("点「现在重启」后关窗口不被菜单栏窗口拦住，随后的 before-quit 也放行，不走 app.exit", async () => {
      await boot();
      const closeEvent = fakeEvent();
      const quitEvent = fakeEvent();
      autoUpdater.quitAndInstall.mockImplementation(() => {
        menubarClose()(closeEvent);
        handlerOf(appOn, "before-quit")(quitEvent);
      });

      downloaded();
      await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));

      expect(closeEvent.preventDefault, "安装前窗口 close 放行").not.toHaveBeenCalled();
      expect(quitEvent.preventDefault, "before-quit 不拦，交给 Squirrel 退出").not.toHaveBeenCalled();
      expect(appExit).not.toHaveBeenCalled();
    });

    it("平时关菜单栏窗口只是隐藏，普通退出仍先停代理再 app.exit(0)", async () => {
      await boot();
      const closeEvent = fakeEvent();
      menubarClose()(closeEvent);
      expect(closeEvent.preventDefault).toHaveBeenCalledTimes(1);

      const quitEvent = fakeEvent();
      handlerOf(appOn, "before-quit")(quitEvent);
      expect(quitEvent.preventDefault).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(appExit).toHaveBeenCalledWith(0));
    });

    it("停代理之后在途配对返回，不再启动代理", async () => {
      const pairing = deferred<unknown>();
      fetchState.meOk = true;
      fetchState.localComputer = pairing.promise;
      await boot();
      await vi.waitFor(() => expect(fetchState.urls.some((url) => url.endsWith("/api/computers/local"))).toBe(true));

      downloaded();
      await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
      pairing.resolve({ ok: true, json: async () => ({ computerId: "computer-1", token: "token-1" }) });
      await vi.waitFor(() => expect(fsWrites.some((path) => path.endsWith("computer-credentials.json"))).toBe(true));
      await new Promise((resolve) => setImmediate(resolve));

      expect(children, "配对返回后不得再起代理").toHaveLength(0);
    });

    it("quitAndInstall 异步报错：提示失败、窗口守卫恢复、代理重新起来", async () => {
      await boot();
      downloaded();
      await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
      expect(children).toHaveLength(0);
      fsState.credentials = JSON.stringify({
        computerId: "computer-1",
        encryptedToken: Buffer.from("token-1").toString("base64"),
      });

      handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));

      await vi.waitFor(() =>
        expect(showMessageBox).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ type: "error", message: "重启安装失败：Failed to launch ShipIt" }),
        ),
      );
      await vi.waitFor(() => expect(children, "失败后恢复代理").toHaveLength(1));
      const closeEvent = fakeEvent();
      menubarClose()(closeEvent);
      expect(closeEvent.preventDefault, "失败后恢复隐藏式关窗").toHaveBeenCalledTimes(1);
    });

    describe("安装期间的窗口、退出与代次", () => {
      const savedCredentials = (): void => {
        fsState.credentials = JSON.stringify({
          computerId: "computer-1",
          encryptedToken: Buffer.from("token-1").toString("base64"),
        });
      };
      const bootWithOnlineAgent = async (): Promise<void> => {
        savedCredentials();
        await boot();
        await vi.waitFor(() => expect(children).toHaveLength(1));
        children[0]?.stdout.write('{"type":"online"}\n');
        await vi.waitFor(() => expect(kill).not.toHaveBeenCalled());
      };
      const squirrelClosesWindows = (): void => {
        for (const window of windows) {
          const close = window.on.mock.calls.find((args) => args[0] === "close");
          if (close !== undefined) (close[1] as Handler)(fakeEvent());
          window.destroyed = true;
          for (const args of window.on.mock.calls) if (args[0] === "closed") (args[1] as Handler)();
        }
        handlerOf(appOn, "window-all-closed")();
      };
      const trayClick = (): void => void handlerOf(trays[0]!.on, "click")();

      it("准备安装与正在安装时登录钩子都不配对、不拉起代理", async () => {
        await bootWithOnlineAgent();
        downloaded();
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-FAKE_PID_BASE, "SIGINT"));
        const hook = authCompleted.mock.calls[0]?.[1] as (details: { statusCode: number }) => void;
        hook({ statusCode: 200 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fetchState.localRequests).toEqual([]);
        expect(children).toHaveLength(1);

        children[0]?.emit("exit", 0, null);
        await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
        hook({ statusCode: 201 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fetchState.localRequests).toEqual([]);
        expect(children).toHaveLength(1);
      });

      it("顶号提示未答时开始安装，随后点重新连接也不配对", async () => {
        const answer = deferred<{ response: number }>();
        showMessageBox.mockReturnValueOnce(answer.promise).mockResolvedValue({ response: 0 });
        await bootWithOnlineAgent();
        children[0]?.stdout.write('{"type":"displaced"}\n');
        children[0]?.emit("exit", 0, null);
        await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));
        downloaded();
        await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
        answer.resolve({ response: 0 });
        await new Promise((resolve) => setImmediate(resolve));
        expect(fetchState.localRequests).toEqual([]);
        expect(children).toHaveLength(1);
      });

      it("安装失败后窗口被补回：点托盘不抛错，能显示新的菜单栏窗口", async () => {
        await boot();
        autoUpdater.quitAndInstall.mockImplementation(squirrelClosesWindows);
        downloaded();
        await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
        expect(() => trayClick(), "窗口被 Squirrel 关掉后，托盘点击不碰已销毁对象").not.toThrow();

        handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
        await vi.waitFor(() => expect(windows, "恢复路径重建主窗口和菜单栏窗口").toHaveLength(4));
        expect(() => trayClick()).not.toThrow();
        expect(windows[3]!.show, "托盘点击显示的是新的菜单栏窗口").toHaveBeenCalledTimes(1);
      });

      it("安装失败恢复后 Dock 激活不再重建，也不碰已销毁的窗口", async () => {
        await boot();
        autoUpdater.quitAndInstall.mockImplementation(squirrelClosesWindows);
        downloaded();
        await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
        handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
        await vi.waitFor(() => expect(windows).toHaveLength(4));

        expect(() => handlerOf(appOn, "activate")()).not.toThrow();
        await new Promise((resolve) => setImmediate(resolve));
        expect(windows, "窗口都在，不再重建").toHaveLength(4);
        expect(windows[2]!.show).toHaveBeenCalledTimes(1);
      });

      it("安装关窗触发的 window-all-closed 不退出应用，error 之后窗口补回、应用仍活着", async () => {
        await boot();
        autoUpdater.quitAndInstall.mockImplementation(squirrelClosesWindows);
        downloaded();
        await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
        expect(appQuit, "交给 Squirrel 结束进程，窗口全关不触发默认退出").not.toHaveBeenCalled();

        handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
        await vi.waitFor(() => expect(windows).toHaveLength(4));
        expect(appQuit).not.toHaveBeenCalled();
        expect(appExit).not.toHaveBeenCalled();
      });

      it("非安装期窗口全关仍保持 Electron 默认的 app.quit()", async () => {
        await boot();

        handlerOf(appOn, "window-all-closed")();

        expect(appQuit).toHaveBeenCalledTimes(1);
      });

      it("ready 时确认框未答、外部退出、确认返回 true：不安装，相位仍是 quitting", async () => {
        const answer = deferred<{ response: number }>();
        showMessageBox.mockReturnValue(answer.promise);
        await bootWithOnlineAgent();
        downloaded();
        await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalledTimes(1));

        handlerOf(appOn, "before-quit")(fakeEvent());
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT"));
        children[0]?.emit("exit", 0, null);
        await vi.waitFor(() => expect(appExit).toHaveBeenCalledWith(0));
        answer.resolve({ response: 0 });
        for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));

        expect(autoUpdater.quitAndInstall, "退出之后确认返回 true 也不安装").not.toHaveBeenCalled();
        expect(
          kill.mock.calls.filter(([, signal]) => signal === "SIGINT"),
          "没有第二轮停代理",
        ).toHaveLength(1);
        const closeEvent = fakeEvent();
        menubarClose()(closeEvent);
        expect(closeEvent.preventDefault, "相位仍是 quitting，关窗放行").not.toHaveBeenCalled();
      });

      it("两次停止、强杀、Chrome 回收挂起时 App 不退出，回收完成后才 exit", async () => {
        const reaping = deferred<void>();
        reapGate.current = reaping.promise;
        await bootWithOnlineAgent();
        downloaded();
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT"));

        handlerOf(appOn, "before-quit")(fakeEvent());
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGKILL"), { timeout: 4_000 });
        children[0]?.emit("exit", null, "SIGKILL");
        await vi.waitFor(() => expect(reapedProfiles).toEqual([agentChromeProfile]));
        for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));

        expect(appExit, "回收还没完成，第二次停止不能先放行退出").not.toHaveBeenCalled();
        reaping.resolve();
        await vi.waitFor(() => expect(appExit).toHaveBeenCalledWith(0));
        expect(
          kill.mock.calls.filter(([, signal]) => signal === "SIGINT"),
          "两次停止只发一次 SIGINT",
        ).toHaveLength(1);
        expect(reapedProfiles, "只回收一次").toHaveLength(1);
        expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
      }, 10_000);

      it("旧 blur 排队、安装关窗、恢复 running 后，延迟回调不碰已销毁的窗口", async () => {
        await boot();
        autoUpdater.quitAndInstall.mockImplementation(squirrelClosesWindows);
        const queued: Array<() => void> = [];
        const realSetTimeout = globalThis.setTimeout;
        let capturing = false;
        const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
          callback: () => void,
          delay?: number,
          ...rest: unknown[]
        ) => {
          if (capturing && delay === 0) {
            queued.push(callback);
            return 0;
          }
          return realSetTimeout(callback, delay, ...rest);
        }) as never);
        try {
          capturing = true;
          handlerOf(windows[1]!.on, "blur")();
          capturing = false;
          expect(queued).toHaveLength(1);
          downloaded();
          await vi.waitFor(() => expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1));
          handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
          await vi.waitFor(() => expect(windows).toHaveLength(4));

          expect(() => queued[0]!(), "旧窗口已销毁，回调先确认再用").not.toThrow();
          expect(windows[1]!.hide).not.toHaveBeenCalled();
        } finally {
          timer.mockRestore();
        }
      });

      it("停代理等待期间 before-quit 被拦下，停机完成后退出，不再调用安装", async () => {
        await bootWithOnlineAgent();
        downloaded();
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT"));

        const quitEvent = fakeEvent();
        handlerOf(appOn, "before-quit")(quitEvent);
        expect(quitEvent.preventDefault, "准备期的外部退出不放行").toHaveBeenCalledTimes(1);
        expect(appExit, "代理还没停好，不能退出").not.toHaveBeenCalled();

        children[0]?.emit("exit", 0, null);
        await vi.waitFor(() => expect(appExit).toHaveBeenCalledWith(0));
        await new Promise((resolve) => setImmediate(resolve));
        expect(autoUpdater.quitAndInstall, "退出之后不再安装").not.toHaveBeenCalled();
      });

      it("准备期外部退出之后到的 error 不会把相位拉回 running，也不重起代理", async () => {
        await bootWithOnlineAgent();
        downloaded();
        await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT"));
        handlerOf(appOn, "before-quit")(fakeEvent());

        showMessageBox.mockClear();
        handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
        children[0]?.emit("exit", 0, null);
        await vi.waitFor(() => expect(appExit).toHaveBeenCalledWith(0));
        expect(showMessageBox, "updater 已 stop，退出中不再弹安装失败").not.toHaveBeenCalled();
        expect(children, "退出中不再起代理").toHaveLength(1);
        expect(windows, "退出中不重建窗口").toHaveLength(2);
      });

      it("准备期收到 error 恢复之后，停代理完成的旧续作不再安装", async () => {
        const out = vi.spyOn(process.stdout, "write");
        try {
          await bootWithOnlineAgent();
          downloaded();
          await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(-(FAKE_PID_BASE + 0), "SIGINT"));

          handlerOf(autoUpdater.on, "error")(new Error("Failed to launch ShipIt"));
          await vi.waitFor(() => expect(children, "恢复路径起了替换代理").toHaveLength(2));
          children[0]?.emit("exit", 0, null);
          await vi.waitFor(() =>
            expect(out.mock.calls.some(([chunk]) => String(chunk).includes("update-install-stale"))).toBe(true),
          );

          expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();
          const closeEvent = fakeEvent();
          menubarClose()(closeEvent);
          expect(closeEvent.preventDefault, "相位回到 running，关窗只是隐藏").toHaveBeenCalledTimes(1);
        } finally {
          out.mockRestore();
        }
      });
    });
  });

  describe("全局唤起快捷键", () => {
    let signalListeners: ReadonlyMap<"SIGINT" | "SIGTERM", readonly NodeJS.SignalsListener[]>;
    beforeEach(() => {
      signalListeners = new Map((["SIGINT", "SIGTERM"] as const).map((signal) => [signal, process.listeners(signal)]));
    });
    afterEach(() => {
      electronState.ready = false;
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        for (const listener of process.listeners(signal)) {
          if (!signalListeners.get(signal)?.includes(listener)) process.removeListener(signal, listener);
        }
      }
    });

    const boot = async (): Promise<void> => {
      electronState.ready = true;
      await loadMain();
      await vi.waitFor(() => expect(appOn).toHaveBeenCalledWith("will-quit", expect.any(Function)));
    };

    it("就绪后注册 CommandOrControl+Shift+B，并在托盘提示展示当前平台快捷键", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      try {
        fsState.credentials = JSON.stringify({
          ownerId: "user-1",
          computerId: credentials.computerId,
          encryptedToken: Buffer.from(credentials.token).toString("base64"),
        });
        fetchState.pendingByBot = [2];
        await boot();
        expect(shortcutRegister).toHaveBeenCalledWith("CommandOrControl+Shift+B", expect.any(Function));
        expect(trays[0]?.setToolTip).toHaveBeenCalledWith("白泽（⌘⇧B 唤起）");
        await vi.waitFor(() => expect(trays[0]?.setToolTip).toHaveBeenCalledWith("白泽 · 2 件等你确认（⌘⇧B 唤起）"));
      } finally {
        Object.defineProperty(process, "platform", platform);
        fsState.credentials = null;
      }

      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      try {
        await boot();
        expect(trays[0]?.setToolTip).toHaveBeenCalledWith("白泽（Ctrl+Shift+B 唤起）");
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("按下全局快捷键把最小化主窗口还原并唤起到前台，不重载当前页", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      try {
        await boot();
        const window = windows[0]!;
        const loadURL = window["loadURL"] as Mock<(url: string) => Promise<void>>;
        await loadURL("http://127.0.0.1:1/g/grp_1");
        loadURL.mockClear();
        vi.mocked(window["isMinimized"] as MockInstance).mockReturnValue(true);

        registeredShortcuts.get("CommandOrControl+Shift+B")?.();

        expect(appFocus).toHaveBeenCalledWith({ steal: true });
        expect(window["restore"]).toHaveBeenCalledTimes(1);
        expect(window.show).toHaveBeenCalled();
        expect(window.focus).toHaveBeenCalled();
        expect(loadURL).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("非 macOS 按下全局快捷键不调 app.focus({ steal: true })，主窗口关闭后按下会重新创建", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      try {
        await boot();
        const closed = windows[0]!;
        const onClosed = closed.on.mock.calls.find((args) => args[0] === "closed")?.[1] as () => void;
        closed.destroyed = true;
        onClosed();

        registeredShortcuts.get("CommandOrControl+Shift+B")?.();
        await vi.waitFor(() => expect(windows).toHaveLength(3));
        expect(appFocus).not.toHaveBeenCalled();
        expect(windows[2]?.loadURL).toHaveBeenCalledWith("http://127.0.0.1:1");
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    });

    it("热键已被占用（register 返回 false）时不弹错、不崩溃，托盘保持纯文字", async () => {
      shortcutRegister.mockReturnValueOnce(false);
      const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        await boot();
        const { dialog } = await import("electron");
        expect(dialog.showErrorBox).not.toHaveBeenCalled();
        expect(trays[0]?.setToolTip).toHaveBeenLastCalledWith("白泽");
        expect(out.mock.calls.some(([line]) => String(line).includes("global-shortcut-unavailable"))).toBe(true);
      } finally {
        out.mockRestore();
      }
    });

    it("will-quit 和 before-quit 清理全局快捷键（unregisterAll 只调一次）", async () => {
      await boot();
      const willQuit = appOn.mock.calls.find(([name]) => name === "will-quit")?.[1] as () => void;
      const beforeQuit = appOn.mock.calls.find(([name]) => name === "before-quit")?.[1] as (e: unknown) => void;

      beforeQuit(fakeEvent());
      await vi.waitFor(() => expect(shortcutUnregisterAll).toHaveBeenCalledTimes(1));

      willQuit();
      expect(shortcutUnregisterAll).toHaveBeenCalledTimes(1);
    });
  });
});
