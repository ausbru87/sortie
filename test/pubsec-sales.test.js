'use strict';

/**
 * US PubSec sales use-case scenarios.
 *
 * Seeds the hybrid fixture (capability sorties + strategic deal sorties) and
 * exercises personas (SE / AEs / Partner Manager) against three "modes" of
 * organizing work. Failures here mean the product cannot support that habit
 * yet — not that the operator misconfigured the UI.
 */

const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');
const fixture = require('../scripts/pubsec-sales-fixture');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-pubsec-'));
  fs.mkdirSync(path.join(dir, 'data', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'registry.json'), '[]\n');

  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(dir, 'data'),
      EXPORTS_DIR: path.join(dir, 'exports'),
      LOG_REQUESTS: '0',
      AUTH_REQUIRED: '1',
      BOOTSTRAP_ADMIN_USER: 'admin',
      BOOTSTRAP_ADMIN_PASSWORD: 'admin',
      BOOTSTRAP_ADMIN_NAME: 'Ops Admin',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 12000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch (_) { /* wait */ }
    if (Date.now() > deadline) throw new Error(`server did not start: ${stderr}`);
    await new Promise((r) => setTimeout(r, 40));
  }

  return {
    base,
    stop() {
      child.kill('SIGKILL');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    },
  };
}

const RESULTS = [];
function record(mode, id, ok, detail) {
  RESULTS.push({ mode, id, ok, detail });
  assert.equal(ok, true, `[${mode}/${id}] ${detail}`);
}

