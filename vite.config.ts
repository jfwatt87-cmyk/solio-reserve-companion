import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// Produces a single self-contained index.html with all JS, CSS and fonts
// inlined — works offline from a phone with no server or network.
// The inlined app (~1.3 MB) lands in <head>, so a phone on a slow signal paints nothing until all of it has
// arrived: a blank white screen. Move it to the end of <body>, after the loading screen in index.html.
const appAfterLoadingScreen = (): Plugin => ({
  name: "app-after-loading-screen",
  enforce: "post",
  generateBundle(_, bundle) {
    const html = bundle["index.html"];
    if (html?.type !== "asset" || typeof html.source !== "string") throw new Error("index.html missing from bundle");
    const from = html.source.indexOf('<script type="module"');
    const head = html.source.indexOf("</head>");
    const body = html.source.lastIndexOf("</body>");
    if (from < 0 || head < from || body < head) throw new Error("index.html: inlined app not found in <head>");
    html.source = html.source.slice(0, from) + html.source.slice(head, body) + html.source.slice(from, head) + html.source.slice(body);
  },
});

export default defineConfig({
  base: "./",
  plugins: [react(), viteSingleFile(), appAfterLoadingScreen()],
  build: {
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000, // inline fonts as data URIs
    chunkSizeWarningLimit: 5000,
  },
});
