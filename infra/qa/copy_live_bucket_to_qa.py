"""Copy every object from live's bucket to QA's bucket under the same keys.
Live: list + get only. Credentials stay in memory; nothing is printed."""
import json, shutil, subprocess, hashlib, sys
import boto3
from botocore.config import Config
RW = shutil.which("railway.cmd") or shutil.which("railway")
def creds(env):
    v = json.loads(subprocess.run([RW, "variables", "-e", env, "-s", "api", "--json"], capture_output=True, text=True, check=True).stdout)
    return v
def client(v):
    return boto3.client("s3", endpoint_url=v["S3_ENDPOINT_URL"], region_name=v.get("S3_REGION") or "auto",
                        aws_access_key_id=v["S3_ACCESS_KEY_ID"], aws_secret_access_key=v["S3_SECRET_ACCESS_KEY"],
                        config=Config(s3={"addressing_style": v.get("S3_ADDRESSING_STYLE", "virtual")}, retries={"max_attempts": 8, "mode": "standard"}))
L, Q = creds("live"), creds("qa")
assert L["S3_BUCKET"] != Q["S3_BUCKET"], "QA bucket must differ from live"
assert Q["S3_ACCESS_KEY_ID"] != L["S3_ACCESS_KEY_ID"], "QA keys must differ from live"
src, dst = client(L), client(Q)
def listing(c, b):
    out = {}
    for p in c.get_paginator("list_objects_v2").paginate(Bucket=b):
        for o in p.get("Contents", []): out[o["Key"]] = o["Size"]
    return out
live = listing(src, L["S3_BUCKET"]); have = listing(dst, Q["S3_BUCKET"])
print(f"live objects {len(live)} bytes {sum(live.values())}; already in QA {len(have)}")
copied = skipped = 0
for k, size in live.items():
    if have.get(k) == size: skipped += 1; continue
    o = src.get_object(Bucket=L["S3_BUCKET"], Key=k)
    body = o["Body"].read()
    assert len(body) == size, k
    dst.put_object(Bucket=Q["S3_BUCKET"], Key=k, Body=body, ContentType=o.get("ContentType") or "application/octet-stream")
    copied += 1
final = listing(dst, Q["S3_BUCKET"])
missing = [k for k, s in live.items() if final.get(k) != s]
print(f"copied {copied}, skipped {skipped}; QA now {len(final)} objects {sum(final.values())} bytes; missing/mismatched {len(missing)}")
