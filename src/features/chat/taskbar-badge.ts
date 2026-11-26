import { Image } from "@tauri-apps/api/image";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_WINDOWS, isWeb } from "@/lib/platform";
import { useChatStore } from "./store";
import {
  isSessionBeingViewed,
  setChatWindowFocused,
  subscribeSessionAttention,
} from "./session-attention";

// Share the native write queue across React StrictMode cleanup/remounts.
let badgeWrites: Promise<void> = Promise.resolve();

/** Windows renders this small image over the application's taskbar icon. */
async function completionIcon(count: number): Promise<Image> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Taskbar badge canvas is unavailable");
  context.fillStyle = "#dc2626";
  context.beginPath();
  context.arc(16, 16, 16, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = "#ffffff";
  context.font = "bold " + (count > 99 ? 16 : count > 9 ? 21 : 24) + 'px "Segoe UI", sans-serif';
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(count > 99 ? "99+" : String(count), 16, 17);
  const pixels = context.getImageData(0, 0, 32, 32).data;
  return Image.new(new Uint8Array(pixels.buffer), 32, 32);
}

/** Mounted only in MainApp; the pet and web clients never write a native badge. */
export function startTaskbarBadge(): () => void {
  let disposed = false;
  const nativeWindow = isWeb ? null : getCurrentWindow();
  const badgeWindow = IS_WINDOWS && nativeWindow?.label === "main" ? nativeWindow : null;
  let desiredCount = 0;
  let writtenCount = -1;
  let writing = false;

  // Serialize native writes: a slow older image must not overwrite a newer
  // count or the clear requested while an image was being allocated.
  function writeBadge(): void {
    if (!badgeWindow || writing) return;
    writing = true;
    badgeWrites = badgeWrites.then(async () => {
      try {
        while (writtenCount !== desiredCount) {
          const count = desiredCount;
          let image: Image | undefined;
          try {
            if (count > 0) image = await completionIcon(count);
            await badgeWindow.setOverlayIcon(image);
            writtenCount = count;
          } finally {
            await image?.close();
          }
        }
      } catch (error) {
        console.warn("[taskbar-badge] failed to update completion count", error);
      } finally {
        writing = false;
      }
    });
  }

  function sync(): void {
    if (disposed) return;
    const state = useChatStore.getState();
    const read = Object.keys(state.unseen).filter((key) =>
      state.unseen[key] === "completed" && isSessionBeingViewed(key));
    if (read.length > 0) {
      useChatStore.setState((current) => {
        const unseen = { ...current.unseen };
        for (const key of read) delete unseen[key];
        return { unseen };
      });
      return; // The store subscription synchronizes the resulting count.
    }
    desiredCount = Object.values(state.unseen).filter((value) => value === "completed").length;
    void writeBadge();
  }

  const unsubscribeStore = useChatStore.subscribe((state, previous) => {
    if (state.unseen !== previous.unseen) sync();
  });
  const unsubscribeAttention = subscribeSessionAttention(sync);
  window.addEventListener("focus", sync);
  document.addEventListener("visibilitychange", sync);

  let unlistenFocus: (() => void) | undefined;
  let focusRevision = 0;
  if (nativeWindow) {
    const initialRevision = focusRevision;
    void nativeWindow.onFocusChanged(({ payload }) => {
      if (disposed) return;
      focusRevision++;
      setChatWindowFocused(payload);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unlistenFocus = unlisten;
    }).catch((error) => console.warn("[taskbar-badge] focus listener failed", error));
    void nativeWindow.isFocused().then((focused) => {
      if (!disposed && focusRevision === initialRevision) setChatWindowFocused(focused);
    }).catch((error) => console.warn("[taskbar-badge] focus query failed", error));
  }
  sync();
  return () => {
    disposed = true;
    unsubscribeStore();
    unsubscribeAttention();
    unlistenFocus?.();
    window.removeEventListener("focus", sync);
    document.removeEventListener("visibilitychange", sync);
    setChatWindowFocused(null);
    desiredCount = 0;
    void writeBadge();
  };
}
