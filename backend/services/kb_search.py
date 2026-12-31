"""Tenant-scoped TF-IDF index for the Knowledge Base. Master prompt §6.

When the tenant's KB is mutated we mark the index dirty, then rebuild on
next read. Lock-free — concurrent rebuilds just race to a deterministic
result.
"""
from __future__ import annotations
from threading import Lock
from typing import Dict
# 2026-07-06 (prod-deploy-fix) -- sklearn + scipy add ~90MB to boot RSS
# via ~500 transitive modules. Lazy the imports so cold pod memory stays
# tight; KB search endpoints re-import at call time (cheap on 2nd hit).
# from sklearn.feature_extraction.text import TfidfVectorizer   # moved into _rebuild
# from sklearn.metrics.pairwise import cosine_similarity        # moved into search()
# import numpy as np                                             # moved into call sites

from database import get_db, tenant_filter

_caches: Dict[str, dict] = {}
_lock = Lock()


def invalidate_index(tenant_id: str) -> None:
    with _lock:
        _caches.pop(tenant_id, None)


async def _rebuild(tenant_id: str) -> dict:
    from sklearn.feature_extraction.text import TfidfVectorizer
    db = get_db()
    # Deleted entries (soft delete, 12/31/2026) are never searched.
    rows = await db.kb_entries.find(
        tenant_filter(tenant_id, {"deleted_at": None}), {"_id": 0},
    ).to_list(2000)
    if not rows:
        return {"vectorizer": None, "matrix": None, "rows": []}
    corpus = [(r.get("title", "") + " \n" + r.get("body", "")) for r in rows]
    vect = TfidfVectorizer(stop_words="english", ngram_range=(1, 2),
                           max_features=8000, min_df=1)
    matrix = vect.fit_transform(corpus)
    return {"vectorizer": vect, "matrix": matrix, "rows": rows}


async def search_kb(tenant_id: str, query: str, limit: int = 10) -> list[dict]:
    from sklearn.metrics.pairwise import cosine_similarity
    import numpy as np
    cache = _caches.get(tenant_id)
    if cache is None:
        cache = await _rebuild(tenant_id)
        with _lock:
            _caches[tenant_id] = cache
    vect = cache["vectorizer"]
    if vect is None or not query.strip():
        return []
    qv = vect.transform([query])
    sims = cosine_similarity(qv, cache["matrix"]).ravel()
    if not sims.size:
        return []
    idx = np.argsort(-sims)[:limit]
    out: list[dict] = []
    for i in idx:
        if sims[i] <= 0.01:
            continue
        r = cache["rows"][int(i)]
        out.append({**r, "_score": round(float(sims[i]), 4)})
    return out
