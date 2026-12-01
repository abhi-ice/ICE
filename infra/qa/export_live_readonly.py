"""READ-ONLY export of the live database in mongodump layout, streamed to
stdout as base64(tar.gz). Writes nothing to the database and nothing to disk
(the archive is built in memory). Progress goes to stderr."""
import base64, gzip, hashlib, io, os, sys, tarfile, time
from pymongo import MongoClient
from bson import json_util, BSON

cl = MongoClient(os.environ["MONGO_URL"], appname="ice-qa-export-readonly")
dbn = os.environ["DB_NAME"]
db = cl[dbn]
OUT = "dump/ice_qa"  # target database name inside the archive

buf = io.BytesIO()
tar = tarfile.open(fileobj=buf, mode="w:gz", compresslevel=6)

def add(name, data):
    ti = tarfile.TarInfo(name); ti.size = len(data); ti.mtime = int(time.time())
    tar.addfile(ti, io.BytesIO(data))

infos = {c["name"]: c for c in db.list_collections()}
names = sorted(n for n in infos if not n.startswith("system."))
# audit chain: take the log and its heads back to back
for first in ("audit_log", "audit_chain_heads"):
    if first in names:
        names.remove(first)
names = ["audit_log", "audit_chain_heads"] + names
manifest = {}
t0 = time.time()
for n in names:
    if n not in infos:
        continue
    info = infos[n]
    if info.get("type", "collection") != "collection":
        print(f"skip non-collection {n}", file=sys.stderr); continue
    raw = io.BytesIO(); count = 0
    for doc in db[n].find({}, batch_size=500):
        raw.write(BSON.encode(doc)); count += 1
    data = raw.getvalue()
    idx = [dict(i) for i in db[n].list_indexes()]
    meta = {"indexes": idx, "uuid": "", "collectionName": n, "type": "collection",
            "options": dict(info.get("options") or {})}
    add(f"{OUT}/{n}.bson", data)
    add(f"{OUT}/{n}.metadata.json", json_util.dumps(meta, json_options=json_util.CANONICAL_JSON_OPTIONS).encode())
    manifest[n] = {"count": count, "bytes": len(data), "indexes": len(idx),
                   "sha256": hashlib.sha256(data).hexdigest()}
    print(f"{n}: {count} docs, {len(idx)} indexes", file=sys.stderr)

# Atlas search index definitions (not part of mongodump)
search = {}
for n in names:
    try:
        s = list(db[n].aggregate([{"$listSearchIndexes": {}}]))
        if s:
            search[n] = [{"name": x["name"], "type": x.get("type", "search"),
                          "definition": x.get("latestDefinition") or x.get("definition")} for x in s]
    except Exception:
        pass
add("manifest.json", json_util.dumps({"db": dbn, "collections": manifest, "search_indexes": search,
                                      "exported_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                      "seconds": round(time.time() - t0, 1)}, indent=1).encode())
tar.close()
blob = buf.getvalue()
print(f"archive {len(blob)} bytes md5 {hashlib.md5(blob).hexdigest()}", file=sys.stderr)
sys.stdout.write("===BEGIN===\n")
sys.stdout.write(base64.b64encode(blob).decode())
sys.stdout.write("\n===END " + hashlib.md5(blob).hexdigest() + "===\n")
sys.stdout.flush()
