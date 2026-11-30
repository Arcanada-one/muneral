import { jest } from '@jest/globals';
import { decodeProtectedHeader, errors, type JWTPayload } from 'jose';

const jwtVerify = jest.fn<() => Promise<{ payload: JWTPayload }>>();
jest.unstable_mockModule('jose', () => ({ decodeProtectedHeader, errors, jwtVerify }));

const {
  ARCANA_AUDIENCE,
  ARCANA_CLIENT_ID,
  ARCANA_SCOPE,
  ArcanaTokenRejected,
  verifyArcanaAccessToken,
} = await import('../src/auth/arcana/arcana-token.verifier.js');

const claims = {
  sub: '0192f0c1-7a2b-7c3d-8e4f-5a6b7c8d9e0f',
  aud: ARCANA_AUDIENCE,
  client_id: ARCANA_CLIENT_ID,
  scope: ARCANA_SCOPE,
};

const unusedKeys = async () => {
  throw new Error('key selection is outside this claim boundary fixture');
};

it('requires a valid expiration at the claim boundary', async () => {
  for (const exp of [NaN, Infinity, -Infinity]) {
    jwtVerify.mockResolvedValueOnce({ payload: { ...claims, exp } });
    await expect(verifyArcanaAccessToken('fixture', unusedKeys)).rejects.toBeInstanceOf(ArcanaTokenRejected);
  }
});

it('passes the expiration through for valid claims', async () => {
  const exp = 1_900_000_000;
  jwtVerify.mockResolvedValueOnce({ payload: { ...claims, exp } });
  await expect(verifyArcanaAccessToken('fixture', unusedKeys)).resolves.toEqual({
    sub: claims.sub,
    expiresAt: exp,
  });
});
