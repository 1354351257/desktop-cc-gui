import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore, sessionKey } from "./store";
import { createMessagingActions } from "./store/messaging";
import { startTaskbarBadge } from "./taskbar-badge";
import { setChatWindowFocused, setVisibleChatSessions } from "./session-attention";

const native = vi.hoisted(() => ({
  label: "main",
  setOverlayIcon: vi.fn(async (_image?: unknown) => {}),
  isFocused: vi.fn(async () => false),
  onFocusChanged: vi.fn(),
  close: vi.fn(async () => {}),
  imageNew: vi.fn(),
  unfocus: vi.fn(),
  web: false,
  windows: true,
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
vi.mock("@tauri-apps/api/image", () => ({ Image: { new: native.imageNew } }));
vi.mock("@/lib/platform", async (original) => ({
  ...await original<typeof import("@/lib/platform")>(),
  get isWeb() { return native.web; },
  get IS_WINDOWS() { return native.windows; },
}));
vi.mock("@/lib/ipc", () => ({ ipc: {
  listPlanReviews: vi.fn(async () => []),
  loadSessionPage: vi.fn(async () => ({ messages: [], subagentHistory: [], nextBefore: null })),
} }));

const tab = { engine: "claude", sessionId: "one", workspacePath: "/repo" };
const key = sessionKey(tab.engine, tab.sessionId, tab.workspacePath);
const other = sessionKey("codex", "two", "/repo");
let stop: (() => void) | undefined;
let focusListener: (event: { payload: boolean }) => void;
let focused = false;
let draw: ReturnType<typeof vi.fn>;

function markComplete(target = key, completed = true) {
  const actions = createMessagingActions({
    get: useChatStore.getState,
    set: useChatStore.setState,
    subscribe: useChatStore.subscribe,
    loadHistoryPage: vi.fn(),
  });
  actions.markUnseenIfBackground(target, completed);
}
async function settled() {
  // Drain Image.new, native writes, image.close, and their serialized queue.
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  native.label = "main";
  native.web = false;
  native.windows = true;
  native.isFocused.mockResolvedValue(false);
  native.setOverlayIcon.mockImplementation(async () => {});
  native.onFocusChanged.mockImplementation(async (listener) => {
    focusListener = listener;
    return native.unfocus;
  });
  native.imageNew.mockImplementation(async () => ({ close: native.close }));
  focused = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), fillText: draw,
    getImageData: () => ({ data: new Uint8ClampedArray(32 * 32 * 4) }),
  } as unknown as CanvasRenderingContext2D);
  setVisibleChatSessions([]);
  setChatWindowFocused(null);
  useChatStore.setState({ unseen: {}, active: tab, openTabs: [tab], bySession: {} });
});
afterEach(async () => {
  stop?.();
  stop = undefined;
  await settled();
  setVisibleChatSessions([]);
  setChatWindowFocused(null);
  vi.restoreAllMocks();
});