describe('PubSec sales use-case (hybrid fixture)', () => {
  let s;
  let seed;
  /** @type {Record<string, ReturnType<typeof fixture.createApi>>} */
  let as = {};

  before(async () => {
    s = await startServer();
    seed = await fixture.seedAll(s.base, { adminUser: 'admin', adminPassword: 'admin' });
    for (const p of fixture.PERSONAS) {
      const session = await fixture.login(s.base, p.username, p.password);
      as[p.username] = fixture.createApi(s.base, session.token);
    }
    const adminSession = await fixture.login(s.base, 'admin', 'admin');
    as.admin = fixture.createApi(s.base, adminSession.token);
  });

  after(() => {
    // Print a scoreboard even when a later test fails (best-effort).
    if (RESULTS.length) {
      const pass = RESULTS.filter((r) => r.ok).length;
      console.log('\n--- PubSec use-case scoreboard ---');
      for (const r of RESULTS) {
        console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${r.mode}] ${r.id}: ${r.detail}`);
      }
      console.log(`Total: ${pass}/${RESULTS.length} checks passed\n`);
    }
    s.stop();
  });

  test('seed created hybrid sorties and personas', () => {
    assert.equal(seed.sorties.length, fixture.SORTIES.length);
    assert.ok(seed.sorties.every((x) => x.slug));
    record('setup', 'seed', true, `${seed.sorties.length} sorties, ${fixture.PERSONAS.length} personas`);
  });

  // -------------------------------------------------------------------------
  // Mode: hybrid (recommended)
  // -------------------------------------------------------------------------

  test('hybrid: SE overview sees capability + deal sorties', async () => {
    const r = await as.morgan('GET', '/overview');
    assert.equal(r.status, 200);
    const slugs = r.body.projects.map((p) => p.slug);
    const need = seed.sorties.map((x) => x.slug);
    const missing = need.filter((slug) => !slugs.includes(slug));
    record('hybrid', 'se-overview-breadth', missing.length === 0,
      missing.length ? `missing ${missing.join(',')}` : `morgan sees ${slugs.length} sorties`);
  });

  test('hybrid: AE Avery sees team ops plus her deal sorties', async () => {
    const r = await as.avery('GET', '/projects');
    const names = r.body.projects.map((p) => p.name);
    record('hybrid', 'ae-sees-team-and-deals',
      names.includes('US PubSec — Team Ops') && names.includes('Deal — DHS Cyber Platform'),
      `avery projects: ${names.join(' | ')}`);
  });

  test('hybrid: Jordan (AE2) cannot edit DHS deal (viewer only)', async () => {
    const dhs = seed.sorties.find((x) => x.name.includes('DHS'));
    const r = await as.jordan('POST', `/projects/${dhs.slug}/tasks`, {
      title: 'Should be forbidden',
      owner: 'Jordan Lee',
    });
    record('hybrid', 'viewer-cannot-mutate-foreign-deal', r.status === 403,
      `jordan POST task on DHS → HTTP ${r.status}`);
  });

  test('hybrid: cross-deal demo work lives in Demo Lab with deal tag', async () => {
    const demo = seed.sorties.find((x) => x.name === 'Demo Lab');
    const tasks = await as.morgan('GET', `/projects/${demo.slug}/tasks`);
    const tagged = (tasks.body.tasks || []).filter((t) =>
      (t.tags || []).some((tag) => String(tag).toLowerCase() === 'deal:dhs-cyber'));
    record('hybrid', 'cross-deal-demo-tagged', tagged.length >= 1,
      `${tagged.length} Demo Lab task(s) tagged deal:dhs-cyber`);
  });

  test('hybrid: overview attention surfaces overdue nurture work', async () => {
    const r = await as.morgan('GET', '/overview?horizonDays=14&limit=50');
    assert.equal(r.status, 200);
    const items = (((r.body.attention || {}).overdue || {}).items) || [];
    const found = items.some((i) => /nurture|VA|FAQ/i.test(i.title || ''));
    record('hybrid', 'attention-overdue', found,
      `overdue items=${items.length}` + (found ? ' (includes VA nurture)' : ` titles=${items.map((i) => i.title).join('; ')}`));
  });

  test('hybrid: Partner Manager can edit partner task on Team Ops', async () => {
    const team = seed.sorties.find((x) => x.name.startsWith('US PubSec'));
    const list = await as.casey('GET', `/projects/${team.slug}/tasks`);
    const partnerTask = (list.body.tasks || []).find((t) => (t.tags || []).includes('type:partner'));
    assert.ok(partnerTask, 'expected a type:partner task on Team Ops');
    const patch = await as.casey('PATCH', `/projects/${team.slug}/tasks/${partnerTask.id}`, {
      status: 'in_progress',
    });
    record('hybrid', 'partner-manager-edits-shared', patch.status === 200,
      `casey PATCH ${partnerTask.id} → HTTP ${patch.status}`);
  });

  test('hybrid: SE can transfer a Demo Lab objective into a deal sortie', async () => {
    const demo = seed.sorties.find((x) => x.name === 'Demo Lab');
    const dhs = seed.sorties.find((x) => x.name.includes('DHS'));
    const created = await as.morgan('POST', `/projects/${demo.slug}/tasks`, {
      title: 'Deal-specific demo hardening checklist',
      owner: 'Morgan Chen',
      tags: ['type:demo', 'deal:dhs-cyber'],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const moved = await as.morgan('POST',
      `/projects/${demo.slug}/tasks/${created.body.id}/transfer`,
      { target: dhs.slug, mode: 'move' });
    record('hybrid', 'transfer-demo-into-deal', moved.status === 201,
      `transfer → HTTP ${moved.status}` + (moved.body && moved.body.task ? ` newId=${moved.body.task.id}` : ''));
  });

  test('hybrid: max 4 tags still fits a sensible deal taxonomy', async () => {
    const demo = seed.sorties.find((x) => x.name === 'Demo Lab');
    const ok = await as.morgan('POST', `/projects/${demo.slug}/tasks`, {
      title: 'Tag budget check',
      owner: 'Morgan Chen',
      tags: ['type:demo', 'deal:army-peo', 'pri:strategic', 'type:enablement'],
    });
    const tooMany = await as.morgan('POST', `/projects/${demo.slug}/tasks`, {
      title: 'Tag budget overflow',
      owner: 'Morgan Chen',
      tags: ['type:demo', 'deal:army-peo', 'pri:strategic', 'type:enablement', 'type:partner'],
    });
    record('hybrid', 'tag-budget', ok.status === 201 && tooMany.status === 422,
      `4 tags → ${ok.status}, 5 tags → ${tooMany.status}`);
  });

  // -------------------------------------------------------------------------
  // Mode: team-hub (shared tasks dominate)
  // -------------------------------------------------------------------------

  test('teamHub: filter Team Ops by deal tag approximates a deal board', async () => {
    const team = seed.sorties.find((x) => x.name.startsWith('US PubSec'));
    const r = await as.morgan('GET', `/projects/${team.slug}/tasks?tag=deal:va-modern`);
    assert.equal(r.status, 200);
    const tasks = r.body.tasks || [];
    const allMatch = tasks.every((t) => (t.tags || []).some((x) => String(x).toLowerCase() === 'deal:va-modern'));
    record('teamHub', 'tag-filter-as-deal-view', tasks.length >= 1 && allMatch,
      `${tasks.length} task(s) for deal:va-modern`);
  });

  test('teamHub: plural owners (SE + AE) round-trip on shared work', async () => {
    const team = seed.sorties.find((x) => x.name.startsWith('US PubSec'));
    const r = await as.morgan('POST', `/projects/${team.slug}/tasks`, {
      title: 'Joint AE/SE account plan refresh',
      owner: 'Morgan Chen + Avery Brooks',
      tags: ['type:enablement'],
      priority: 'medium',
    });
    record('teamHub', 'plural-owners', r.status === 201 && /Avery/.test(r.body.owner) && /Morgan/.test(r.body.owner),
      r.status === 201 ? `owner="${r.body.owner}"` : JSON.stringify(r.body));
  });

  // -------------------------------------------------------------------------
  // Mode: deal-per-opp stress / known gaps
  // -------------------------------------------------------------------------

  test('dealPerOpp: a single objective cannot belong to two sorties (known gap)', async () => {
    // Document the product constraint: work has one home. Cross-deal visibility
    // must use tags, membership on a shared sortie, or transfer/copy.
    const demo = seed.sorties.find((x) => x.name === 'Demo Lab');
    const dhs = seed.sorties.find((x) => x.name.includes('DHS'));
    const task = await as.morgan('POST', `/projects/${demo.slug}/tasks`, {
      title: 'One home only',
      owner: 'Morgan Chen',
      tags: ['type:demo'],
    });
    assert.equal(task.status, 201);
    const copy = await as.morgan('POST',
      `/projects/${demo.slug}/tasks/${task.body.id}/transfer`,
      { target: dhs.slug, mode: 'copy' });
    const stillInDemo = await as.morgan('GET', `/projects/${demo.slug}/tasks/${task.body.id}`);
    const inDeal = copy.status === 201
      ? await as.morgan('GET', `/projects/${dhs.slug}/tasks/${copy.body.task.id}`)
      : { status: copy.status };
    record('dealPerOpp', 'copy-not-link',
      copy.status === 201 && stillInDemo.status === 200 && inDeal.status === 200,
      'copy creates a second task — there is no multi-sortie link primitive');
  });

  test('dealPerOpp: AE without membership cannot see another AE nurture deal', async () => {
    // Avery is viewer on VA; elevate isolation check with a brand-new deal owned only by Jordan.
    const created = await as.jordan('POST', '/projects', {
      name: 'Deal — Isolated Capture Cell',
      color: '#64748b',
    });
    assert.equal(created.status, 201);
    const averyList = await as.avery('GET', '/projects');
    const visible = (averyList.body.projects || []).some((p) => p.slug === created.body.slug);
    record('dealPerOpp', 'acl-hides-foreign-deal', !visible,
      visible ? 'avery unexpectedly saw jordan-only deal' : 'avery cannot see jordan-only deal');
  });

  // -------------------------------------------------------------------------
  // Fit summary (always runs last among passes if prior asserts hold)
  // -------------------------------------------------------------------------

  test('fit summary: hybrid is ready for this team shape', () => {
    const hybrid = RESULTS.filter((r) => r.mode === 'hybrid');
    const passed = hybrid.filter((r) => r.ok).length;
    record('summary', 'hybrid-ready', passed === hybrid.length && hybrid.length >= 6,
      `${passed}/${hybrid.length} hybrid checks passed — capability + deal sorties + tags is the supported model`);
  });
});
