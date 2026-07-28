import { browser, defineBackground } from "#imports";
import { settings, siteSettings, withDefaults } from "@/lib/settings";

/**
 * Background service worker:
 * - Keyboard shortcut toggle
 * - tabCapture fallback for CORS/DRM content (v5 compatibility)
 */
export default defineBackground(() => {
  // Track active tabCapture streams by tabId
  const activeStreams = new Map<number, MediaStream>();

  // Handle tabCapture requests from content scripts
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== "tab-capture") return;

    let stream: MediaStream | null = null;
    let tabId: number | undefined;

    port.onMessage.addListener(async (msg: { type: string; tabId?: number }) => {
      if (msg.type === "start") {
        tabId = msg.tabId;
        try {
          // tabCapture.capture in MV3 returns Promise<MediaStream>
          // @ts-expect-error - wxt types may not match runtime API
          const capturedStream = await browser.tabCapture.capture({
            audio: true,
            video: false,
            audioConstraints: {
              mandatory: { chromeMediaSource: "tab" },
            },
          });
          // @ts-expect-error - runtime returns MediaStream but types say void
          stream = capturedStream as MediaStream;
          if (!stream) {
            port.postMessage({ type: "error", error: "No stream (permission?)" });
            return;
          }
          if (tabId) activeStreams.set(tabId, stream);
          // Send stream to content script via port
          port.postMessage({ type: "stream", stream });
        } catch (e) {
          port.postMessage({ type: "error", error: e instanceof Error ? e.message : String(e) });
        }
      } else if (msg.type === "stop") {
        if (stream) {
          stream.getTracks().forEach((t: MediaStreamTrack) => t.stop());
        }
        if (tabId) activeStreams.delete(tabId);
        port.postMessage({ type: "stopped" });
      }
    });

    port.onDisconnect.addListener(() => {
      if (stream) stream.getTracks().forEach((t: MediaStreamTrack) => t.stop());
      if (tabId) activeStreams.delete(tabId);
    });
  });

  // Keyboard shortcut toggle
  browser.commands.onCommand.addListener(async (command, tab) => {
    if (command !== "toggle-enabled") return;

    const sites = await siteSettings.getValue();
    const host = tab?.url?.startsWith("http") ? new URL(tab.url).hostname : undefined;
    if (host && sites[host]) {
      const site = withDefaults(sites[host]);
      await siteSettings.setValue({
        ...sites,
        [host]: { ...site, enabled: !site.enabled },
      });
    } else {
      const global = withDefaults(await settings.getValue());
      await settings.setValue({ ...global, enabled: !global.enabled });
    }
  });
});