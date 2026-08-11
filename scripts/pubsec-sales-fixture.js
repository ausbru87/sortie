'use strict';

/**
 * US PubSec sales team fixture: personas, taxonomy, and seed helpers.
 *
 * Recommended shape (hybrid mode):
 *   - Shared capability sorties: team ops, demo lab, collateral
 *   - Strategic deal sorties: one per large pursuit
 *   - Cross-deal work lives in a capability sortie and is tagged deal:<slug>
 *
 * Usage:
 *   node scripts/pubsec-sales-fixture.js [baseUrl]
 *   require('./pubsec-sales-fixture').seedAll(api)
 */

const DEFAULT_BASE = process.env.SORTIE_BASE || 'http://127.0.0.1:4173';

/** @typedef {{ username: string, password: string, displayName: string, role: 'admin'|'member', title: string }} Persona */

/** @type {Persona[]} */
const PERSONAS = [
  {
    username: 'morgan',
    password: 'password',
    displayName: 'Morgan Chen',
    role: 'member',
    title: 'Solutions Engineer',
  },
  {
    username: 'avery',
    password: 'password',
    displayName: 'Avery Brooks',
    role: 'member',
    title: 'Account Executive',
  },
  {
    username: 'jordan',
    password: 'password',
    displayName: 'Jordan Lee',
    role: 'member',
    title: 'Account Executive',
  },
  {
    username: 'casey',
    password: 'password',
    displayName: 'Casey Okonkwo',
    role: 'member',
    title: 'Partner Manager',
  },
];

const GLOBAL_TAGS = [
  { name: 'type:demo', description: 'Demo / PoC build work' },
  { name: 'type:collateral', description: 'Docs, decks, whitepapers' },
  { name: 'type:partner', description: 'Partner / channel motion' },
  { name: 'type:enablement', description: 'Internal enablement' },
  { name: 'deal:dhs-cyber', description: 'Strategic: DHS Cyber' },
  { name: 'deal:army-peo', description: 'Strategic: Army PEO' },
  { name: 'deal:va-modern', description: 'Strategic: VA Modernization' },
  { name: 'pri:strategic', description: 'Strategic motion' },
  { name: 'pri:keep-warm', description: 'Keep-warm / nurture' },
];

