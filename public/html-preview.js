export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' http: https:",
  "style-src 'unsafe-inline' http: https:",
  "img-src data: blob: http: https:",
  "font-src data: http: https:",
  "media-src data: blob: http: https:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function htmlSrcdoc(content) {
  const parsed = new DOMParser().parseFromString(String(content ?? ''), 'text/html');
  const csp = parsed.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = HTML_PREVIEW_CSP;
  parsed.head.prepend(csp);
  return `<!doctype html>\n${parsed.documentElement.outerHTML}`;
}
