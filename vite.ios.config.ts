import { defineConfig } from 'vite'
import { resolve } from 'node:path'

// ColaMD for iOS: the editor canvas the app loads in WKWebView from colamd-app://.
// Same editor core and theme CSS as the desktop app, no Electron and no desktop
// chrome (the SwiftUI shell owns navigation, outline, find and the keyboard bar).
// Output goes straight into the Xcode folder reference; paths stay relative so the
// scheme handler can serve every lazy chunk (diagrams, KaTeX fonts) from the bundle.
export default defineConfig({
  root: resolve(__dirname, 'src/ios'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'mobile/ios/ColaMDReader/EditorWeb'),
    emptyOutDir: true,
    // The app's deployment target is iOS 16, so WKWebView may be Safari 16.
    target: 'safari16',
    cssTarget: 'safari16',
    sourcemap: false,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 4096,
    rollupOptions: {
      input: { index: resolve(__dirname, 'src/ios/index.html') }
    }
  }
})