function isoDaysFromNow(n) {
  const d = new Date();
  d.setUTCHours(12, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Hybrid-mode sortie map. Slugs are stable so re-seeds can skip creates.
 * Members: username → project role.
 */
const SORTIES = [
  {
    slugHint: 'us-pubsec-team',
    name: 'US PubSec — Team Ops',
    color: '#2f6feb',
    subtitle: 'Shared tasks across opps: hygiene, enablement, partner motion',
    owner: 'morgan',
    members: { avery: 'editor', jordan: 'editor', casey: 'editor' },
    tracks: [
      { name: 'Pipeline hygiene', purpose: 'Cross-deal follow-ups that are not a full pursuit sortie' },
      { name: 'Enablement', purpose: 'Internal skills, talk tracks, competitive notes' },
      { name: 'Partner motion', purpose: 'SI / reseller coordination that spans deals' },
      { name: 'Ops', purpose: 'Team rituals and tooling' },
    ],
    waypoints: [
      { name: 'Q1 pipeline review', target: isoDaysFromNow(21), exit: 'Top deals staffed and next actions clear' },
      { name: 'Partner summit brief', target: isoDaysFromNow(45), exit: 'Partner one-pager + talk track ready' },
    ],
    tags: [], // uses globals
    tasks: (ids) => [
      {
        title: 'Refresh competitive talk track vs. incumbent ATO path',
        workstream: ids.track('Enablement'),
        milestone: ids.waypoint('Q1 pipeline review'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(5),
        priority: 'high',
        status: 'in_progress',
        tags: ['type:enablement', 'pri:strategic'],
        notes: 'Shared across DHS + Army pursuits — lives here, not duplicated into each deal.',
        subtasks: [
          { text: 'Pull latest FedRAMP marketplace notes', done: true },
          { text: 'Draft 1-pager for AEs', done: false },
        ],
      },
      {
        title: 'Schedule weekly SE ↔ AE stand-up cadence',
        workstream: ids.track('Ops'),
        owner: 'Morgan Chen + Avery Brooks',
        due: isoDaysFromNow(2),
        priority: 'medium',
        status: 'todo',
        tags: ['type:enablement'],
      },
      {
        title: 'SI intro: Deloitte FedCiv practice mapping',
        workstream: ids.track('Partner motion'),
        milestone: ids.waypoint('Partner summit brief'),
        owner: 'Casey Okonkwo',
        due: isoDaysFromNow(10),
        priority: 'high',
        status: 'todo',
        tags: ['type:partner', 'deal:dhs-cyber'],
        notes: 'Cross-deal partner work tagged to the DHS pursuit for visibility.',
      },
      {
        title: 'Nurture: send VA architecture FAQ to champion',
        workstream: ids.track('Pipeline hygiene'),
        owner: 'Jordan Lee',
        due: isoDaysFromNow(-3),
        priority: 'medium',
        status: 'todo',
        tags: ['deal:va-modern', 'pri:keep-warm'],
      },
    ],
    risks: () => [
      {
        risk: 'Cross-deal work gets lost if every AE only looks at their deal sortie',
        impact: 'medium',
        status: 'mitigating',
        mitigation: 'Team Ops is the home for shared work; deal tags for filterability',
        owner: 'Morgan Chen',
      },
    ],
  },
  {
    slugHint: 'demo-lab',
    name: 'Demo Lab',
    color: '#0d9488',
    subtitle: 'Reusable demo builds and lab environments',
    owner: 'morgan',
    members: { avery: 'viewer', jordan: 'viewer', casey: 'viewer' },
    tracks: [
      { name: 'FedRAMP commercial path', purpose: 'Standard SaaS demo for civilian agencies' },
      { name: 'IL4 / IL5 path', purpose: 'Impact Level storytelling + constrained demo' },
      { name: 'Air-gapped kit', purpose: 'Offline / disconnected demo package' },
    ],
    waypoints: [
      { name: 'IL5 storyboard review', target: isoDaysFromNow(14), exit: 'SE + AE aligned on flow' },
      { name: 'Air-gap kit pack', target: isoDaysFromNow(30), exit: 'USB + runbook ready' },
    ],
    tasks: (ids) => [
      {
        title: 'Build DHS-shaped FedRAMP demo tenant',
        workstream: ids.track('FedRAMP commercial path'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(7),
        priority: 'high',
        status: 'in_progress',
        tags: ['type:demo', 'deal:dhs-cyber'],
        notes: 'Capability work in Demo Lab; tagged to the deal that triggered it.',
        subtasks: [
          { text: 'Seed sample ATO package docs', done: true },
          { text: 'Wire Keycloak IdP path', done: false },
          { text: 'Record 8-min walkthrough', done: false },
        ],
      },
      {
        title: 'IL5 constrained-environment storyboard',
        workstream: ids.track('IL4 / IL5 path'),
        milestone: ids.waypoint('IL5 storyboard review'),
        owner: 'Morgan Chen + Avery Brooks',
        due: isoDaysFromNow(12),
        priority: 'high',
        status: 'todo',
        tags: ['type:demo', 'deal:army-peo', 'pri:strategic'],
      },
      {
        title: 'Package air-gapped demo USB + runbook',
        workstream: ids.track('Air-gapped kit'),
        milestone: ids.waypoint('Air-gap kit pack'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(28),
        priority: 'medium',
        status: 'todo',
        tags: ['type:demo'],
      },
    ],
    risks: () => [
      {
        risk: 'Demo debt: deal-specific forks diverge from the reusable kit',
        impact: 'high',
        status: 'open',
        mitigation: 'Prefer tags over forking the lab into each deal sortie',
        owner: 'Morgan Chen',
      },
    ],
  },
  {
    slugHint: 'collateral',
    name: 'Collateral & Whitepapers',
    color: '#b45309',
    subtitle: 'Docs, battlecards, customer decks',
    owner: 'morgan',
    members: { avery: 'editor', jordan: 'editor', casey: 'editor' },
    tracks: [
      { name: 'Whitepapers', purpose: 'Long-form leave-behinds' },
      { name: 'Battlecards', purpose: 'AE-ready competitive sheets' },
      { name: 'Customer decks', purpose: 'Pursuit-specific narratives' },
    ],
    waypoints: [
      { name: 'FedRAMP whitepaper v1', target: isoDaysFromNow(18), exit: 'Legal + SE reviewed PDF' },
    ],
    tasks: (ids) => [
      {
        title: 'FedRAMP authorization path whitepaper — draft v1',
        workstream: ids.track('Whitepapers'),
        milestone: ids.waypoint('FedRAMP whitepaper v1'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(9),
        priority: 'high',
        status: 'in_progress',
        tags: ['type:collateral', 'pri:strategic'],
        subtasks: [
          { text: 'Outline sections', done: true },
          { text: 'SE technical review', done: false },
          { text: 'Legal disclaimer pass', done: false },
        ],
      },
      {
        title: 'Update FedCiv battlecard (incumbent ATO claims)',
        workstream: ids.track('Battlecards'),
        owner: 'Avery Brooks + Morgan Chen',
        due: isoDaysFromNow(4),
        priority: 'high',
        status: 'todo',
        tags: ['type:collateral', 'deal:dhs-cyber'],
      },
      {
        title: 'Army PEO customer narrative deck (mission thread)',
        workstream: ids.track('Customer decks'),
        owner: 'Avery Brooks',
        due: isoDaysFromNow(11),
        priority: 'high',
        status: 'todo',
        tags: ['type:collateral', 'deal:army-peo', 'pri:strategic'],
      },
    ],
    risks: () => [],
  },
  {
    slugHint: 'deal-dhs-cyber',
    name: 'Deal — DHS Cyber Platform',
    color: '#be123c',
    subtitle: 'Strategic pursuit · civilian cyber modernization',
    owner: 'avery',
    members: { morgan: 'editor', casey: 'editor', jordan: 'viewer' },
    tracks: [
      { name: 'Discovery', purpose: 'Requirements and stakeholders' },
      { name: 'Technical validation', purpose: 'Architecture, security, demo' },
      { name: 'Commercial', purpose: 'Procurement path and partners' },
    ],
    waypoints: [
      { name: 'Technical deep-dive', target: isoDaysFromNow(8), exit: 'Architecture accepted by ISSO' },
      { name: 'Proposal gate', target: isoDaysFromNow(40), exit: 'RFI / RFP response submitted' },
    ],
    tasks: (ids) => [
      {
        title: 'Map ISSO + AO stakeholders and meeting cadence',
        workstream: ids.track('Discovery'),
        owner: 'Avery Brooks',
        due: isoDaysFromNow(3),
        priority: 'high',
        status: 'in_progress',
        tags: ['pri:strategic'],
      },
      {
        title: 'Security questionnaire — continuous monitoring answers',
        workstream: ids.track('Technical validation'),
        milestone: ids.waypoint('Technical deep-dive'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(6),
        priority: 'high',
        status: 'todo',
        tags: ['type:demo'],
        notes: 'Demo build itself lives in Demo Lab; this is the deal-specific questionnaire.',
      },
      {
        title: 'Partner role: who primes vs. who delivers SE hours',
        workstream: ids.track('Commercial'),
        owner: 'Casey Okonkwo + Avery Brooks',
        due: isoDaysFromNow(15),
        priority: 'medium',
        status: 'todo',
        tags: ['type:partner'],
      },
    ],
    risks: () => [
      {
        risk: 'Procurement slips past current ATO sponsor window',
        impact: 'high',
        status: 'open',
        mitigation: 'Keep warm path + parallel RFI language ready',
        owner: 'Avery Brooks',
      },
    ],
  },
  {
    slugHint: 'deal-army-peo',
    name: 'Deal — Army PEO Digital',
    color: '#7511e2',
    subtitle: 'Strategic pursuit · IL5-bound program office',
    owner: 'avery',
    members: { morgan: 'editor', jordan: 'editor', casey: 'viewer' },
    tracks: [
      { name: 'Mission fit', purpose: 'Use cases and CONOPS' },
      { name: 'Security path', purpose: 'IL / ATO story' },
      { name: 'Capture', purpose: 'Events, champions, timeline' },
    ],
    waypoints: [
      { name: 'CONOPS workshop', target: isoDaysFromNow(16), exit: 'Agreed mission thread' },
      { name: 'Security working group', target: isoDaysFromNow(25), exit: 'IL path endorsed' },
    ],
    tasks: (ids) => [
      {
        title: 'Prep CONOPS workshop agenda with PEO champion',
        workstream: ids.track('Mission fit'),
        milestone: ids.waypoint('CONOPS workshop'),
        owner: 'Avery Brooks + Morgan Chen',
        due: isoDaysFromNow(10),
        priority: 'high',
        status: 'todo',
        tags: ['pri:strategic'],
      },
      {
        title: 'Draft IL5 boundary diagram for security WG',
        workstream: ids.track('Security path'),
        milestone: ids.waypoint('Security working group'),
        owner: 'Morgan Chen',
        due: isoDaysFromNow(20),
        priority: 'high',
        status: 'todo',
        tags: ['type:demo'],
      },
      {
        title: 'Coordinate Jordan on civilian-adjacent capture notes',
        workstream: ids.track('Capture'),
        owner: 'Jordan Lee',
        due: isoDaysFromNow(8),
        priority: 'low',
        status: 'todo',
        tags: ['pri:keep-warm'],
      },
    ],
    risks: () => [
      {
        risk: 'IL5 path requires partner-held facility we have not contracted',
        impact: 'high',
        status: 'mitigating',
        mitigation: 'Casey evaluating two SIs with existing IL facilities',
        owner: 'Casey Okonkwo',
      },
    ],
  },
  {
    slugHint: 'deal-va-modern',
    name: 'Deal — VA Modernization (keep warm)',
    color: '#64748b',
    subtitle: 'Nurture · not a full capture cell yet',
    owner: 'jordan',
    members: { morgan: 'editor', avery: 'viewer', casey: 'viewer' },
    tracks: [
      { name: 'Champion care', purpose: 'Stay useful without over-investing' },
      { name: 'Light tech', purpose: 'Architecture FAQ and reuse of Demo Lab' },
    ],
    waypoints: [
      { name: 'Next champion sync', target: isoDaysFromNow(14), exit: 'Clear trigger to escalate to strategic' },
    ],
    tasks: (ids) => [
      {
        title: 'Send architecture FAQ + whitepaper link',
        workstream: ids.track('Champion care'),
        milestone: ids.waypoint('Next champion sync'),
        owner: 'Jordan Lee',
        due: isoDaysFromNow(1),
        priority: 'medium',
        status: 'todo',
        tags: ['pri:keep-warm', 'type:collateral'],
      },
      {
        title: 'Decide: promote to strategic sortie or stay nurture',
        workstream: ids.track('Light tech'),
        owner: 'Jordan Lee + Morgan Chen',
        due: isoDaysFromNow(14),
        priority: 'low',
        status: 'todo',
        tags: ['pri:keep-warm'],
      },
    ],
    risks: () => [],
  },
];

function createApi(base, token) {
  async function api(method, path, body) {
    const headers = { Authorization: 'Bearer ' + token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base.replace(/\/$/, '') + '/api/v1' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : undefined; } catch (_) { json = undefined; }
    return { status: res.status, body: json, text };
  }
  return api;
}

async function login(base, username, password) {
  const res = await fetch(base.replace(/\/$/, '') + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error('login failed for ' + username + ': ' + (body.error && body.error.message));
  return body;
}

async function ensureUser(adminApi, persona) {
  const list = await adminApi('GET', '/users');
  const existing = (list.body.users || []).find((u) => u.username === persona.username);
  if (existing) return existing;
  const created = await adminApi('POST', '/users', {
    username: persona.username,
    password: persona.password,
    displayName: persona.displayName,
    role: persona.role,
  });
  if (created.status !== 201) {
    throw new Error('create user ' + persona.username + ': ' + created.status + ' ' + JSON.stringify(created.body));
  }
  return created.body;
}

async function ensureGlobalTags(adminApi) {
  const existing = await adminApi('GET', '/tags');
  const have = new Set((existing.body.tags || []).map((t) => t.name.toLowerCase()));
  for (const tag of GLOBAL_TAGS) {
    if (have.has(tag.name.toLowerCase())) continue;
    const r = await adminApi('POST', '/tags', tag);
    if (r.status !== 201 && r.status !== 409) {
      throw new Error('tag ' + tag.name + ': ' + r.status + ' ' + JSON.stringify(r.body));
    }
  }
}

async function findProjectByName(api, name) {
  const list = await api('GET', '/projects?archived=1');
  return (list.body.projects || []).find((p) => p.name === name) || null;
}

async function ensureMembers(ownerApi, slug, members, userIdsByUsername) {
  for (const [username, role] of Object.entries(members || {})) {
    const userId = userIdsByUsername[username];
    if (!userId) throw new Error('unknown member username ' + username);
    const r = await ownerApi('POST', '/projects/' + slug + '/members', { userId, role });
    if (r.status !== 201 && r.status !== 409) {
      // 409 may not exist — try ignore if already member via list
      const membersList = await ownerApi('GET', '/projects/' + slug + '/members');
      const already = (membersList.body.members || []).some((m) => m.userId === userId);
      if (!already) {
        throw new Error('add member ' + username + ' to ' + slug + ': ' + r.status + ' ' + JSON.stringify(r.body));
      }
    }
  }
}

async function seedSortie(ctx, def) {
  const ownerLogin = await login(ctx.base, def.owner, 'password');
  const ownerApi = createApi(ctx.base, ownerLogin.token);

  // Admin sees every sortie; owners only see memberships.
  let project = await findProjectByName(ctx.adminApi, def.name);
  let createdFresh = false;
  if (!project) {
    const created = await ownerApi('POST', '/projects', { name: def.name, color: def.color });
    if (created.status !== 201) {
      throw new Error('create project ' + def.name + ': ' + created.status + ' ' + JSON.stringify(created.body));
    }
    project = created.body;
    createdFresh = true;
  }

  const slug = project.slug;
  await ensureMembers(ownerApi, slug, def.members, ctx.userIds);

  if (!createdFresh) {
    return { slug, name: def.name, skipped: true };
  }

  const trackIds = {};
  for (const t of def.tracks || []) {
    const r = await ownerApi('POST', '/projects/' + slug + '/workstreams', {
      name: t.name,
      purpose: t.purpose || '',
      owner: '',
      status: 'active',
    });
    if (r.status !== 201) throw new Error('track ' + t.name + ': ' + JSON.stringify(r.body));
    trackIds[t.name] = r.body.id;
  }

  const waypointIds = {};
  for (const w of def.waypoints || []) {
    const r = await ownerApi('POST', '/projects/' + slug + '/milestones', {
      name: w.name,
      target: w.target || '',
      exit: w.exit || '',
      status: 'active',
    });
    if (r.status !== 201) throw new Error('waypoint ' + w.name + ': ' + JSON.stringify(r.body));
    waypointIds[w.name] = r.body.id;
  }

  const ids = {
    track: (name) => trackIds[name] || '',
    waypoint: (name) => waypointIds[name] || '',
  };

  for (const task of (def.tasks ? def.tasks(ids) : [])) {
    const r = await ownerApi('POST', '/projects/' + slug + '/tasks', task);
    if (r.status !== 201) {
      throw new Error('task "' + task.title + '" on ' + slug + ': ' + r.status + ' ' + JSON.stringify(r.body));
    }
  }

  for (const risk of (def.risks ? def.risks(ids) : [])) {
    const r = await ownerApi('POST', '/projects/' + slug + '/risks', risk);
    if (r.status !== 201) {
      throw new Error('risk on ' + slug + ': ' + r.status + ' ' + JSON.stringify(r.body));
    }
  }

  return { slug, name: def.name, skipped: false };
}

/**
 * Seed the hybrid PubSec fixture.
 * @param {string} base
 * @param {{ adminUser?: string, adminPassword?: string }} [opts]
 */
async function seedAll(base = DEFAULT_BASE, opts = {}) {
  const adminUser = opts.adminUser || process.env.BOOTSTRAP_ADMIN_USER || 'admin';
  const adminPassword = opts.adminPassword || process.env.BOOTSTRAP_ADMIN_PASSWORD || 'admin';
  const admin = await login(base, adminUser, adminPassword);
  const adminApi = createApi(base, admin.token);

  await ensureGlobalTags(adminApi);

  const userIds = {};
  for (const p of PERSONAS) {
    const u = await ensureUser(adminApi, p);
    userIds[p.username] = u.id;
  }

  const ctx = { base, userIds, adminApi };
  const sorties = [];
  for (const def of SORTIES) {
    sorties.push(await seedSortie(ctx, def));
  }

  return {
    base,
    personas: PERSONAS,
    userIds,
    sorties,
    modes: {
      hybrid: 'Capability sorties (team/demo/collateral) + strategic deal sorties. Cross-deal work tagged deal:<slug>.',
      teamHub: 'Put almost everything in US PubSec — Team Ops; use deal: and type: tags. Deal sorties only when capture is heavy.',
      dealPerOpp: 'One sortie per opportunity. Shared demos/docs get duplicated or orphaned — not recommended as default.',
    },
  };
}

async function main() {
  const base = process.argv[2] || DEFAULT_BASE;
  console.log('Seeding PubSec sales fixture at', base);
  const result = await seedAll(base);
  console.log('Personas:');
  for (const p of result.personas) {
    console.log(`  ${p.username.padEnd(8)}  ${p.displayName.padEnd(18)}  ${p.title} / password`);
  }
  console.log('Sorties:');
  for (const s of result.sorties) {
    const note = s.skipped ? ' (already existed — members refreshed)' : '';
    console.log(`  ${s.slug.padEnd(36)}  ${s.name}${note}`);
  }
  console.log('\nModes:');
  for (const [k, v] of Object.entries(result.modes)) {
    console.log('  ' + k + ': ' + v);
  }
}

module.exports = {
  PERSONAS,
  GLOBAL_TAGS,
  SORTIES,
  seedAll,
  createApi,
  login,
  isoDaysFromNow,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || err);
    process.exit(1);
  });
}
