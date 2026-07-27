# UI test harness

Playwright + Chromium, headless. This is what makes UI claims checkable instead
of reasoned — before it existed, every visual change shipped with "not
browser-verified" attached.

```sh
cd uitest && npm install && npx playwright install --with-deps chromium
node shots.mjs     # screenshots, desktop + iPhone, into shots/
node e2e.mjs       # drives real interactions and reports JS errors
node lv.mjs        # lists elements that overflow without clipping
```

Scripts boot a tracker against a snapshot in `/tmp/uishot`, so nothing touches
real data. Populate it with:

```sh
curl -sS https://<tracker>/api/v1/projects/<slug>/state > /tmp/uishot/data/projects/<slug>.json
```

`lv.mjs` is the one worth keeping in mind: it reports elements whose
`scrollWidth` exceeds `clientWidth` **while `overflow-x` is visible**, which is
what actually causes side-scrolling. A plain bounding-box check gives false
positives, because it ignores clipping by an ancestor.
