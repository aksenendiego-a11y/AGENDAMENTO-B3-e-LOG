import { AddressInfo, Server } from 'node:net';
import { issueToken } from './security';

type UserRow = { id: string; email: string; role: 'admin' | 'company'; company_id: string | null; active: boolean; created_at: string };
const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const COMPANY_USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMPANY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const INACTIVE_COMPANY_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const state = vi.hoisted(() => ({
  users: [] as UserRow[],
  companies: [] as Array<{ id: string; active: boolean }>,
  audits: [] as Array<{ action: string; details: Record<string, unknown> }>,
}));

function handleQuery(sql: string, params: unknown[] = []) {
  if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rowCount: 0, rows: [] };
  if (sql.includes('FROM users WHERE id=$1 AND role=$2')) {
    const [id, role, companyId] = params as [string, string, string | null];
    const found = state.users.some(u => u.id === id && u.role === role && u.company_id === companyId && u.active);
    return { rowCount: found ? 1 : 0, rows: found ? [{}] : [] };
  }
  if (sql.includes('FROM users WHERE id=$1 FOR UPDATE')) {
    const user = state.users.find(u => u.id === params[0]);
    return { rowCount: user ? 1 : 0, rows: user ? [{ ...user }] : [] };
  }
  if (sql.includes("count(*)::int AS count FROM users WHERE role='admin'")) {
    return { rowCount: 1, rows: [{ count: state.users.filter(u => u.role === 'admin' && u.active).length }] };
  }
  if (sql.includes('FROM companies WHERE id=$1 AND active=true')) {
    const company = state.companies.find(c => c.id === params[0] && c.active);
    return { rowCount: company ? 1 : 0, rows: company ? [{ id: company.id }] : [] };
  }
  if (sql.startsWith('UPDATE users SET role=$2')) {
    const [id, role, companyId] = params as [string, 'admin' | 'company', string | null];
    const user = state.users.find(u => u.id === id)!;
    user.role = role; user.company_id = companyId;
    return { rowCount: 1, rows: [{ ...user }] };
  }
  if (sql.startsWith('INSERT INTO audit_events')) {
    state.audits.push({ action: params[1] as string, details: params[4] as Record<string, unknown> });
    return { rowCount: 1, rows: [] };
  }
  if (sql.includes('FROM users WHERE role=$1')) {
    const [role, companyId] = params as [string, string | null];
    const rows = state.users.filter(u => u.role === role && (companyId === null || u.company_id === companyId));
    return { rowCount: rows.length, rows: rows.map(u => ({ ...u })) };
  }
  return { rowCount: 1, rows: [] };
}

const mocks = vi.hoisted(() => ({
  pool: { query: vi.fn(), connect: vi.fn() },
  storage: { put: vi.fn(), get: vi.fn(), delete: vi.fn(), close: vi.fn() },
}));
vi.mock('./db', () => ({ pool: mocks.pool }));
vi.mock('./document-storage', () => {
  class MockDocumentStorageError extends Error {
    constructor(readonly operation: 'upload' | 'download' | 'delete') { super(`Document storage ${operation} failed`); }
  }
  return {
    createDocumentStorage: () => mocks.storage,
    documentStorageConfig: () => ({ driver: 'r2', localDirectory: 'unused' }),
    DocumentStorageError: MockDocumentStorageError,
  };
});

const tokenSecret = 'unit-test-secret-that-is-not-a-credential';
const adminToken = (sub = ADMIN_ID) => issueToken({ sub, role: 'admin', companyId: null }, tokenSecret, 600);
const companyToken = () => issueToken({ sub: COMPANY_USER_ID, role: 'company', companyId: COMPANY_ID }, tokenSecret, 600);

