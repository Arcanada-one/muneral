# How to activate the Muneral web app (app.muneral.com)

`apps/web` is the Next.js front end for `https://app.muneral.com`. nginx on arcana-prd proxies that name
to `127.0.0.1:3501`. The `muneral-web` service in `docker-compose.prod.yml` is **defined but dormant**:
it sits under the compose profile `web`, so the deploy broker's default `build` and `up -d` neither
build nor start it, and the edge answers 502.

Users sign in through Auth Arcana and nothing else. The client is `arc_muneral_web`
(`authorization_code` + `refresh_token`, `private_key_jwt` with Ed25519). Its contract is
`docs/how-to/muneral-web-client.md` in `Arcanada-one/auth-arcana`.

## 1. Settings

All of them live in one root-owned file on arcana-prd, `/etc/arcanada/deploy-env/muneral-web.env`
(mode `0600`). It is separate from `muneral.env` on purpose: the broker installs `muneral.env` as `.env`
and `muneral-api` reads all of it, so the web's keys would reach the API container.

| Variable | Value | Secret |
|---|---|---|
| `AUTH_URL` | `https://app.muneral.com` | no |
| `AUTH_ARCANA_ISSUER` | `https://auth.arcanada.ai` (any other value turns sign-in off) | no |
| `AUTH_ARCANA_CLIENT_ID` | `arc_muneral_web` | no |
| `AUTH_ARCANA_CLIENT_KEY_ID` | the `kid` of the public key registered at Auth Arcana | no |
| `AUTH_ARCANA_CLIENT_PRIVATE_KEY` | Ed25519 private key, PKCS#8 PEM, line breaks written as `\n` | **yes** |
| `NEXTAUTH_SECRET` | random, encrypts the session cookie | **yes** |

`AUTH_TRUST_HOST` is set in the compose file. `NEXT_PUBLIC_API_URL` is a public build argument there.
A missing file leaves sign-in off; `/login` still answers 200 and says that sign-in is not available.
So HTTP 200 on `/login` says nothing about sign-in.

## 2. What must be true first

Activating the web before these hold gives a login page whose users cannot use the product.

