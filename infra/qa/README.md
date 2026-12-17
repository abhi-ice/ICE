# QA environment

QA is a copy of live (production) that cannot touch live. Built 12/01/2026.

- Site: https://web-qa-5378809e.up.railway.app
- Railway environment: `qa` (id 921689ba-e66b-4937-9ee0-479abf35b2c4), project ice-site-ops
- Same code as live (deploy from the live worktree with `-e qa`), same region (US East), 1 replica per service, same health checks and restart rules.

## How it matches live, and where it differs on purpose

| Part | QA | Live |
|---|---|---|
| Code | same commit as live | — |
| Database | `mongodb-qa` service: MongoDB Atlas Local 8.0 (same search and vector search as Atlas), database `ice_qa` | Atlas Flex `ice-prod`, database `ice_site_ops` |
| Files (photos, PDFs, audio) | QA's own bucket, objects copied from live under the same names | live bucket |
| Sign-in key (JWT_SECRET), cron key, MS Project worker key | new values | — |
| Email | off (EMAIL_PROVIDER=disabled), same as live | off |
| AI keys (Anthropic, Voyage) | same as live (QA usage is billed with live's) | — |
| digest-cron | present, never deployed, no schedule (same as live) | same |
| Static outbound IPs | none (not needed; the database is private to QA) | 3 IPs allow-listed in Atlas |

QA-only data changes after the copy:
- Only admins can sign in. The 3 non-admin users' emails were changed to `qa-locked+<user id>@example.invalid`.
- Pending invites removed (4).
- MS Project worker key removed from runtime settings, so the office worker and live's key are refused (checked: 401).
- Search change-stream bookmark removed. The search backfill marker was kept, so nothing is re-embedded.

## Database service notes (`mongodb-qa`)

- Image `mongodb/mongodb-atlas-local:8.0`, volume mounted at `/data`, `RAILWAY_RUN_UID=0`.
- Start command runs `mongodb-qa-boot.sh` (stored base64 in the variable `BOOT_B64`).
- Why the boot script exists: the image names its single-node replica set after the container hostname, and Railway gives every deploy a new hostname. Without the fix, the saved data says "not a member" after a redeploy. The script renames the saved replica set setting to the current hostname before starting. Tested: data and primary state survive a redeploy.
- Search indexes `search_chunks_text` and `search_chunks_vector` were created with live's exact definitions.

## Refresh QA from live

1. Export live, read only: run `export_live_readonly.py` inside the live api container through `railway ssh -s api -e live` (it streams the archive to stdout and writes nothing on live). Save it locally.
2. Repack it into the simple pack format, stream it into the `mongodb-qa` container (`railway ssh ... -- "cat > /tmp/live_export.pack" < file`), unpack with `mongosh --nodb unpack.js`, and run `mongorestore --drop`.
3. Re-apply the QA-only data changes above, and re-create the two search indexes if they are missing.
4. Run `copy_live_bucket_to_qa.py` from the repo folder. It only lists and reads live's bucket, and refuses to run if the QA bucket or keys match live's.
5. Delete local and container copies of the export (they hold real user data).

Deploy:

```
railway up -s api -e qa --detach                          # from the live worktree root
railway up frontend -s web -e qa --path-as-root --detach
```

Always pass `-e qa`: the repo is linked to staging.

## Staging uses the same kind of database (since 12/17/2026)

- Service `mongodb-search` in the Railway environment `staging` (US West, same region as the staging server), database `ice_staging`. Same image, start command and boot script as `mongodb-qa`.
- The staging server's `MONGO_URL` is the reference `${{mongodb-search.MONGO_URL}}`.
- All 86 collections were copied from the old `MongoDB` service with writes blocked, and every collection's hash and indexes matched. The server then made the two search indexes itself.
- The old `MongoDB` service is kept as a backup from 12/17/2026. It no longer receives changes. To go back, set the staging server's `MONGO_URL` to `${{MongoDB.MONGO_URL}}` after checking that it holds the private address; anything saved on staging since the switch would be missing.
- Set start commands with a JSON patch on stdin (`railway environment edit -e staging --json < patch.json`). On Windows the `--service-config` form loses the quotes and pipes.
