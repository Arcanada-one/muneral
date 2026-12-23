// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { API_RESOURCE, SCOPES } from '@/lib/auth/oidc-config';

const manifest = z.object({
  schema_version: z.literal(1),
  service: z.object({
    id: z.literal('arc.munera'),
    name: z.literal('Muneral Arcana'),
    domain: z.literal('muneral.com'),
    repo: z.literal('https://github.com/Arcanada-one/muneral'),
  }).strict(),
  depends_on: z.tuple([z.object({
    target: z.literal('arc.auth'),
    integration: z.literal('oidc-rp'),
    client_id: z.literal('arc_muneral_web'),
    grant_types: z.tuple([z.literal('authorization_code'), z.literal('refresh_token')]),
    scopes: z.array(z.string()),
    auth_arcana_min_version: z.string().min(1).nullable(),
  }).strict()]),
  provides: z.tuple([z.object({
    id: z.literal('arc.munera.api'),
    type: z.literal('rest-api'),
    base_url: z.literal('https://api.muneral.com/api/v1'),
    requires_auth: z.literal(true),
    audience: z.literal(API_RESOURCE),
  }).strict()]),
  owners: z.array(z.string().min(1)).nonempty(),
  last_validated: z.string().date().nullable(),
}).strict();

it('declares the Muneral OIDC dependency and resource in the root manifest', () => {
  // The declaration uses YAML 1.2's JSON subset so CI needs no separate parser.
  const path = new URL('../../../auth.dependencies.yaml', import.meta.url);
  const dependency = manifest.parse(JSON.parse(readFileSync(path, 'utf8')));
  expect(dependency.depends_on[0].scopes).toEqual(SCOPES.split(' '));
});
