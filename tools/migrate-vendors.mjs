#!/usr/bin/env node
/**
 * One-off: separate vendors and partners out of the assignee field.
 *
 *   node tools/migrate-vendors.mjs <base-url>            # dry run, prints a plan
 *   node tools/migrate-vendors.mjs <base-url> --apply    # execute
 *
 * The assignee field had accumulated companies alongside people --
 * "RapidFort + SOSi", "Austen + poolside". Those are two different dimensions:
 * an assignee is the person accountable for the outcome, a vendor or partner is
 * something you filter by. Conflating them meant a task could be "owned" by an
 * organisation, which no personal task list can ever act on.
 *
 * So: companies leave the roster and become namespaced tags. Existing
 * un-namespaced company tags are renamed into the same namespace rather than
 * left as duplicates, using the API's cascading rename.
 *
 * Idempotent: every step checks current state first, so a second run is a no-op.
 * Written as a script rather than server-side migration code because it encodes
 * one lab's taxonomy, not a general rule about the data model.
 */

const BASE = (process.argv[2] || '').replace(/\/+$/, '');
const APPLY = process.argv.includes('--apply');
if (!BASE) {
  console.error('usage: migrate-vendors.mjs <base-url> [--apply]');
  process.exit(1);
}
const api = BASE.endsWith('/api/v1') ? BASE : BASE + '/api/v1';

// Channel type, not just "partner". In the gov channel an SI, a VAR and an ISV
// play different roles on the same opportunity, and that distinction is the
// reason to record the relationship at all.
//
//   si:   systems integrator / prime the work is delivered through
//   isv:  independent software vendor whose product is in the stack
//   var:  value-added reseller
const CLASSIFY = {
  sosi: 'si:sosi',
  poolside: 'isv:poolside',
  rapidfort: 'isv:rapidfort',
  spectrocloud: 'isv:spectrocloud',
};
// Earlier spellings folded forward. Includes the first pass's partner:/vendor:
// prefixes, so a tree already migrated once lands on the same result.
const TAG_RENAMES = {
  rapidfort: 'isv:rapidfort',
  spectro: 'isv:spectrocloud',
  'partner:sosi': 'si:sosi',
  'vendor:poolside': 'isv:poolside',
  'vendor:rapidfort': 'isv:rapidfort',
  'vendor:spectrocloud': 'isv:spectrocloud',
};

const plan = [];
const act = async (label, fn) => {
  plan.push(label);
  if (!APPLY) return null;
  return fn();
};

async function req(method, path, body) {
  const res = await fetch(api + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : undefined; } catch { /* 204 */ }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json?.error || text)}`);
  return json;
}

const parts = (owner) => String(owner || '').split('+').map((x) => x.trim()).filter(Boolean);
const isCompany = (n) => Object.hasOwn(CLASSIFY, n.toLowerCase());

const { projects } = await req('GET', '/projects');

for (const p of projects) {
  const state = await req('GET', `/projects/${p.slug}/state`);
  const vocab = new Set((await req('GET', `/projects/${p.slug}/tags`)).tags.map((t) => t.name.toLowerCase()));

  // 1. Fold plain company tags into the namespace, cascading to their tasks.
  for (const [from, to] of Object.entries(TAG_RENAMES)) {
    if (!vocab.has(from) || vocab.has(to)) continue;
    await act(`${p.slug}: rename tag "${from}" -> "${to}" (cascades to tasks)`,
      () => req('PATCH', `/projects/${p.slug}/tags/${encodeURIComponent(from)}`, { name: to }));
    vocab.delete(from); vocab.add(to);
  }

  // 2. Move companies out of the assignee field and onto the task as a tag.
  for (const t of state.tasks) {
    const owners = parts(t.owner);
    const companies = owners.filter(isCompany);
    if (!companies.length) continue;

    const keep = owners.filter((o) => !isCompany(o));
    const wanted = companies.map((c) => CLASSIFY[c.toLowerCase()]);
    // Apply step 1's renames in memory. On a dry run they have not been sent,
    // so the task still carries the old name -- without this the plan
    // double-counts "rapidfort" and "vendor:rapidfort" and reports a bogus
    // over-cap. The apply path would have been fine, which is worse: the plan
    // would have been wrong about work that then succeeded.
    const tags = (t.tags || []).map((x) => TAG_RENAMES[x.toLowerCase()] || x);

    for (const tag of wanted) {
      if (!vocab.has(tag.toLowerCase())) {
        await act(`${p.slug}: register tag "${tag}"`,
          () => req('POST', `/projects/${p.slug}/tags`, { name: tag }));
        vocab.add(tag.toLowerCase());
      }
      if (!tags.some((x) => x.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    }
    if (tags.length > 4) {
      console.error(`  !! ${p.slug}/${t.id} would need ${tags.length} tags (cap is 4) -- SKIPPED, fix by hand`);
      continue;
    }
    await act(
      `${p.slug}/${t.id}: owner ${JSON.stringify(t.owner)} -> ${JSON.stringify(keep.join(' + '))}` +
      `, tags +[${wanted.join(', ')}]`,
      () => req('PATCH', `/projects/${p.slug}/tasks/${t.id}`, { owner: keep.join(' + '), tags }));
  }
}

// 3. Companies leave the roster. Only possible once nothing is assigned to them.
const { people } = await req('GET', '/people');
for (const person of people) {
  if (!isCompany(person.name)) continue;
  await act(`roster: remove "${person.name}"`,
    () => req('DELETE', `/people/${encodeURIComponent(person.name)}`));
}

console.log((APPLY ? 'APPLIED' : 'DRY RUN — would do') + ` ${plan.length} step(s):`);
plan.forEach((l) => console.log('  ' + l));
if (!APPLY) console.log('\nre-run with --apply to execute');
