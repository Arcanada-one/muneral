# Activate Muneral Web

The production proxy for `app.muneral.com` forwards to `127.0.0.1:3501`. The web service is part
of the default production Compose stack. The existing deploy broker builds and starts it
with the API. The deploy workflow checks API health. The web container checks its own
login page, and the operator checks the web service over loopback after deployment.

## Prepare the identity provider and runtime configuration

Before merging an activation change, register the Muneral Web client with Auth Arcana.
The confidential client uses authorization code with PKCE and `private_key_jwt`. Register
`https://app.muneral.com/api/auth/callback/arcanada` as the callback and
`https://app.muneral.com/login` as the post-logout redirect. Enable `openid`,
`offline_access`, and the Muneral API scope for the Muneral API resource. Check that the
deployed API accepts this client's access tokens over both HTTP and the Kanban socket,
and that the application's authorization policy is in force.

Provision the root-owned file `/etc/muneral/web-runtime.env` through the approved secret
delivery process, with mode `0600`. Use only the following names.

| Name | Purpose |
| --- | --- |
| `AUTH_ARCANA_ISSUER` | Auth Arcana issuer |
| `AUTH_ARCANA_CLIENT_ID` | Registered client identifier |
| `AUTH_ARCANA_CLIENT_PRIVATE_KEY` | Client assertion signing key |
| `AUTH_ARCANA_CLIENT_KEY_ID` | Optional key identifier for the assertion |
| `AUTH_URL` | Public app origin, used for callbacks and host trust |
| `NEXTAUTH_SECRET` | Web session-cookie encryption secret |

The web environment file is scoped to the web container and lives outside the Docker
build context. Keep it separate from the API's environment. Confirm the names without
printing values. The descriptor uses Compose's optional env-file syntax, which requires
Docker Compose 2.24 or later. An absent file leaves the OIDC provider disabled. Treat
completed configuration and the HTTP/socket acceptance checks as activation prerequisites.

## Verify the rollout

1. Confirm the exact reviewed candidate passed the web image smoke check and the browser
   session and Kanban check.
2. Deploy through the standard broker-backed main workflow. Check that its API health probe
   passed. Require HTTP 200 from `http://127.0.0.1:3501/login` and check the web container
   health. Keep the existing loopback binding and nginx route.
3. Check the public `/login` path and the API's version on `/health`. Use an authorized
   test identity to verify OIDC sign-in, an API read, a Kanban subscription, and sign-out.
   An HTTP 200 on `/login` only verifies that the web server responds.

## Roll back

Revert the activation PR through the standard review and deployment route. Compose can
leave a running web container after the profile is restored. From the broker-managed
checkout, an authorized operator can stop only the web service using:

```sh
docker compose -p muneral -f docker-compose.prod.yml --profile web stop muneral-web
```

Verify the web port no longer listens and the API health check still succeeds.
