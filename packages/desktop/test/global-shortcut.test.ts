import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SUMMON_ACCELERATOR,
  formatShortcutLabel,
  registerSummonShortcut,
  type GlobalShortcutRegistry,
} from "../src/global-shortcut.js";

describe("桌面全局唤起快捷键", () => {
  it("按平台格式化快捷键标签", () => {
    expect(formatShortcutLabel(DEFAULT_SUMMON_ACCELERATOR, "darwin")).toBe("⌘⇧B");
    expect(formatShortcutLabel(DEFAULT_SUMMON_ACCELERATOR, "linux")).toBe("Ctrl+Shift+B");
    expect(formatShortcutLabel(DEFAULT_SUMMON_ACCELERATOR, "win32")).toBe("Ctrl+Shift+B");
  });

  it("注册默认全局快捷键并在触发时调用回调", () => {
    const callbacks = new Map<string, () => void>();
    const registry: GlobalShortcutRegistry = {
      register: vi.fn((accelerator, callback) => {
        callbacks.set(accelerator, callback);
        return true;
      }),
      unregisterAll: vi.fn(() => {
        callbacks.clear();
      }),
    };
    const onTrigger = vi.fn();
    const log = vi.fn();

    const handle = registerSummonShortcut({ registry, onTrigger, log });
    expect(handle.registered).toBe(true);
    expect(handle.accelerator).toBe(DEFAULT_SUMMON_ACCELERATOR);
    expect(registry.register).toHaveBeenCalledWith(DEFAULT_SUMMON_ACCELERATOR, expect.any(Function));
    expect(log).toHaveBeenCalledWith(`global-shortcut-registered ${DEFAULT_SUMMON_ACCELERATOR}`);

    callbacks.get(DEFAULT_SUMMON_ACCELERATOR)?.();
    expect(onTrigger).toHaveBeenCalledTimes(1);

    handle.dispose();
    handle.dispose();
    expect(registry.unregisterAll).toHaveBeenCalledTimes(1);
  });

  it("快捷键已被别的软件占用（register 返回 false）时只记警告不抛错", () => {
    const registry: GlobalShortcutRegistry = {
      register: vi.fn(() => false),
      unregisterAll: vi.fn(),
    };
    const log = vi.fn();

    const handle = registerSummonShortcut({ registry, onTrigger: vi.fn(), log });
    expect(handle.registered).toBe(false);
    expect(log).toHaveBeenCalledWith(`global-shortcut-unavailable ${DEFAULT_SUMMON_ACCELERATOR}`);

    handle.dispose();
    expect(registry.unregisterAll).toHaveBeenCalledTimes(1);
  });

  it("register 抛出异常时兜底记录日志且不崩掉启动", () => {
    const registry: GlobalShortcutRegistry = {
      register: vi.fn(() => {
        throw new Error("permission denied");
      }),
      unregisterAll: vi.fn(),
    };
    const log = vi.fn();

    const handle = registerSummonShortcut({ registry, onTrigger: vi.fn(), log });
    expect(handle.registered).toBe(false);
    expect(log).toHaveBeenCalledWith(`global-shortcut-failed ${DEFAULT_SUMMON_ACCELERATOR} permission denied`);
  });
});
