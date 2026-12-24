/**
 * Focused unit controls for the choice of the base server URL.
 *
 * These exercise the real planDisposablePostgresProvision helper. They do not
 * open sockets, connect to PostgreSQL, or apply migrations — those remain
 * NOT_MEASURED here.
 */
import { planDisposablePostgresProvision, resolveTemplateDatabase } from './disposable-postgres.js';

const EPHEMERAL_BASE = 'postgresql://muneral_test:muneral_test_pass@127.0.0.1:5432/postgres';

describe('planDisposablePostgresProvision', () => {
  it('honors explicit MUN0021_PG_BASE_URL over DATABASE_URL', () => {
    const plan = planDisposablePostgresProvision({
      MUN0021_PG_BASE_URL: EPHEMERAL_BASE,
      DATABASE_URL: 'postgresql://should-not-use@127.0.0.1/db',
    });

    expect(plan).toEqual({ kind: 'database', baseUrl: EPHEMERAL_BASE });
  });

  it('refuses invalid explicit base without fallback', () => {
    expect(() =>
      planDisposablePostgresProvision({
        MUN0021_PG_BASE_URL: 'postgresql://prod.example.com:5432/app',
        DATABASE_URL: EPHEMERAL_BASE,
      }),
    ).toThrow(/non-local host/);
  });

  it('refuses forbidden explicit base tokens without fallback', () => {
    expect(() =>
      planDisposablePostgresProvision({
        // "prod" is checked before "production"; assert the real refusal token.
        MUN0021_PG_BASE_URL: 'postgresql://127.0.0.1:5432/production_scratch',
        DATABASE_URL: EPHEMERAL_BASE,
      }),
    ).toThrow(/containing "prod"/);
  });

  it('refuses a non-local DATABASE_URL', () => {
    expect(() =>
      planDisposablePostgresProvision({ DATABASE_URL: 'postgresql://db.example.com:5432/app' }),
    ).toThrow(/non-local host/);
  });

  it('uses DATABASE_URL when explicit base is absent', () => {
    expect(planDisposablePostgresProvision({ DATABASE_URL: EPHEMERAL_BASE })).toEqual({
      kind: 'database',
      baseUrl: EPHEMERAL_BASE,
    });
  });

  it('treats empty explicit base as absent', () => {
    expect(
      planDisposablePostgresProvision({ MUN0021_PG_BASE_URL: '', DATABASE_URL: EPHEMERAL_BASE }),
    ).toEqual({ kind: 'database', baseUrl: EPHEMERAL_BASE });
  });

  it('throws when no base URL is given: it starts no server', () => {
    expect(() => planDisposablePostgresProvision({})).toThrow(/starts no server/);
  });
});

describe('resolveTemplateDatabase', () => {
  it('returns null when MUN0021_PG_TEMPLATE_DB is unset or empty', () => {
    expect(resolveTemplateDatabase({})).toBeNull();
    expect(resolveTemplateDatabase({ MUN0021_PG_TEMPLATE_DB: '' })).toBeNull();
  });

  it('returns a validated safe database identifier', () => {
    expect(resolveTemplateDatabase({ MUN0021_PG_TEMPLATE_DB: 'muneral_tpl' })).toBe('muneral_tpl');
  });

  it('refuses unsafe identifiers fail-closed', () => {
    expect(() =>
      resolveTemplateDatabase({ MUN0021_PG_TEMPLATE_DB: 'muneral_tpl; DROP TABLE tasks' }),
    ).toThrow(/unsafe MUN0021_PG_TEMPLATE_DB/);
    expect(() =>
      resolveTemplateDatabase({ MUN0021_PG_TEMPLATE_DB: 'muneral-tpl' }),
    ).toThrow(/unsafe MUN0021_PG_TEMPLATE_DB/);
  });

  it('refuses production-like template database names', () => {
    expect(() =>
      resolveTemplateDatabase({ MUN0021_PG_TEMPLATE_DB: 'muneral_prod' }),
    ).toThrow(/forbidden token "prod"/);
  });
});
