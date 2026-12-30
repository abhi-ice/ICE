// Ignore a harmless browser error from performance timing data (kept out of
// index.html so the site's Content-Security-Policy can forbid inline scripts).
window.addEventListener("error",function(e){if(e.error instanceof DOMException&&e.error.name==="DataCloneError"&&e.message&&e.message.includes("PerformanceServerTiming")){e.stopImmediatePropagation();e.preventDefault()}},true);