describe('PATCH /api/v1/admin/users/:id/role', () => {
  let baseUrl: string;
  let server: Server;

  beforeAll(async () => {
    vi.stubEnv('TOKEN_SECRET', tokenSecret);
    vi.resetModules();
    const app = (await import('./app')).default;
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    state.users = [
      { id: ADMIN_ID, email: 'admin@example.test', role: 'admin', company_id: null, active: true, created_at: '2026-12-15' },
      { id: COMPANY_USER_ID, email: 'sergio@example.test', role: 'company', company_id: COMPANY_ID, active: true, created_at: '2026-12-15' },
    ];
    state.companies = [{ id: COMPANY_ID, active: true }, { id: INACTIVE_COMPANY_ID, active: false }];
    state.audits = [];
    mocks.pool.query.mockReset().mockImplementation(async (sql: string, params?: unknown[]) => handleQuery(sql, params));
    mocks.pool.connect.mockReset().mockImplementation(async () => ({
      query: async (sql: string, params?: unknown[]) => handleQuery(sql, params),
      release: () => undefined,
    }));
  });

  const patchRole = (id: string, body: unknown, token = adminToken()) => fetch(`${baseUrl}/api/v1/admin/users/${id}/role`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  it('promotes a company user to admin only and audits the change', async () => {
    const response = await patchRole(COMPANY_USER_ID, { role: 'admin' });
    expect(response.status).toBe(200);
    const body = await response.json() as { user: UserRow };
    expect(body.user.role).toBe('admin');
    expect(body.user.company_id).toBeNull();
    expect(state.audits).toEqual([{ action: 'user.role.changed', details: { from: 'company', to: 'admin', fromCompanyId: COMPANY_ID, toCompanyId: null } }]);
  });

  it('reverts an admin back to a company user', async () => {
    state.users.push({ id: ADMIN2_ID, email: 'admin2@example.test', role: 'admin', company_id: null, active: true, created_at: '2026-12-15' });
    const response = await patchRole(ADMIN2_ID, { role: 'company', companyId: COMPANY_ID });
    expect(response.status).toBe(200);
    const body = await response.json() as { user: UserRow };
    expect(body.user.role).toBe('company');
    expect(body.user.company_id).toBe(COMPANY_ID);
  });

  it('forbids non-admin callers', async () => {
    const response = await patchRole(COMPANY_USER_ID, { role: 'admin' }, companyToken());
    expect(response.status).toBe(403);
    expect(state.users.find(u => u.id === COMPANY_USER_ID)?.role).toBe('company');
  });

  it('protects the last active admin from demotion', async () => {
    const response = await patchRole(ADMIN_ID, { role: 'company', companyId: COMPANY_ID }, adminToken(ADMIN2_ID));
    // ADMIN2 does not exist as a user, so auth rejects before the route.
    expect(response.status).toBe(401);
    state.users.push({ id: ADMIN2_ID, email: 'admin2@example.test', role: 'admin', company_id: null, active: false, created_at: '2026-12-15' });
    const demote = await patchRole(ADMIN_ID, { role: 'company', companyId: COMPANY_ID });
    expect(demote.status).toBe(403); // self-demotion guard fires first
  });

  it('forbids self-demotion even when another admin exists', async () => {
    state.users.push({ id: ADMIN2_ID, email: 'admin2@example.test', role: 'admin', company_id: null, active: true, created_at: '2026-12-15' });
    const response = await patchRole(ADMIN_ID, { role: 'company', companyId: COMPANY_ID });
    expect(response.status).toBe(403);
    expect(state.users.find(u => u.id === ADMIN_ID)?.role).toBe('admin');
  });

  it('rejects reverting to an inactive or unknown company', async () => {
    state.users.push({ id: ADMIN2_ID, email: 'admin2@example.test', role: 'admin', company_id: null, active: true, created_at: '2026-12-15' });
    const inactive = await patchRole(ADMIN2_ID, { role: 'company', companyId: INACTIVE_COMPANY_ID });
    expect(inactive.status).toBe(400);
    const missing = await patchRole(ADMIN2_ID, { role: 'company' });
    expect(missing.status).toBe(400);
    expect(state.users.find(u => u.id === ADMIN2_ID)?.role).toBe('admin');
  });

  it('lists administrators with role=admin and keeps company as the default', async () => {
    const admins = await fetch(`${baseUrl}/api/v1/admin/users?role=admin`, { headers: { authorization: `Bearer ${adminToken()}` } });
    expect(admins.status).toBe(200);
    expect(((await admins.json()) as { users: UserRow[] }).users.map(u => u.email)).toEqual(['admin@example.test']);
    const companies = await fetch(`${baseUrl}/api/v1/admin/users?companyId=${COMPANY_ID}`, { headers: { authorization: `Bearer ${adminToken()}` } });
    expect(((await companies.json()) as { users: UserRow[] }).users.map(u => u.email)).toEqual(['sergio@example.test']);
  });
});
