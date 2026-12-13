export const DEFAULT_SUMMON_ACCELERATOR = "CommandOrControl+Shift+B";

export type GlobalShortcutRegistry = {
  register(accelerator: string, callback: () => void): boolean;
  unregisterAll(): void;
};

export type SummonShortcutOptions = {
  readonly registry: GlobalShortcutRegistry;
  readonly accelerator?: string;
  readonly onTrigger: () => void;
  readonly log: (line: string) => void;
};

export type SummonShortcutHandle = {
  readonly accelerator: string;
  readonly registered: boolean;
  dispose(): void;
};

export function formatShortcutLabel(accelerator: string, platform: NodeJS.Platform = process.platform): string {
  const parts = accelerator.split("+");
  if (platform === "darwin") {
    return parts
      .map((part) => {
        switch (part) {
          case "CommandOrControl":
          case "CmdOrCtrl":
          case "Command":
          case "Cmd":
          case "Super":
            return "⌘";
          case "Shift":
            return "⇧";
          case "Alt":
          case "Option":
            return "⌥";
          case "Control":
          case "Ctrl":
            return "⌃";
          default:
            return part;
        }
      })
      .join("");
  }
  return parts
    .map((part) => {
      switch (part) {
        case "CommandOrControl":
        case "CmdOrCtrl":
        case "Control":
          return "Ctrl";
        default:
          return part;
      }
    })
    .join("+");
}

export function registerSummonShortcut(options: SummonShortcutOptions): SummonShortcutHandle {
  const accelerator = options.accelerator ?? DEFAULT_SUMMON_ACCELERATOR;
  let registered = false;
  try {
    registered = options.registry.register(accelerator, options.onTrigger);
    if (registered) {
      options.log(`global-shortcut-registered ${accelerator}`);
    } else {
      options.log(`global-shortcut-unavailable ${accelerator}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.log(`global-shortcut-failed ${accelerator} ${message}`);
  }
  let disposed = false;
  return {
    accelerator,
    registered,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        options.registry.unregisterAll();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        options.log(`global-shortcut-unregister-failed ${message}`);
      }
    },
  };
}