describe("taskbar unread completions", () => {
  it("counts successful unread sessions once and excludes errors and cancellations", async () => {
    stop = startTaskbarBadge();
    markComplete();
    markComplete();
    markComplete(other);
    markComplete("claude/failed", false);
    await settled();
    expect(useChatStore.getState().unseen[key]).toBe("completed");
    expect(draw).toHaveBeenLastCalledWith("2", 16, 17);
    expect(native.close).toHaveBeenCalledTimes(native.imageNew.mock.calls.length);
    markComplete(other, false);
    await settled();
    expect(draw).toHaveBeenLastCalledWith("1", 16, 17);
  });

  it("does not mark a focused visible conversation unread", () => {
    focused = true;
    setChatWindowFocused(true);
    setVisibleChatSessions([key]);
    markComplete();
    expect(useChatStore.getState().unseen).toEqual({});
  });

  it("keeps the selected conversation unread while the window is in background", async () => {
    setVisibleChatSessions([key]);
    stop = startTaskbarBadge();
    markComplete();
    await settled();
    expect(draw).toHaveBeenLastCalledWith("1", 16, 17);
    // Merely selecting the tab in a background window must not acknowledge it.
    useChatStore.getState().focusTab(tab.engine, tab.sessionId, tab.workspacePath);
    expect(useChatStore.getState().unseen[key]).toBe("completed");
    focused = true;
    focusListener({ payload: true });
    await settled();
    expect(useChatStore.getState().unseen).toEqual({});
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
  });

  it("clears only visible split conversations when focus returns", async () => {
    setVisibleChatSessions([key, other]);
    stop = startTaskbarBadge();
    useChatStore.setState({ unseen: { [key]: "completed", [other]: "completed", hidden: "completed" } });
    await settled();
    focused = true;
    focusListener({ payload: true });
    await settled();
    expect(useChatStore.getState().unseen).toEqual({ hidden: "completed" });
    expect(draw).toHaveBeenLastCalledWith("1", 16, 17);
  });

  it("keeps unread when chat is covered; reading it later clears the badge", async () => {
    focused = true;
    native.isFocused.mockResolvedValue(true);
    stop = startTaskbarBadge();
    markComplete();
    await settled();
    expect(useChatStore.getState().unseen[key]).toBe("completed");
    setVisibleChatSessions([key]);
    await settled();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
  });

  it("keeps hidden documents unread and acknowledges on visibilitychange", async () => {
    focused = true;
    native.isFocused.mockResolvedValue(true);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    setVisibleChatSessions([key]);
    stop = startTaskbarBadge();
    markComplete();
    await settled();
    expect(useChatStore.getState().unseen[key]).toBe("completed");
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await settled();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
  });

  it("shows 99+ for larger counts and clears after unread records are removed", async () => {
    stop = startTaskbarBadge();
    useChatStore.setState({ unseen: Object.fromEntries(Array.from({ length: 105 }, (_, i) => [String(i), "completed"])) });
    await settled();
    expect(draw).toHaveBeenLastCalledWith("99+", 16, 17);
    useChatStore.setState({ unseen: {} });
    await settled();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
  });

  it("serializes slow writes so reading cannot leave a stale count", async () => {
    stop = startTaskbarBadge();
    await settled();
    let release!: () => void;
    native.setOverlayIcon.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    markComplete();
    await settled();
    useChatStore.setState({ unseen: {} });
    release();
    await settled();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
    expect(native.close).toHaveBeenCalledTimes(1);
  });

  it("recovers on a later update after an overlay failure and releases the image", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    stop = startTaskbarBadge();
    await settled();
    native.setOverlayIcon.mockRejectedValueOnce(new Error("native failure"));
    markComplete();
    await settled();
    expect(warning).toHaveBeenCalled();
    expect(native.close).toHaveBeenCalledTimes(1);
    markComplete(other);
    await settled();
    expect(draw).toHaveBeenLastCalledWith("2", 16, 17);
    expect(native.close).toHaveBeenCalledTimes(2);
  });

  it("clears a pending write during cleanup and ignores late focus callbacks", async () => {
    stop = startTaskbarBadge();
    await settled();
    let release!: () => void;
    native.setOverlayIcon.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    markComplete();
    await settled();
    stop();
    stop = undefined;
    focused = true;
    setVisibleChatSessions([key]);
    focusListener({ payload: true });
    release();
    await settled();
    expect(native.unfocus).toHaveBeenCalledTimes(1);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(undefined);
    expect(useChatStore.getState().unseen[key]).toBe("completed");
  });

  it("keeps the latest badge across cleanup and remount with an older native write pending", async () => {
    stop = startTaskbarBadge();
    await settled();
    let release!: () => void;
    native.setOverlayIcon.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    markComplete();
    await settled();
    stop();
    stop = startTaskbarBadge();
    release();
    await settled();
    expect(native.setOverlayIcon.mock.calls.at(-1)?.[0]).toBeDefined();
    expect(draw).toHaveBeenLastCalledWith("1", 16, 17);
    expect(native.close).toHaveBeenCalledTimes(native.imageNew.mock.calls.length);
  });

  it("ignores a stale initial focus query after a newer focus event", async () => {
    let resolveQuery!: (value: boolean) => void;
    native.isFocused.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveQuery = resolve; }));
    setVisibleChatSessions([key]);
    stop = startTaskbarBadge();
    markComplete();
    focused = true;
    focusListener({ payload: true });
    resolveQuery(false);
    await settled();
    markComplete();
    expect(useChatStore.getState().unseen).toEqual({});
  });

  it.each(["web", "pet", "other platform"])("does not write an overlay for %s", async (mode) => {
    native.web = mode === "web";
    native.label = mode === "pet" ? "pet-overlay" : "main";
    native.windows = mode !== "other platform";
    stop = startTaskbarBadge();
    markComplete();
    await settled();
    expect(native.setOverlayIcon).not.toHaveBeenCalled();
    expect(native.imageNew).not.toHaveBeenCalled();
  });
});
