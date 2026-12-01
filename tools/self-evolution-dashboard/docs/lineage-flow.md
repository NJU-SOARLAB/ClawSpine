# Lineage viewport maintenance

`@xyflow/react` is pinned to 12.11.6 (MIT); its maintained `@xyflow/system` pan/zoom engine owns the only canvas transform. The visible React Flow attribution stays in place; `lineage-flow-licenses.txt` contains third-party notices and build.mjs includes them in the shipped JS banner.

The adapter in `src/lineage-flow.jsx` preserves `lineageView` and `layoutForest` coordinates, semantic candidate IDs, roles, primary/secondary relations, explicit prompt mutation labels and source details. Read-only nodes have fixed 280 × 112 measured dimensions. The graph accepts no node-position, connection, selection-edit, deletion or reconnection changes. Custom memoized components display evidence; arrow markers automatically follow the actual edge direction.

Canvas interactions: mouse drag (including OS-mapped three-finger drag) pans, also when started on a node. Two-axis wheel/trackpad scroll pans freely. Ctrl-wheel/trackpad pinch zooms around the pointer; touchscreen drag/pinch uses the library's touch handlers. `panOnScroll`, `panOnScrollMode="free"`, `panOnDrag`, `zoomOnPinch`, and canvas-local `preventScrolling` are enabled; wheel-only zoom, double-click zoom and global activation shortcuts are disabled. There are no document-wide wheel/touch cancellation handlers. Zoom range is 0.005–3. Nodes support Enter/Space selection; dropdown navigation and focus recover offscreen selections.

Initial valid graph and explicit newest/leader/dropdown/detail-link/focus actions center at readable 1× zoom. Node clicks open details without changing viewport. Polls pin the selected version even when a newer version arrives; “最新版本与来源” explicitly resolves the latest version again. Fit-all uses the library's fitView with all currently rendered nodes; use “全部历史” then “适应全部” for the entire history. Resize/fullscreen and details toggles preserve absolute viewport transform. New runs remount the pane through the existing run key. No CSS scale or scroll positioning is used.

Read-only QA selectors: `[data-lineage-viewport]` exposes `data-viewport-x`, `data-viewport-y`, `data-viewport-zoom`, subscribed directly to library viewport changes. These match `.react-flow__viewport`'s DOM matrix. Nodes retain `data-lineage-node`, `data-lineage-selected`, `data-lineage-role`. Controls have `data-lineage-action`; details remain outside the canvas. No React Flow instance or write API is attached to window/DOM.

Run with bundled Node24 from dashboard:

```
node_modules/node/bin/node --test test/*.test.mjs
node_modules/node/bin/node build.mjs
node_modules/node/bin/node test/lineage-flow-gestures-browser.mjs
LINEAGE_LIVE=1 node_modules/node/bin/node test/lineage-flow-gestures-browser.mjs
```

The browser fixture intercepts API responses only in its own context to exercise 10-second refresh, newer-version discovery and a new run; it never writes experiment data. Live mode reads the deployed API. CDP touch emulation and standard mouse drag are browser-level tests, not physical Mac trackpad or mobile hardware proof.