1. **The API accepts Auth Arcana tokens.** On `main` it verifies only its own HS256 tokens, so every
   request of a signed-in user gets 401. The verifier is on the branch `feat/auth-arcana-m2-verifier`
   (pull request #480) and is off until `AUTH_ARCANA_ENABLED=true` is set in `muneral.env`.
2. **Accounts are linked.** That verifier answers 403 `auth_identity_unlinked` for a user without a row in
   `auth_identity_links`, and nothing creates such rows yet.
3. **Membership is enforced for signed-in users.** Some routes, for example the project and webhook
   routes, do not check workspace membership of a human caller. Pull request #482 adds it.
4. **The API allows the web origin.** `WEB_URL` in `muneral.env` must be `https://app.muneral.com`.
   Measured 2026-12-23: the live API answers `access-control-allow-origin: https://muneral.com`, so a
   browser blocks every call from the app.
5. **nginx accepts the sign-in response.** Its headers are about 4.1 KB, above nginx's default 4 KB
   buffer, and nginx then answers 502 to every sign-in (reproduced 2026-12-23 with nginx 1.24). The
   `location /` block of `app.muneral.com` in `/etc/nginx/sites-enabled/muneral-app` needs:

   ```nginx
   proxy_buffer_size 16k;
   proxy_buffers 8 16k;
   ```

6. **The image builds.** `gh workflow run web-image.yml --ref main`, then require success on that commit.
   A failing web image build fails the broker's `build` step, and with it the `muneral-api` deploy.
7. **The person has an `active` Auth Arcana account.** Auth refuses `pending_verification` for this client,
   which is the state of a new account created through GitHub or Telegram sign-in.

## 3. Create the key pair

Run on arcana-prd as root, where the private key will live. It prints only the public key set. The
private key goes from `openssl` into the root-owned file through shell built-ins: it is never an
argument of a process, never on the screen and never in a repository. Do not run it with `set -x`.

```bash
bash <<'EOF'
set -euo pipefail
umask 077
f=/etc/arcanada/deploy-env/muneral-web.env
[ ! -e "$f" ] || { echo "refusing: $f exists; see Rotate the key" >&2; exit 1; }
kid="muneral-web-$(date -u +%Y%m%d)"
pem="$(openssl genpkey -algorithm ed25519)"
secret="$(openssl rand -base64 48 | tr -d '\n')"
{
  printf 'AUTH_URL=https://app.muneral.com\n'
  printf 'AUTH_ARCANA_ISSUER=https://auth.arcanada.ai\n'
  printf 'AUTH_ARCANA_CLIENT_ID=arc_muneral_web\n'
  printf 'AUTH_ARCANA_CLIENT_KEY_ID=%s\n' "$kid"
  printf 'AUTH_ARCANA_CLIENT_PRIVATE_KEY="%s"\n' "${pem//$'\n'/\\n}"
  printf 'NEXTAUTH_SECRET=%s\n' "$secret"
} > "$f"
x="$(printf '%s\n' "$pem" | openssl pkey -pubout -outform DER | tail -c 32 | base64 -w0 | tr '+/' '-_' | tr -d '=')"
printf '{"keys":[{"kty":"OKP","crv":"Ed25519","alg":"EdDSA","use":"sig","kid":"%s","x":"%s"}]}\n' "$kid" "$x"
EOF
stat -c '%a %U:%G' /etc/arcanada/deploy-env/muneral-web.env          # 600 root:root
grep -oE '^[A-Z_]+=' /etc/arcanada/deploy-env/muneral-web.env        # six names, no values
```

Vault copy: optional backup, made by an operator by the private workspace runbook
(`documentation/infrastructure/Vault.md`). The broker reads only the file above, so the copy does not
block the launch. Pass the values through standard input, never through arguments. The Vault address,
login and path are not written in this public repository.

## 4. Register the public key at Auth Arcana

In `Arcanada-one/auth-arcana`, one commit:

1. `scripts/agent-client-keys/arc_muneral_web.jwk.json`: the JSON line printed in section 3.
2. `scripts/agent-clients.manifest.json`: the `interactiveClients` entry given in that repository's
   `docs/how-to/muneral-web-client.md`. Either change without the other fails its validation.
3. `src/oidc/default-resource-indicator.spec.ts`: the client in the roster.

After that release is deployed, run `gh workflow run seed-agent-clients.yml --ref main` there. It writes
the client row and reads it back. Its last recorded runs (October 2026) failed; its `DATABASE_URL` secret
was set later and has not been proved by a run.

Check without signing in. An unregistered client gets 400, a registered one 303 to the login page:

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' 'https://auth.arcanada.ai/oidc/auth?client_id=arc_muneral_web&response_type=code&redirect_uri=https%3A%2F%2Fapp.muneral.com%2Fapi%2Fauth%2Fcallback%2Farcanada&scope=openid%20offline_access%20muneral%3Aapi&resource=urn%3Aarcanada%3Amuneral%3Aapi&prompt=consent&state=probe&nonce=probe&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256'
```

## 5. Activate

One commit in this repository, after sections 2 to 4:

1. `docker-compose.prod.yml`: remove the line `profiles: [web]` and its comment.
2. `apps/api/test/web-deploy.contract.spec.ts`: the profile test now asserts that `muneral-web` has no
   profile and that the default set is `['muneral-api', 'muneral-web']`.
3. `.github/workflows/ci.yml`, after `Wait for ready`. Without this step a green deploy says nothing about
   the web:

   ```yaml
      - name: Wait for web sign-in
        if: steps.preflight.outputs.status != 'fail'
        run: |
          for i in $(seq 1 24); do
            if curl -fsS --max-time 3 http://127.0.0.1:3501/api/auth/providers 2>/dev/null | grep -q '"arcanada"'; then
              echo "web ready with sign-in on attempt $i"; exit 0
            fi
            sleep 5
          done
          sudo -n /usr/local/sbin/arcanada-compose-broker muneral logs 100
          exit 1
   ```

4. `scripts/ci/tested_tree.py`: `QUALIFIED_WORKFLOW_SHA256` is the SHA-256 of `ci.yml`; update it after
   reviewing the whole workflow.

The deploy builds both images and recreates `muneral-api`, as every push to `main` does.

## 6. Check

1. `https://api.muneral.com/health` names the deployed commit.
2. `https://app.muneral.com/api/auth/providers` lists `arcanada` with the callback
   `https://app.muneral.com/api/auth/callback/arcanada`.
3. A real user signs in, sees a project and a live Kanban board, still can after 10 minutes (the access
   token lives 5), and signs out.

Sign-ins are kept in the memory of the web process: every deploy that recreates the container signs
everyone out.

## Roll back

Restoring the profile does not stop a running container, and the broker's `rollback` covers only
`muneral-api`. On arcana-prd as root:

```bash
cd /var/lib/arcanada-deploy/muneral
docker compose -p muneral -f docker-compose.prod.yml --profile web stop muneral-web
```

Then revert the commit of section 5, or the next deploy starts the web again.

## Rotate the key

Commit a key set with the old and the new `kid` at Auth Arcana and seed it; replace the key and its `kid` in
the environment file and deploy; then commit a set with the new key only and seed again.
