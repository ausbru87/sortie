'use strict';

// Project-level membership and role checks.

const { getDb } = require('./db');

const PROJECT_ROLES = ['owner', 'editor', 'viewer'];
const ROLE_RANK = { viewer: 1, editor: 2, owner: 3 };

function nowIso() {
  return new Date().toISOString();
}

function listMembers(projectSlug) {
  return getDb().prepare(`
    SELECT m.project_slug AS projectSlug, m.role, m.created_at AS createdAt,
           u.id AS userId, u.username, u.display_name AS displayName, u.role AS instanceRole
    FROM project_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.project_slug = ?
    ORDER BY m.role DESC, u.username COLLATE NOCASE
  `).all(projectSlug);
}

function getMembership(projectSlug, userId) {
  return getDb().prepare(`
    SELECT project_slug AS projectSlug, user_id AS userId, role, created_at AS createdAt
    FROM project_members
    WHERE project_slug = ? AND user_id = ?
  `).get(projectSlug, userId) || null;
}

function setMember(projectSlug, userId, role) {
  if (!PROJECT_ROLES.includes(role)) {
    const err = new Error('role must be one of: ' + PROJECT_ROLES.join(', '));
    err.code = 'invalid_role';
    throw err;
  }
  const ts = nowIso();
  getDb().prepare(`
    INSERT INTO project_members (project_slug, user_id, role, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(project_slug, user_id) DO UPDATE SET role = excluded.role
  `).run(projectSlug, userId, role, ts);
  return getMembership(projectSlug, userId);
}

function removeMember(projectSlug, userId) {
  const info = getDb().prepare(
    'DELETE FROM project_members WHERE project_slug = ? AND user_id = ?'
  ).run(projectSlug, userId);
  return info.changes > 0;
}

function listMembershipsForUser(userId) {
  return getDb().prepare(`
    SELECT project_slug AS projectSlug, role, created_at AS createdAt
    FROM project_members
    WHERE user_id = ?
    ORDER BY project_slug
  `).all(userId);
}

function grantOwnerOnAllProjects(userId, projectSlugs) {
  const ts = nowIso();
  const stmt = getDb().prepare(`
    INSERT INTO project_members (project_slug, user_id, role, created_at)
    VALUES (?, ?, 'owner', ?)
    ON CONFLICT(project_slug, user_id) DO UPDATE SET role = 'owner'
  `);
  for (const slug of projectSlugs) {
    stmt.run(slug, userId, ts);
  }
}

function renameProjectSlug(oldSlug, newSlug) {
  if (oldSlug === newSlug) return;
  getDb().prepare(
    'UPDATE project_members SET project_slug = ? WHERE project_slug = ?'
  ).run(newSlug, oldSlug);
}

function deleteProjectMembers(projectSlug) {
  getDb().prepare('DELETE FROM project_members WHERE project_slug = ?').run(projectSlug);
}

/**
 * Does this principal satisfy the minimum project role?
 * Instance admins and the legacy API_TOKEN service principal bypass membership.
 */
function hasProjectRole(user, projectSlug, minRole) {
  if (!user) return false;
  if (user.role === 'admin' || user.isServiceToken) return true;
  const m = getMembership(projectSlug, user.id);
  if (!m) return false;
  return (ROLE_RANK[m.role] || 0) >= (ROLE_RANK[minRole] || 0);
}

function canReadProject(user, projectSlug) {
  return hasProjectRole(user, projectSlug, 'viewer');
}

function canEditProject(user, projectSlug) {
  return hasProjectRole(user, projectSlug, 'editor');
}

function canManageProject(user, projectSlug) {
  return hasProjectRole(user, projectSlug, 'owner');
}

function filterProjectsForUser(user, projects) {
  if (!user) return [];
  if (user.role === 'admin' || user.isServiceToken) return projects;
  return projects.filter((p) => canReadProject(user, p.slug));
}

function isInstanceAdmin(user) {
  return Boolean(user && (user.role === 'admin' || user.isServiceToken));
}

module.exports = {
  PROJECT_ROLES,
  ROLE_RANK,
  listMembers,
  getMembership,
  setMember,
  removeMember,
  listMembershipsForUser,
  grantOwnerOnAllProjects,
  renameProjectSlug,
  deleteProjectMembers,
  hasProjectRole,
  canReadProject,
  canEditProject,
  canManageProject,
  filterProjectsForUser,
  isInstanceAdmin,
};
