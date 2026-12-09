// Enlarged photo viewer shared by the phone report, the desktop report and
// the Photos page (12/08/2026 findings 30, 59 and 84: on the desktop report
// and the Photos page a photo could not be opened larger). It loads the
// full-size file (not the small preview), closes on Escape or a click on the
// dark area, and offers Delete when the person may change the report.
// `actions` adds extra buttons to the bar (the Photos page adds "Open daily
// report").
import { useEffect, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import api from "../../lib/api";
import { loadViewable } from "../../lib/photoBlob";
import "./photoLightbox.css";

export default function PhotoLightbox({ photo, onClose, onDelete, canEdit, deleting, actions = null, testid = "dr-flow-lightbox" }) {
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setSrc(null); setFailed(false);
    if (!photo) return undefined;
    let cancelled = false; let blobUrl = null;
    const stop = new AbortController();
    loadViewable(api, "photo", photo.id, { signal: stop.signal })
      .then((blob) => { if (cancelled) return; blobUrl = URL.createObjectURL(blob); setSrc(blobUrl); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; stop.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [photo]);
  useEffect(() => {
    if (!photo) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [photo, onClose]);
  if (!photo) return null;
  return (
    <div className="ice-lb" data-testid={testid} role="dialog" aria-modal="true" aria-label="Enlarged photo"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ice-lb-bar">
        {photo.caption ? <span className="ice-lb-cap">{photo.caption}</span> : <span className="ice-lb-cap" />}
        {actions}
        {canEdit && onDelete && (
          <button type="button" className="ice-lb-btn ice-lb-del" data-testid={`${testid}-del`}
            disabled={deleting} onClick={() => onDelete(photo.id)}>
            {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />} Delete
          </button>
        )}
        <button type="button" className="ice-lb-btn" data-testid={`${testid}-close`}
          onClick={onClose} aria-label="Close">Close</button>
      </div>
      <div className="ice-lb-img" onClick={onClose}>
        {src ? <img src={src} alt={photo.caption || ""} data-testid={`${testid}-img`} />
          : failed ? <span className="ice-lb-msg">This photo couldn't be loaded. Close and try again.</span>
            : <Loader2 className="h-6 w-6 animate-spin" style={{ color: "#fff" }} />}
      </div>
    </div>
  );
}
